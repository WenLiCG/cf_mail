import { MailError, address } from './common.js';

const invalid = () => new MailError('Resend 返回异常，请在 Domains 和 API Keys 核对操作结果后重试。', 502);
export const validId = id => typeof id === 'string' && /^[a-z0-9_-]{1,80}$/i.test(id);
const permission = () => new MailError('请核对 Resend 团队并使用有效的临时 Full access 密钥，Sending access 只能发信。');

async function request(token, path, method = 'GET', body) {
  let response, data;
  try {
    response = await fetch('https://api.resend.com' + path, {
      method, redirect: 'manual', signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    data = await response.json().catch(() => null);
  } catch {
    throw new MailError('Resend 请求超时或响应异常，请先在 Domains 和 API Keys 核对是否已创建，稍后再试。', 502);
  }
  if (!response.ok) {
    const reason = typeof data?.message === 'string' ? data.message : '';
    if (method === 'POST' && path === '/domains' && /limit|quota|upgrade|maximum|free plan|only (?:add|have)/i.test(reason)) {
      throw new MailError('Resend 的可用域名名额可能已用完。请检查团队套餐和 Domains 列表，可先仅配置收信。');
    }
    if ([401, 403].includes(response.status) || data?.name === 'restricted_api_key' || /api key is invalid/i.test(reason)) throw permission();
    if (response.status === 429) throw new MailError('Resend 请求过于频繁，请稍后再试。', 429);
    if (response.status === 404 && method === 'GET' && path.startsWith('/domains/'))
      throw new MailError('原 Resend 发信域名已不存在，请刷新后重新配置。',409);
    if (method === 'POST' && path === '/domains') {
      throw new MailError('Resend 未能添加域名，请检查套餐域名上限、团队归属及是否已在其他账户注册。');
    }
    throw new MailError('Resend 操作失败，请检查团队权限、Domains 验证状态和 API Keys 列表后重试。', 502);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid();
  return data;
}

async function findByName(api, path, name, ids = new Set()) {
  let after = '';
  for (;;) {
    const page = await api(path + '?limit=100' + after);
    if (!Array.isArray(page.data) || typeof page.has_more !== 'boolean') throw invalid();
    for (const item of page.data) {
      if (!validId(item?.id) || ids.has(item.id) || typeof item.name !== 'string') throw invalid();
      ids.add(item.id);
      if (item.name.toLowerCase() === name) return item;
    }
    if (!page.has_more) return null;
    if (!page.data.length) throw invalid();
    after = '&after=' + page.data.at(-1).id;
  }
}

function checkDomain(info, domain, id) {
  if (!validId(id) || info.id !== id || typeof info.name !== 'string' || info.name.toLowerCase() !== domain ||
      !['not_started', 'pending', 'verified', 'failed', 'temporary_failure', 'partially_verified', 'partially_failed'].includes(info.status)) throw invalid();
  if (info.capabilities?.sending !== 'enabled') {
    throw new MailError('未确认此域名可发信。请在 Resend → Domains 检查并启用 Sending 后重试。');
  }
}

// Only the provider's ID for the exact, sending-only domain is eligible.
// Never infer ownership of a team API key from its display name.
export async function inspectResendDomain(token, domain) {
  const api = path => request(token,path);
  const found = await findByName(api,'/domains',domain);
  if (!found) return null;
  const info = await api('/domains/'+found.id);
  checkDomain(info,domain,found.id);
  if (info.capabilities.receiving!=='disabled')
    throw new MailError('未确认 Resend 收信已关闭。请到 Resend → Domains 核对收信安排后手动处理。',409);
  return info;
}

export function sendingRecords(info) {
  if (!Array.isArray(info?.records)) throw invalid();
  const records = info.records.filter(r => r?.record === 'DKIM' || r?.record === 'SPF');
  if (!records.length || records.some(r => !r.name || !r.type || !r.value)) throw invalid();
  return records;
}

export async function deleteResendDomain(token, id) {
  if (!validId(id)) throw invalid();
  try {
    const response = await request(token,'/domains/'+id,'DELETE');
    if (response.object!=='domain' || response.id!==id || response.deleted!==true) throw invalid();
  } catch (error) {
    const reason = error.status===429 ? '请求过于频繁，请稍后再试。' : '';
    throw new MailError(reason+'未确认 Resend 域名删除成功，本地邮箱和密钥未变。请在 Resend → Domains 查看域名，再重新预览。',error.status===429?429:502);
  }
}

async function createSendingKey(api, domain, id, saveKey, adminToken, reissued) {
  if (typeof saveKey !== 'function') throw new MailError('请先配置发信密钥存储。');
  const name = 'g60-mail-' + (!reissued && domain.length <= 41 ? domain : id.slice(0, 41).toLowerCase());
  const oldIds = new Set();
  if (await findByName(api, '/api-keys', name, oldIds)) {
    throw new MailError('Resend → API Keys 已存在 ' + name + '，无法再次读取。请先核对用途并改名，或仅撤销确认未使用的同名密钥后重试。');
  }
  const key = await api('/api-keys', 'POST', { name, permission: 'sending_access', domain_id: id });
  if (!validId(key.id) || oldIds.has(key.id) || key.token === adminToken) throw invalid();
  try {
    if (typeof key.token !== 'string' || !/^re_[a-z0-9_-]+$/i.test(key.token)) throw invalid();
    if (await saveKey(key.token) === false) throw invalid();
  } catch {
    try {
      const result = await api('/api-keys/' + key.id, 'DELETE');
      if (result.id !== key.id || result.deleted !== true) throw invalid();
    } catch {
      throw new MailError('密钥未保存，自动撤销也未确认。请在 Resend → API Keys 核对并撤销本次新建的 ' + name + ' 后重试。', 502);
    }
    throw new MailError('密钥未保存，已撤销本次创建的密钥。请检查密钥存储并刷新页面后重试。', 502);
  }
}

export async function setupResend({ token, domain, applyDns, writeDns=false, saveKey, hasKey, reissued=false, inspected, canResume=false, resumeId }) {
  if (typeof token !== 'string' || !token.trim()) throw permission();
  domain = address('x@' + domain).slice(2);
  token = token.trim();
  const api = (...args) => request(token, ...args);
  // Continue only the original domain. A stale poll must never recreate it,
  // repeat DNS changes or trigger verification on another domain with the same name.
  const resuming = resumeId !== undefined;
  if (resuming && (!canResume || !validId(resumeId) || inspected || applyDns || writeDns))
    throw new MailError('发信验证参数无效，请重新打开「配置收发」。');
  const found = resuming ? {id:resumeId} : inspected || await findByName(api, '/domains', domain);
  let info = inspected || (found ? await api('/domains/' + found.id) : await api('/domains', 'POST', {
    name: domain, region: 'ap-northeast-1', capabilities: { sending: 'enabled', receiving: 'disabled' }
  }));
  const id = found?.id ?? info.id;
  checkDomain(info, domain, id);
  // Resend may still consider a domain verified after a DNS record was removed.
  if (applyDns && (writeDns || info.status !== 'verified')) {
    const records = sendingRecords(info);
    try {
      await applyDns(records);
    } catch (error) {
      if (error instanceof MailError) throw error;
      throw new MailError('发信 DNS 写入失败，请对照 Resend → Domains 在 Cloudflare 中核对 DKIM 和 SPF 记录后重试。');
    }
  }
  if (!resuming && info.status !== 'verified') {
    // Pending and temporary failures are already being rechecked by Resend.
    if (['not_started', 'failed', 'partially_failed'].includes(info.status)) {
      const verification = await api('/domains/' + id + '/verify', 'POST', {});
      if (verification.id !== id) throw invalid();
    }
    info = await api('/domains/' + id);
    checkDomain(info, domain, id);
  }
  if (info.status.startsWith('partially_')) {
    return { verified:false,message:'Resend 仅部分验证通过。请在 Domains 核对 Sending，保留 Cloudflare 的根域收信 MX。如果仅发信已验证，可在「手动排查」保存该域的 Sending access 密钥。' };
  }
  if (info.status !== 'verified') {
    if (canResume && ['pending','temporary_failure','not_started'].includes(info.status))
      return { verified:false, resumeId:id, message:'Resend 正在验证发信域名。' };
    return { verified: false, message: 'Resend 尚未完成验证。请按 Domains 的发信记录核对 Cloudflare 中的 DKIM、SPF、发信子域 MX 和所列 CNAME，保留根域收信 MX。待 DNS 生效后重试。' };
  }
  if (!hasKey) await createSendingKey(api, domain, id, saveKey, token, reissued);
  return { verified: true, message: hasKey ? 'Resend 域名已验证，沿用已有发信密钥。' : 'Resend 域名已验证，已保存仅限该域名发信的密钥。' };
}
