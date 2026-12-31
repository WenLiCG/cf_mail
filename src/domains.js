import { address, provider, domainSecret, MailError, json, bodyWithin } from './common.js';
import { settings, checkSendingKey, saveKey, activeBinding, retireBindings } from './secrets.js';
import { assertZone, configureRouting, configureSendingDns } from './cloudflare.js';
import { setupResend, inspectResendDomain, deleteResendDomain, validId as validResendId } from './resend.js';
import { lastBackup } from './mx.js';
import { confirmPlan, sendingPlan, lastSendingBackup } from './sending-change.js';
import { forwardRule, readForwards } from './forward-store.js';

const domainOf = addr => addr.split('@')[1];
export const allowed = (config,domain) => Array.isArray(config.domains) &&
  (config.domains.includes('*') || config.domains.includes(domain));

export async function configuration(env,user) {
  const config = settings(env);
  const {results} = await env.DB.prepare(
    "SELECT m.address, r.removed_at, k.domain AS saved, d.retired_hashes, d.released_at, coalesce(e.routing,'unknown') AS routing "+
    "FROM mailboxes m LEFT JOIN removed_mailboxes r ON m.address=r.address "+
    "LEFT JOIN sender_keys k ON k.domain=substr(m.address,instr(m.address,'@')+1) "+
    "LEFT JOIN resend_releases d ON d.domain=substr(m.address,instr(m.address,'@')+1) "+
    "LEFT JOIN mail_routes e ON e.target=m.address "+
    "ORDER BY m.created_at,m.address").all();
  // A storage outage must not prevent the owners from opening the inbox.
  const forwards = await readForwards(env).catch(() => null);
  const mailboxes = [], archived = [], domains = new Set();
  for (const row of results) {
    const {address,routing} = row;
    const domain = domainOf(address);
    const item = {address,forwarding:forwards ? forwardRule(forwards,address).enabled : null};
    const binding = await activeBinding(env,address,row.retired_hashes);
    if (row.removed_at != null) {
      if (!binding && !row.saved && row.released_at>=row.removed_at) item.released=true;
      archived.push(item);
      continue;
    }
    const keySource = binding ? 'secret' : row.saved ? 'database' : 'none';
    mailboxes.push({...item,send:row.saved ? 'resend' : provider(env,address,binding),
      keySource,routing,secretName:domainSecret(domain)});
    if (allowed(config,domain)) domains.add(domain);
  }
  return json({user,mailboxes,archived,auto:{cloudflare:!!env.MAIL_CF_ADMIN,
    resend:!!env.MAIL_RESEND_ADMIN,domains:[...domains]}});
}

async function register(env,email) {
  const db = env.DB;
  // Forwarding changes take the destination domain lock as well as the source
  // lock. This check and the insert cannot race a newly verified destination.
  const state = await readForwards(env);
  for (const source of new Set([...Object.keys(state.defaults), ...Object.keys(state.overrides)])) {
    const rule = forwardRule(state,source);
    if (rule.enabled && rule.destination === email)
      throw new MailError('此地址是正在使用的转发目标，请先关闭或更换转发目标。',409);
  }
  const [added,restored] = await db.batch([
    db.prepare('INSERT OR IGNORE INTO mailboxes(address,created_at) VALUES(?,?)').bind(email,Date.now()),
    db.prepare('DELETE FROM removed_mailboxes WHERE address=?').bind(email)
  ]);
  if (!added.meta.changes && !restored.meta.changes) throw new MailError('该邮箱已存在。',409);
  return json({address:email});
}

function archive(db,domain,email,now) {
  const where = email ? 'address=?' : "substr(address,instr(address,'@')+1)=?";
  return db.prepare('INSERT OR IGNORE INTO removed_mailboxes(address,removed_at) SELECT address,? FROM mailboxes WHERE '+where)
    .bind(now,email||domain);
}

async function remove(db,domain,email) {
  const result = await archive(db,domain,email,Date.now()).run();
  if (!result.meta.changes) throw new MailError('没有可暂停的邮箱，请刷新后重试。',404);
  return json({message:'已暂停邮箱。历史邮件、独立转发和服务商配置已保留。',count:result.meta.changes});
}

// Bind confirmation to the current team, provider object, local mailbox list
// and key revision. The browser never supplies a provider ID for deletion.
async function releaseDomain(env,domain,cleanupDns,confirmation) {
  const config = settings(env);
  if (!allowed(config,domain) || !env.MAIL_CF_ADMIN || !env.MAIL_RESEND_ADMIN)
    throw new MailError('此域名需要当前账户的长期 Cloudflare 和 Resend 管理授权。',403);
  const preview = confirmation===undefined;
  const db = env.DB;
  const {results} = await db.prepare(
    "SELECT m.address,r.removed_at FROM mailboxes m LEFT JOIN removed_mailboxes r ON r.address=m.address "+
    "WHERE substr(m.address,instr(m.address,'@')+1)=? ORDER BY m.address").bind(domain).all();
  if (!results.length) throw new MailError('本系统未登记该域名，无法释放。',404);
  const addresses = results.filter(row=>row.removed_at==null).map(row=>row.address);
  const previous = await db.prepare('SELECT released_at,retired_hashes FROM resend_releases WHERE domain=?').bind(domain).first();
  const saved = await db.prepare('SELECT updated_at FROM sender_keys WHERE domain=?').bind(domain).first();
  const retired = await retireBindings(env,domain,previous?.retired_hashes);
  await assertZone({token:env.MAIL_CF_ADMIN,accountId:config.accountId,domain});
  const token = env.MAIL_RESEND_ADMIN.trim();
  const info = await inspectResendDomain(token,domain);
  const id = info?.id;
  const plan = cleanupDns ? await sendingPlan(env,config.accountId,domain,info,'cleanup') : null;
  const fingerprint = await confirmPlan(token,'resend-release',domain,
    [config.accountId,id,results,previous,saved,retired,plan?.snapshot],confirmation);
  if (preview) return json({domain,addresses,found:!!id,fingerprint,rows:plan?.rows});
  if (plan) await plan.backup();
  if (id) await deleteResendDomain(token,id);
  // D1 applies this batch atomically. If it fails, a new preview will see
  // the remote absence and allow retry without deleting a replacement ID.
  const now = Date.now();
  let removed;
  try {
    [removed] = await db.batch([
      archive(db,domain,null,now),
      db.prepare('DELETE FROM sender_keys WHERE domain=?').bind(domain),
      db.prepare('INSERT OR REPLACE INTO resend_releases(domain,retired_hashes,released_at) VALUES(?,?,?)')
        .bind(domain,retired,now)
    ]);
  } catch {
    throw new MailError('Resend 已无该域名，本地清理结果未确认，未删除 DNS。请刷新邮箱列表并重新预览，确认仅清理本地配置。',503);
  }
  const count = removed.meta.changes;
  let message = (id ? '已从 Resend 删除 '+domain+'，释放 1 个域名名额。' : domain+' 在当前 Resend 团队未占用名额。')+
    (count ? '已暂停 '+count+' 个邮箱。' : '')+
    '本地发信配置已清理，历史邮件、收信 MX、路由和独立转发已保留。';
  if (!plan) return json({message:message+'未修改 Cloudflare DNS。',count});
  // DNS is a separate service. A failure here cannot undo a provider deletion.
  try {
    const {deleted} = await plan.apply();
    return json({message:message+'已清理 '+deleted+' 条发信 DNS，其他记录未改动。',count});
  } catch {
    return json({message:message+'发信 DNS 清理失败或结果未确认。请下载最近的发信 DNS 备份，在 Cloudflare 核查剩余记录。',count,dnsCleanupFailed:true});
  }
}

// Do not race another administrator adding DNS, creating a key or removing a domain.
export async function withLock(db,domain,run) {
  const now = Date.now(), holder = crypto.randomUUID();
  const lock = await db.prepare('INSERT INTO setup_locks(domain,holder,expires) VALUES(?,?,?) '+
    'ON CONFLICT(domain) DO UPDATE SET holder=excluded.holder, expires=excluded.expires WHERE setup_locks.expires<?')
    .bind(domain,holder,now+300000,now).run();
  if (!lock.meta.changes) throw new MailError('此域名正在配置，请稍后刷新再试。',409);
  try { return await run(); }
  finally { await db.prepare('DELETE FROM setup_locks WHERE domain=? AND holder=?').bind(domain,holder).run(); }
}

async function route(db,email,options) {
  const result = await configureRouting({...options,address:email});
  // A catch-all can be shadowed by another address's existing exact rule.
  await db.prepare('INSERT OR REPLACE INTO mail_routes(target,routing,checked_at) VALUES(?,?,?)')
    .bind(email,result.matched || result.routing,Date.now()).run();
  return json(result);
}

async function setup(path,env,input,email,domain) {
  const row = await env.DB.prepare('SELECT k.domain AS saved, k.updated_at, d.retired_hashes, d.released_at FROM mailboxes m '+
    'LEFT JOIN sender_keys k ON k.domain=?1 LEFT JOIN resend_releases d ON d.domain=?1 '+
    'WHERE m.address=? AND NOT EXISTS(SELECT 1 FROM removed_mailboxes WHERE address=m.address)').bind(domain,email).first();
  if (!row) throw new MailError('请先添加或恢复该邮箱。',404);
  const bound = !!await activeBinding(env,email,row.retired_hashes);
  if (path==='/api/setup/key') {
    if (bound) throw new MailError('该域名使用 Worker Secret，无法从网页替换。',409);
    if (row.saved && input.replace!==true) throw new MailError('请确认替换已有的发信密钥。',409);
    await checkSendingKey(input.sendKey);
    await saveKey(env,domain,input.sendKey,input.replace===true,row.retired_hashes);
    return json({message:'发信密钥已加密保存。请自行试发，确认密钥对应当前域名。'});
  }
  const config = settings(env);
  const accountId = config.accountId;
  const managed = allowed(config,domain);
  const cloudflare = managed && env.MAIL_CF_ADMIN;
  const resend = managed && env.MAIL_RESEND_ADMIN;
  const token = cloudflare || input.cfToken;
  const canResume = !!(cloudflare && resend);
  if (Object.hasOwn(input,'resumeId') && !canResume)
    throw new MailError('继续验证需要当前账户的长期 Cloudflare 和 Resend 管理授权。',403);
  const preview = path==='/api/setup/mx-preview';
  if (path==='/api/setup/mx-backup') return json(await lastBackup(env.STORAGE,domain));
  let mx;
  if (preview || Object.hasOwn(input,'migration')) {
    if (!cloudflare) throw new MailError('迁移 MX 需要当前域名的长期 Cloudflare 管理授权。',403);
    if (!preview && (path!=='/api/setup/routing' || input.mode!=='exact' || input.enableRouting!==true ||
        input.replaceDrop===true || input.migration?.domain!==domain || typeof input.migration?.fingerprint!=='string'))
      throw new MailError('请先预览并确认要覆盖的域名，仅允许精确收信规则。');
    const boxes=await env.DB.prepare("SELECT address FROM mailboxes WHERE substr(address,instr(address,'@')+1)=? "+
      'AND address NOT IN (SELECT address FROM removed_mailboxes) ORDER BY address').bind(domain).all();
    mx={storage:env.STORAGE,addresses:boxes.results.map(b=>b.address),preview,confirmation:input.migration};
    if (preview) return json(await configureRouting({accountId,token,address:email,mode:'exact',enableRouting:true,mx}));
  }
  if (path==='/api/setup/routing') {
    return route(env.DB,email,{accountId,token,mode:input.mode,mx,
      enableRouting:input.enableRouting===true,replaceDrop:input.replaceDrop===true});
  }
  const write = input.writeDns===true;
  const dnsPreview = path==='/api/setup/sending-preview';
  const repair = dnsPreview || Object.hasOwn(input,'replaceDns');
  if (repair && !canResume)
    throw new MailError('覆盖发信 DNS 需要当前账户的长期 Cloudflare 和 Resend 管理授权。',403);
  // Never use the stored DNS token to verify a domain in an arbitrary Resend team.
  if (write && cloudflare && !resend) throw new MailError('请先配置本团队的 Resend 管理密钥，或取消自动写入 DNS。');
  if (resend || write) await assertZone({token,accountId,domain});
  const options = {token:resend||input.resendToken,domain,canResume,resumeId:input.resumeId,
    hasKey:bound||!!row.saved,reissued:row.released_at!=null,
    saveKey:secret=>saveKey(env,domain,secret,false,row.retired_hashes)};
  if (!repair) return json(await setupResend({...options,writeDns:write,
    applyDns:write ? records=>configureSendingDns({token,accountId,domain,records}) : undefined}));

  const inspected = await inspectResendDomain(resend.trim(),domain);
  const plan = await sendingPlan(env,accountId,domain,inspected,'replace');
  const fingerprint = await confirmPlan(resend.trim(),'resend-replace',domain,
    [accountId,email,row,bound,inspected.id,plan.snapshot],input.replaceDns);
  if (dnsPreview) return json({domain,rows:plan.rows,fingerprint});
  await plan.backup();
  const {added,replaced} = await plan.apply();
  const summary = '已更新 '+replaced+' 条、补齐 '+added+' 条发信 DNS。';
  try {
    const result = await setupResend({...options,inspected});
    return json({...result,...(result.resumeId ? {dnsSummary:summary} : {}),message:summary+result.message});
  } catch (error) {
    const detail = error instanceof MailError ? error.message : '请核对 Resend 的验证和密钥状态。';
    throw new MailError(summary+'后续验证或密钥配置未完成。'+detail,error.status||502);
  }
}

export async function manage(request,env,path,ctx) {
  const body = await bodyWithin(request,8192);
  const input = await body.json().catch(e=>{throw e instanceof MailError ? e : new MailError('请求内容无效。');});
  if (!input || typeof input!=='object' || Array.isArray(input)) throw new MailError('参数无效。');
  if (Object.hasOwn(input,'resumeId') && (path!=='/api/setup/sending' || input.writeDns!==false ||
      !validResendId(input.resumeId) || Object.keys(input).some(k=>!['address','resumeId','writeDns'].includes(k))))
    throw new MailError('继续验证只能检查现有发信域名，请重新打开「配置收发」。');
  const preview = path==='/api/mailboxes/resend-preview';
  const backup = path==='/api/setup/sending-backup';
  const releasing = Object.hasOwn(input,'releaseResend');
  const whole = preview || backup || (path==='/api/mailboxes/remove' && Object.hasOwn(input,'domain'));
  if (releasing && (!whole || path!=='/api/mailboxes/remove' || typeof input.releaseResend?.fingerprint!=='string'))
    throw new MailError('请在「管理域名」或「已暂停的邮箱」中确认释放 Resend 名额。');
  if ((Object.hasOwn(input,'cleanupDns') && (!preview || typeof input.cleanupDns!=='boolean')) ||
      (releasing && Object.hasOwn(input.releaseResend,'cleanupDns') && typeof input.releaseResend.cleanupDns!=='boolean'))
    throw new MailError('请重新预览要清理的 DNS 记录。');
  if (Object.hasOwn(input,'replaceDns') && (path!=='/api/setup/sending' || input.writeDns!==true ||
      typeof input.replaceDns?.fingerprint!=='string'))
    throw new MailError('请先在「发信」预览并确认要覆盖的记录。');
  if (whole && (Object.hasOwn(input,'address') || typeof input.domain!=='string') ||
      !whole && typeof input.address!=='string') throw new MailError('请指定一个邮箱或域名。');
  const email = whole ? null : address(input.address);
  const domain = domainOf(email || address('x@'+input.domain.trim()));
  if (backup) {
    if (!allowed(settings(env),domain) || !await env.DB.prepare(
      "SELECT 1 FROM mailboxes WHERE substr(address,instr(address,'@')+1)=? LIMIT 1").bind(domain).first())
      throw new MailError('此域名不在当前邮箱管理范围内。',403);
    return json(await lastSendingBackup(env.STORAGE,domain));
  }
  if (preview) return releaseDomain(env,domain,input.cleanupDns===true);
  if (path==='/api/setup/mx-preview' || path==='/api/setup/mx-backup' || path==='/api/setup/sending-preview')
    return setup(path,env,input,email,domain);
  const operation=withLock(env.DB,domain,async()=>{
    if (path==='/api/mailboxes') return register(env,email);
    if (releasing) return releaseDomain(env,domain,input.releaseResend.cleanupDns===true,input.releaseResend);
    if (path==='/api/mailboxes/remove') return remove(env.DB,domain,email);
    return setup(path,env,input,email,domain);
  });
  // Let an in-flight cutover or key save finish on disconnect. Never schedule another poll here.
  if (releasing || path==='/api/setup/sending' || (path==='/api/setup/routing' && input.migration))
    ctx?.waitUntil(operation.catch(()=>{}));
  return operation;
}
