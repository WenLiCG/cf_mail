import { address as parseAddress, MailError } from './common.js';
import { migrateMx } from './mx.js';

const worker = 'g60-mail';
const api = 'https://api.cloudflare.com/client/v4';
const invalid = () => new MailError('Cloudflare 返回的信息不完整，请到控制台核对实际配置后再检查。', 502);
const conflict = message => new MailError(message, 409);
const host = value => String(value ?? '').toLowerCase().replace(/\.$/, '');
const txt = value => String(value ?? '').trim().replace(/^"|"$/g, '').replace(/"\s*"/g, '');

// The API token is supplied for this invocation only. Do not echo upstream errors.
function client(token, accountId) {
  if (!/^[a-f0-9]{32}$/i.test(accountId || '')) throw new MailError('请先配置 Cloudflare 账户 ID。');
  if (typeof token !== 'string' || !/^[a-z0-9_-]{1,512}$/i.test(token.trim())) {
    throw new MailError('请输入有效的 Cloudflare API 令牌。');
  }
  async function call(path, method = 'GET', body) {
    let response, data;
    try {
      response = await fetch(api + path, {
        method, redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: {Authorization: 'Bearer ' + token.trim(), 'Content-Type': 'application/json'},
        body: body ? JSON.stringify(body) : undefined
      });
      data = await response.json();
    } catch {
      if (response?.ok || !response) throw new MailError('未收到 Cloudflare 的有效响应，请先检查当前配置再重试。', 502);
    }
    if (response.status === 429) throw new MailError('Cloudflare 请求过于频繁，请稍后再检查。', 429);
    if ([401,403].includes(response.status) || (Array.isArray(data?.errors) && data.errors.some(e => [10000,9109].includes(e?.code)))) {
      throw new MailError('Cloudflare 拒绝访问，请检查令牌有效期、目标域名和所需权限。', 403);
    }
    if (!response.ok || data?.success !== true) {
      const area = path.includes('/dns_records') ? 'DNS 记录' : path.includes('/email/') ? 'Email Routing 设置和规则' : '域名和账户';
      throw new MailError('Cloudflare 请求失败，请到控制台核对' + area + '，并检查 API 令牌权限。', 502);
    }
    return data;
  }
  async function list(path, params = {}) {
    const items = [];
    for (let page = 1; page <= 10; page++) {
      const query = new URLSearchParams({...params, per_page: 50, page});
      const {result, result_info: info} = await call(path + '?' + query);
      if (!Array.isArray(result) || (info?.page != null && info.page !== page)) throw invalid();
      items.push(...result);
      if (info?.total_pages != null ? page >= info.total_pages :
          info?.total_count != null ? items.length >= info.total_count : result.length < 50) return items;
      if (!result.length) throw invalid();
    }
    throw new MailError('记录过多，未能完成全部检查。请在 Cloudflare 控制台手动配置。');
  }
  return { call, list };
}

export async function verifiedDestinations(token, accountId) {
  const { list } = client(token, accountId);
  const records = await list('/accounts/' + accountId + '/email/routing/addresses');
  return records.filter(r => typeof r?.verified === 'string' && Number.isFinite(Date.parse(r.verified)))
    .map(r => r.email);
}

async function openZone(token, accountId, domain) {
  const { call, list } = client(token, accountId);
  const zones = await list('/zones', {name: domain, 'account.id': accountId, status:'active'});
  const zone = zones[0];
  if (zones.length !== 1 || zone?.name !== domain || zone.status !== 'active' ||
      zone.account?.id !== accountId || !/^[a-f0-9]{32}$/i.test(zone.id)) {
    throw conflict('未找到当前账户下已激活的同名域名。请检查域名、账户和令牌范围，不能借用父域的配置。');
  }
  const root = '/zones/' + zone.id;
  return {
    id: zone.id,
    request: async (path, ...args) => (await call(root + path, ...args)).result,
    list: (path, params) => list(root + path, params)
  };
}

const routingPath = '/email/routing';
const rulesPath = routingPath + '/rules';
const catchPath = rulesPath + '/catch_all';
const targetsWorker = rule => rule?.enabled === true && rule.actions?.length === 1 &&
  rule.actions[0]?.type === 'worker' && rule.actions[0].value?.length === 1 && rule.actions[0].value[0] === worker;
const matches = (rule, address) => rule?.matchers?.some(m => m?.type === 'literal' &&
  m.field === 'to' && m.value?.toLowerCase() === address);
const all = rule => rule?.matchers?.length === 1 && rule.matchers[0]?.type === 'all';
const ready = settings => settings?.enabled === true && ['ready','unlocked'].includes(settings.status);

function parseDomain(value) {
  if (typeof value !== 'string') throw new MailError('请检查域名。');
  return parseAddress('x@' + value).split('@')[1];
}

export async function assertZone({token, accountId, domain}) {
  await openZone(token, accountId, parseDomain(domain));
}

// Inspect only the mail hostnames selected by the server. Record contents
// stay inside the Worker, including other TXT records at a shared name.
export async function readMailRecords({token,accountId,domain,names}) {
  const zone = await openZone(token,accountId,parseDomain(domain));
  const rows = await Promise.all([...new Set(names)].map(name=>zone.list('/dns_records',{name})));
  return rows.flat();
}

async function checkExisting(zone, domain) {
  const existing = await zone.list('/dns_records', {name:domain});
  for (const row of existing) {
    if (host(row.name) !== domain) throw invalid();
    // Cloudflare uses both route1/2/3 and per-zone host names such as amir.mx.cloudflare.net.
    if (row.type === 'MX' && !/^[a-z0-9-]+\.mx\.cloudflare\.net$/.test(host(row.content))) {
      throw conflict('根域名已有其他邮件服务的 MX。若要迁移整个域名，请勾选「覆盖现有根域 MX」预览并确认。原记录未修改。');
    }
  }
  for (const row of existing) {
    if (row.type === 'TXT' && /^v=spf1\b/i.test(txt(row.content)) &&
        !/^v=spf1\s+include:_spf\.mx\.cloudflare\.net\s+~all$/i.test(txt(row.content))) {
      throw conflict('根域名已有 SPF，请先在 Cloudflare 手动合并 SPF 并启用 Email Routing。');
    }
  }
}

async function activate(zone) {
  await zone.request(routingPath + '/dns', 'POST', {});
  const settings = await zone.request(routingPath);
  if (!ready(settings)) {
    throw conflict('已请求启用 Email Routing，尚未就绪。请检查 MX 和 SPF，等待生效后重试。');
  }
  return settings;
}

export async function configureRouting({token, accountId, address, mode, enableRouting = false, replaceDrop = false, mx}) {
  const email = parseAddress(address);
  if (!['check','exact','catch_all'].includes(mode)) throw new MailError('请选择收信规则。');
  const domain = email.split('@')[1];
  const zone = await openZone(token, accountId, domain);
  const settings = await zone.request(routingPath);
  if (mx && (mode!=='exact' || enableRouting!==true || replaceDrop!==false ||
      settings.enabled!==false || settings.status!=='unconfigured')) {
    throw conflict('覆盖 MX 仅适用于尚未开启 Email Routing 的域名，需选择精确规则并允许启用收信。');
  }
  return applyRouting(zone, settings, email, mode, enableRouting, replaceDrop, mx);
}

async function applyRouting(zone, settings, email, mode, enableRouting, replaceDrop, mx) {
  const check = mode === 'check';
  const blocked = message => {
    if (check) return {routing:'unknown', message};
    throw conflict(message);
  };
  if (!ready(settings)) {
    if (settings?.enabled !== false || settings.status !== 'unconfigured') {
      return blocked('Email Routing 尚未就绪，请在 Cloudflare 检查并修复根域的 MX 和 SPF。');
    }
    if (check || enableRouting !== true) return blocked('请先启用 Cloudflare Email Routing，或明确允许自动启用。');
  }

  const inspect = () => inspectRules(zone,email,mode,replaceDrop,blocked);
  const plan = await inspect();
  if (plan.routing === 'unknown') return plan;
  const {routing,write,matched} = plan;
  if (!ready(settings)) {
    // Activation may initialize routing rules. Check the new state before writing.
    const enable = async () => applyRouting(zone,await activate(zone),email,mode,false,replaceDrop);
    if (mx) return migrateMx(zone,email,{...mx,recheckRules:inspect},enable);
    await checkExisting(zone, email.split('@')[1]);
    return enable();
  }
  if (write) {
    const catchAll = routing === 'catch_all';
    const saved = await zone.request(catchAll ? catchPath : rulesPath, catchAll ? 'PUT' : 'POST', {
      name:'G60 Mail', enabled:true, actions:[{type:'worker', value:[worker]}],
      matchers: catchAll ? [{type:'all'}] : [{type:'literal', field:'to', value:email}]
    });
    if (!targetsWorker(saved) || !(catchAll ? all(saved) : matches(saved, email))) throw invalid();
  }
  const message = routing === 'exact' ? '精确地址规则已指向 g60-mail。' : '兜底规则已指向 g60-mail，已有精确规则优先。';
  return {routing, matched,
    message:message + (settings.status === 'unlocked' ? '收信 DNS 已解锁，请另核对 MX 是否仍指向 Cloudflare。' : '')};
}

async function inspectRules(zone,email,mode,replaceDrop,blocked) {
  const rules = await zone.list(rulesPath);
  const exact = rules.filter(rule => matches(rule, email));
  if (exact.length && (exact.length !== 1 || !targetsWorker(exact[0]))) {
    return blocked('此地址已有其他规则或停用的规则。请在 Email Routing 核对原用途并手动处理。');
  }
  const fallback = mode === 'catch_all' || !exact.length ? await zone.request(catchPath) : null;
  if (fallback && !all(fallback)) throw invalid();
  const catchWorker = all(fallback) && targetsWorker(fallback);
  const isDrop = fallback?.actions?.length === 1 && fallback.actions[0]?.type === 'drop';
  const inactiveEmpty = fallback?.enabled === false && fallback.actions?.length === 0;
  let write = false;
  let routing = exact.length && mode !== 'catch_all' ? 'exact' : catchWorker ? 'catch_all' : 'unknown';
  if (mode === 'catch_all' && !catchWorker) {
    if (!all(fallback) || (!isDrop && !inactiveEmpty) || fallback.source === 'wrangler') {
      throw conflict('已有其他兜底目标或由 Wrangler 管理，请在 Cloudflare 核对，系统不会覆盖。');
    }
    if (replaceDrop !== true) throw conflict('请明确确认允许将丢弃或停用的兜底规则交给 g60-mail。');
    routing = 'catch_all';
    write = true;
  } else if (routing === 'unknown') {
    if (!all(fallback) || (!isDrop && fallback.enabled !== false)) {
      return blocked('当前兜底规则有其他收件目标。请先核对原收件安排，再手动设置精确规则。');
    }
    if (mode === 'check') return blocked('尚无通往 g60-mail 的收信规则，请添加精确地址规则或设置兜底。');
    if (email.length > 90) throw new MailError('地址超过 Cloudflare 精确规则的长度限制，请手动检查。');
    routing = 'exact';
    write = true;
  }
  return {routing,write,matched:exact.length ? 'exact' : routing};
}

// Only accept the provider's default signing key and return-path hosts.
export function sendingRecord(domain, record) {
  const name = host(record?.name);
  const label = name.endsWith('.' + domain) ? name.slice(0, -domain.length - 1) : name;
  const type = record?.type;
  const value = record?.value;
  if (typeof record?.name !== 'string' || typeof type !== 'string' || typeof value !== 'string')
    throw new MailError('Resend DNS 记录格式错误。');
  const content = type === 'TXT' ? txt(value) : host(value);
  const post = {name:label + '.' + domain, type, content, ttl:300, proxied:false};
  switch (label + '/' + type) {
    case 'resend._domainkey/TXT':
      if (/^(?:v=DKIM1; *)?(?:k=rsa; *)?p=[A-Za-z0-9+/]{16,1024}={0,2};?$/.test(content)) return post;
      break;
    case 'send/MX':
      if (/^feedback-smtp\.[a-z0-9-]+\.amazonses\.com$/.test(content) && record.priority === 10) return {...post, priority:10};
      break;
    case 'send/TXT':
      if (content === 'v=spf1 include:amazonses.com ~all') return post;
      break;
    case 'rsend/CNAME':
      if (content === 'send.forge.rmta.net') return post;
      break;
    case 'mail/CNAME':
      throw new MailError('Resend 要求使用 mail 子域名，可能与邮箱入口或网站冲突。请先核对现有服务，手动处理，切勿覆盖入口记录。');
  }
  throw new MailError('仅支持 Resend 默认发信记录，请到 Resend 核对记录名、类型和内容后手动配置。');
}

function sendingTargets(domain, records) {
  if (!Array.isArray(records) || !records.length || records.length > 4) throw new MailError('请检查 Resend 域名的发信记录。');
  const desired = records.map(record => sendingRecord(domain, record));
  if (new Set(desired.map(row => row.name + '/' + row.type)).size !== desired.length) throw new MailError('Resend 发信记录重复，请手动核对。');
  return desired;
}

// Cloudflare expects quoted TXT strings, split into chunks for larger DKIM keys.
function sendingPost(target) {
  if (target.type !== 'TXT') return target;
  return {...target, content:'"' + target.content.match(/.{1,255}/g).join('" "') + '"'};
}

async function missingSendingPosts(zone, desired) {
  const posts = [];
  for (const name of new Set(desired.map(row => row.name))) {
    const existing = await zone.list('/dns_records', {name});
    if (existing.some(row => host(row.name) !== name)) throw invalid();
    for (const target of desired.filter(row => row.name === name)) {
      const same = existing.filter(row => row.type === target.type);
      const mismatch = same.length > 1 || same.some(row => row.proxied || displayValue(row) !== displayValue(target));
      if (mismatch || existing.some(row => row.type !== target.type &&
          (row.type === 'CNAME' || target.type === 'CNAME' || row.type === 'NS'))) {
        throw conflict(name + ' 已有冲突记录。原记录未被覆盖。请在「发信」预览旧记录，或对照 Resend 手动核对 DNS。');
      }
      if (!same.length) posts.push(sendingPost(target));
    }
  }
  return posts;
}

export async function configureSendingDns({token, accountId, domain, records}) {
  domain = parseDomain(domain);
  const desired = sendingTargets(domain, records);
  const zone = await openZone(token, accountId, domain);
  const posts = await missingSendingPosts(zone, desired);
  if (!posts.length) return {message:'Resend 发信记录已匹配，无需修改。'};
  const saved = await zone.request('/dns_records/batch', 'POST', {posts});
  if (saved?.posts?.length !== posts.length || (await missingSendingPosts(zone, desired)).length) throw invalid();
  return {message:'已新增 ' + posts.length + ' 条 Resend 发信记录，请等待 DNS 生效后重新验证。'};
}

function editable(row) {
  const meta = row.meta || {};
  return typeof row.id === 'string' && /^[\da-f]{32}$/i.test(row.id) &&
    Number.isInteger(row.ttl) && row.ttl > 0 && !row.locked && !row.proxied &&
    !meta.read_only && !meta.email_routing && !meta.managed_by_apps && !meta.managed_by_argo_tunnel;
}

function displayValue(row) {
  if (!row) return '';
  if (row.type === 'TXT') return txt(row.content);
  return (row.type === 'MX' ? row.priority + ' ' : '') + host(row.content);
}

function planRecord(mode, domain, target, existing) {
  const {name,type} = target;
  const cleanup = mode === 'cleanup';
  const desired = sendingPost(target);
  let before = null;
  const plan = (action, after, reason) => ({
    row:{name,type,action,before:displayValue(before),after:displayValue(after),reason},
    record:{name,type,action,before,after,desired}
  });
  const unsafe = reason => cleanup ? plan('skip',before,reason) : plan('blocked',desired,reason);
  // send has both TXT and MX. Other sibling types cannot safely be presumed
  // to belong to this provider, even if one value happens to match.
  if (existing.some(r=>r.type!==type && !(name==='send.'+domain && ['TXT','MX'].includes(r.type))))
    return unsafe('同名下还有其他类型的记录，请在 Cloudflare 手动核对。');
  const same = existing.filter(r=>r.type===type);
  if (!same.length) return cleanup ? plan('skip',null,'未找到记录。') : plan('add',desired);
  if (same.length !== 1) return unsafe('同名同类型有多条记录，无法安全判断归属。');
  const old = same[0];
  if (!editable(old)) return unsafe('记录已代理、受保护或缺少编辑信息。');
  // Only retain whitelisted public values. In particular, an arbitrary TXT
  // must not be returned in the preview or persisted in the backup.
  try {
    sendingRecord(domain,{name,type,value:old.content,priority:old.priority});
  } catch {
    return unsafe('现有值不符合 Resend 默认发信记录格式，请手动核对。');
  }
  before = {id:old.id,name,type,content:old.content,ttl:old.ttl,proxied:false};
  if (type === 'MX') before.priority = old.priority;
  if (old.modified_on) before.modified_on = old.modified_on;
  if (old.comment) before.comment = old.comment;
  if (old.tags?.length) before.tags = [...old.tags].sort();
  if (displayValue(before) === displayValue(desired))
    return cleanup ? plan('delete',null) : plan('keep',before);
  if (cleanup) return unsafe('与当前 Resend 要求不符，保留原记录。');
  if (name !== 'resend._domainkey.'+domain && type !== 'MX')
    return unsafe('只允许替换旧的 DKIM 和退信 MX。');
  return plan('replace',{...before,content:desired.content});
}

function checkBatch(result, batch, replacements) {
  for (const [kind,expected] of Object.entries(batch)) {
    const saved = result?.[kind];
    if (!Array.isArray(saved) || saved.length !== expected.length ||
        new Set(saved.map(r=>r?.id)).size !== saved.length ||
        saved.some(r=>!/^[\da-f]{32}$/i.test(r?.id))) throw invalid();
    for (const entry of expected) {
      const match = saved.find(r=>entry.id ? r.id===entry.id : host(r.name)===entry.name && r.type===entry.type);
      const target = kind==='patches' ? replacements.get(entry.id) : entry;
      if (!match || (kind!=='deletes' && (match.proxied || host(match.name)!==target.name ||
          match.type!==target.type || displayValue(match)!==displayValue(target))))
        throw invalid();
    }
  }
}

// Callers generate this plan again under the domain lock and authenticate
// snapshot against the confirmed preview. Never apply client-provided rows.
export async function prepareSendingDns({token, accountId, domain, records, mode}) {
  if (!['replace','cleanup'].includes(mode)) throw new MailError('请选择发信 DNS 操作。');
  domain = parseDomain(domain);
  const targets = sendingTargets(domain, records).sort((a,b)=>
    (a.name+'/'+a.type).localeCompare(b.name+'/'+b.type));
  const zone = await openZone(token,accountId,domain);
  const names = [...new Set(targets.map(t=>t.name))];
  const byName = new Map(await Promise.all(names.map(async name=>{
    const existing = await zone.list('/dns_records',{name});
    if (existing.some(r=>host(r?.name)!==name)) throw invalid();
    return [name,existing];
  })));
  const plans = targets.map(t=>planRecord(mode,domain,t,byName.get(t.name)));
  const rows = plans.map(p=>p.row);
  const snapshot = {mode,domain,zoneId:zone.id,records:plans.map(p=>p.record)};
  const batch = {};
  const replacements = new Map();
  const blocked = rows.some(r=>r.action==='blocked');
  const ids = new Set();
  for (const {action,before,after} of snapshot.records) {
    if (before && ids.has(before.id)) throw invalid();
    if (before) ids.add(before.id);
    if (action==='delete') (batch.deletes ??= []).push({id:before.id});
    if (action==='replace') {
      replacements.set(before.id,{...after});
      (batch.patches ??= []).push({id:before.id,content:after.content});
    }
    if (action==='add') (batch.posts ??= []).push({...after});
  }
  async function apply() {
    if (blocked) throw conflict('发信 DNS 存在无法安全覆盖的记录，未执行任何变更。');
    if (Object.keys(batch).length) {
      const saved = await zone.request('/dns_records/batch','POST',batch);
      checkBatch(saved,batch,replacements);
    }
    return {added:batch.posts?.length || 0,replaced:batch.patches?.length || 0,deleted:batch.deletes?.length || 0};
  }
  return {rows,snapshot,apply};
}
