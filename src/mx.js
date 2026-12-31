import { MailError } from './common.js';

const routing = '/email/routing';
const records = '/dns_records';
const cfHost = /^[a-z0-9-]+\.mx\.cloudflare\.net$/;
const host = s => String(s || '').toLowerCase().replace(/\.$/,'');
const txt = s => String(s || '').trim().replace(/^"|"$/g,'').replace(/"\s*"/g,'');
const conflict = message => new MailError(message,409);
const invalid = () => conflict('MX 或 SPF 记录无法安全识别，请在 Cloudflare 手动检查。');
const include = 'include:_spf.mx.cloudflare.net';
const defaultSpf = 'v=spf1 '+include+' ~all';
const prefix = domain => 'mx-backup/'+domain+'/';
const shortTTL = 10 * 60 * 1000;

// Handle a single, ordinary SPF policy. Preserve even the final all qualifier.
// Redirects, macros and long or ambiguous policies require a manual review.
export function mergeSpf(old) {
  if (old===null) return defaultSpf;
  const terms = old.split(/ +/);
  const last = terms.pop();
  if (!/^v=spf1$/i.test(terms.shift()) || !/^[~?-]all$/i.test(last) ||
      !terms.every(t=>/^[+?~-]?(?:a|mx|(?:a|mx|include):[\w.-]+|ip[46]:[a-f0-9.:/]+)$/i.test(t))) {
    throw conflict('原 SPF 规则较复杂，请先手动核对并合并 Cloudflare 授权。');
  }
  const existing = terms.filter(s=>s.toLowerCase().endsWith(include));
  if (existing.length>1 || existing.length && existing[0].replace(/^\+/,'').toLowerCase()!==include) throw invalid();
  if (!existing.length) terms.push(include);
  const value = ['v=spf1',...terms,last].join(' ');
  if (value.length>255 || terms.filter(t=>/^[+?~-]?(?:include:|a\b|mx\b)/i.test(t)).length>10)
    throw conflict('合并后 SPF 过长或 DNS 查询过多，请先手动核对 SPF。');
  return existing.length ? old : value;
}

function mxValue(row) {
  if (!Number.isInteger(row.priority) || row.priority<0 || row.priority>65535 ||
      !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/.test(host(row.content))) throw invalid();
  return {content:host(row.content), priority:row.priority, ttl:row.ttl ?? 1};
}

function original(row) {
  if (!/^[\da-f]{32}$/i.test(row.id) || !Number.isInteger(row.ttl) || row.ttl<1 ||
      row.meta?.managed_by_apps || row.meta?.managed_by_argo_tunnel || row.locked) throw invalid();
  const data={id:row.id,ttl:row.ttl};
  if (row.comment) data.comment=row.comment;
  if (row.tags?.length) data.tags=row.tags;
  return data;
}

async function current(zone,domain,requireEditable=false) {
  const rows=await zone.list(records,{name:domain});
  if (rows.some(r=>host(r.name)!==domain)) throw invalid();
  const spfs=rows.filter(r=>r.type==='TXT' && /^v=spf1\b/i.test(txt(r.content)));
  if (requireEditable && rows.some(r=>(r.type==='MX' || spfs.includes(r)) &&
      (r.meta?.read_only || r.meta?.email_routing))) throw conflict('根域记录已由服务商锁定，请到 Cloudflare 检查。');
  if (spfs.length>1) throw conflict('根域有多条 SPF，请先合并为一条后再继续。');
  const mx=rows.filter(r=>r.type==='MX').map(r=>({...original(r),...mxValue(r)})).sort((a,b)=>a.id.localeCompare(b.id));
  const spf=spfs.length ? {...original(spfs[0]),content:txt(spfs[0].content)} : null;
  return {mx,spf};
}

async function requirements(zone,domain) {
  const rows=await zone.request(routing+'/dns');
  if (!Array.isArray(rows)) throw invalid();
  const mx=rows.filter(r=>r.type==='MX').map(r=>{
    if (host(r.name)!==domain || !cfHost.test(host(r.content))) throw invalid();
    return mxValue(r);
  }).sort((a,b)=>a.priority-b.priority || a.content.localeCompare(b.content));
  if (!mx.length || new Set(mx.map(r=>r.content)).size!==mx.length ||
      !rows.some(r=>r.type==='TXT' && host(r.name)===domain && txt(r.content)===defaultSpf)) throw invalid();
  const sts=await zone.list(records,{name:'_mta-sts.'+domain});
  if (sts.some(r=>['CNAME','TXT'].includes(r.type)))
    throw conflict('检测到 MTA-STS。请先核对策略是否允许新 MX 并等待旧策略过期，再手动迁移。');
  const dkim=rows.filter(r=>r.type==='TXT' && host(r.name)!==domain)
    .map(r=>({name:host(r.name),content:txt(r.content)})).sort((a,b)=>a.name.localeCompare(b.name));
  for (const {name,content} of dkim) {
    if (!name.endsWith('._domainkey.'+domain) || !content) throw invalid();
    const other=await zone.list(records,{name});
    if (other.some(r=>r.type!=='TXT' || txt(r.content)!==content))
      throw conflict('Cloudflare 收信 DKIM 的主机名已有冲突记录，请先手动核对。');
  }
  return {mx,dkim};
}

async function fingerprint(data,when) {
  const raw=new TextEncoder().encode(JSON.stringify([when,data]));
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',raw));
  return when+'.'+Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('');
}

async function backup(storage,plan,originals) {
  const createdAt=Date.now();
  // Reverse time keeps the latest backup first in R2's lexicographic listing.
  const key=prefix(plan.domain)+(Number.MAX_SAFE_INTEGER-createdAt)+'-'+crypto.randomUUID()+'.json';
  const text=JSON.stringify({...plan,createdAt,originals});
  try {
    await storage.put(key,text,{httpMetadata:{contentType:'application/json'}});
    if (await (await storage.get(key)).text()!==text) throw invalid();
  } catch {
    throw new MailError('迁移备份保存或回读失败，未修改 DNS。请稍后重试。',503);
  }
}

export async function lastBackup(storage,domain) {
  const result=await storage.list({prefix:prefix(domain),limit:1});
  if (!result.objects.length) throw new MailError('此域名没有由本系统保存的 MX 迁移备份。',404);
  const saved=await (await storage.get(result.objects[0].key))?.json();
  if (saved?.domain!==domain) throw new MailError('备份读取失败，请核对私有存储。',503);
  return saved;
}

const spfPatch = (domain,id,content) => ({id,name:domain,type:'TXT',content:'"'+content+'"'});
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const mxTargets = rows => rows.map(r=>r.priority+' '+r.content).sort();

// Never disable a live routing service or remove provider-managed records on
// failure. Undo our batch only if the zone is still inactive and MX is empty.
async function recover(zone,domain,before,newSpf) {
  const state=await zone.request(routing);
  if (state.enabled!==false || state.status!=='unconfigured') return false;
  const after=await current(zone,domain);
  if (same(after,before)) return true;
  if (after.mx.length || !same(after.spf,before.spf && {...before.spf,content:newSpf})) return false;
  const posts=before.mx.map(({id,...r})=>({type:'MX',name:domain,...r}));
  const batch={posts};
  if (before.spf && before.spf.content!==newSpf) batch.patches=[spfPatch(domain,before.spf.id,before.spf.content)];
  await zone.request(records+'/batch','POST',batch);
  const restored=await current(zone,domain);
  const withoutIds=rows=>rows.map(({id,...data})=>JSON.stringify(data)).sort();
  return same(withoutIds(restored.mx),withoutIds(before.mx)) && same(restored.spf,before.spf);
}

export async function migrateMx(zone,address,options,enable) {
  const {storage,addresses,preview,confirmation}=options;
  const domain=address.split('@')[1];
  const issuedAt=preview ? Date.now() : Number(String(confirmation?.fingerprint).split('.')[0]);
  if (!preview && (confirmation?.domain!==domain || !Number.isSafeInteger(issuedAt) ||
      issuedAt>Date.now() || Date.now()-issuedAt>shortTTL))
    throw conflict('请重新预览并完整输入当前域名，确认覆盖该域名的收信 MX。');
  const targets=await requirements(zone,domain);
  const newMx=targets.mx;
  const before=await current(zone,domain,true);
  if (!before.mx.length || before.mx.every(r=>cfHost.test(r.content)))
    throw conflict('没有需要覆盖的外部 MX。请取消勾选后使用常规配置。');
  if (before.mx.some(r=>cfHost.test(r.content)))
    throw conflict('根域同时存在 Cloudflare 和第三方 MX，请先在控制台核对迁移进度。');
  const oldSpf=before.spf?.content ?? null;
  const newSpf=mergeSpf(oldSpf);
  const plan={domain,address,addresses,oldMx:before.mx.map(mxValue),newMx,oldSpf,newSpf};
  const digest=await fingerprint([plan,before,targets.dkim],issuedAt);
  if (preview) return {...plan,fingerprint:digest};
  if (confirmation.fingerprint!==digest) throw conflict('记录或邮箱列表已变更，请重新预览并确认。');
  await backup(storage,plan,before);
  // A DNS dashboard edit is not covered by the per-domain application lock.
  await options.recheckRules?.();
  const state=await zone.request(routing);
  if (state?.enabled!==false || state.status!=='unconfigured' ||
      !same(await requirements(zone,domain),targets) || !same(await current(zone,domain,true),before))
    throw conflict('DNS 在备份后发生变化，未执行覆盖。请重新预览。');
  const batch={deletes:before.mx.map(({id})=>({id}))};
  if (before.spf && oldSpf!==newSpf) batch.patches=[spfPatch(domain,before.spf.id,newSpf)];
  try {
    // Cloudflare refuses onboarding while a non-Cloudflare MX exists (2008).
    await zone.request(records+'/batch','POST',batch);
    const result=await enable();
    const actual=await current(zone,domain);
    if (!same(mxTargets(actual.mx),mxTargets(newMx)) ||
        actual.spf?.content!==newSpf) throw conflict('切换后的 MX 或 SPF 与预览不一致。');
    return {...result,message:'已切换全域收信 MX 并保存备份。'+result.message+'请逐一检查该域其他邮箱，并保留旧服务至 DNS 缓存过期。'};
  } catch (err) {
    const reason=err instanceof MailError ? err.message : '未能核实迁移结果。';
    if (await recover(zone,domain,before,newSpf).catch(()=>false))
      throw conflict(reason+' 已核实原 MX 和 SPF 保留或已恢复。请排查后再试。');
    throw conflict(reason+' 可能已切换收信，请立即核对 Cloudflare 的 MX、SPF 和地址规则，必要时在「手动排查」下载备份恢复。');
  }
}
