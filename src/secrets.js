import { MailError, boundKeys } from './common.js';

const bytes = s => Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const base64 = b => btoa(String.fromCharCode(...new Uint8Array(b)));
const encode = s => new TextEncoder().encode(s);
const unavailable = () => new MailError('发信密钥存储不可用，请检查 Worker 的 MAIL_SETUP 配置。',503);

export function settings(env) {
  try { return JSON.parse(env.MAIL_SETUP || '{}'); }
  catch { throw unavailable(); }
}

async function wrappingKey(env) {
  const key = bytes(settings(env).wrappingKey);
  if (key.length !== 32) throw unavailable();
  return crypto.subtle.importKey('raw',key,'AES-GCM',false,['encrypt','decrypt']);
}

// A Worker cannot edit its own bindings. Ignore only the retired values so
// rotating the secret later still works without changing the other domains.
async function keyHash(secret) {
  return base64(await crypto.subtle.digest('SHA-256',encode(secret)));
}

export async function retireBindings(env,domain,previous) {
  const current = await Promise.all(boundKeys(env,domain).map(keyHash));
  return JSON.stringify([...new Set([...JSON.parse(previous || '[]'),...current])]);
}

export async function activeBinding(env,from,retired) {
  const hashes = JSON.parse(retired || '[]');
  for (const key of boundKeys(env,from.split('@')[1])) {
    if (!hashes.length || !hashes.includes(await keyHash(key))) return key;
  }
  return null;
}

export async function saveKey(env,domain,secret,replace=false,retired=null) {
  if (await activeBinding(env,'sender@'+domain,retired)) throw new MailError('该域名使用 Worker Secret，请在 Cloudflare 管理该密钥。',409);
  if (retired && JSON.parse(retired).includes(await keyHash(secret))) throw new MailError('此密钥已停用，请为重新验证的域名创建新密钥。',409);
  let sealed;
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encode(domain)},await wrappingKey(env),encode(secret));
    sealed = 'v1.'+base64(iv)+'.'+base64(cipher);
  } catch { throw unavailable(); }
  const conflict = replace ? 'DO UPDATE SET sealed_key=excluded.sealed_key, updated_at=excluded.updated_at' : 'DO NOTHING';
  const result = await env.DB.prepare('INSERT INTO sender_keys(domain,sealed_key,updated_at) VALUES(?,?,?) ON CONFLICT(domain) '+conflict)
    .bind(domain,sealed,Date.now()).run();
  if (!result.meta.changes) throw new MailError('发信密钥已存在。请刷新并明确确认替换。',409);
}

export async function senderKey(env,from,sealed,retired) {
  const bound = await activeBinding(env,from,retired);
  if (bound || !sealed) return bound;
  try {
    const [version,nonce,data] = sealed.split('.');
    if (version!=='v1') throw unavailable();
    const domain = from.split('@')[1];
    const decrypted = await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(nonce),additionalData:encode(domain)},
      await wrappingKey(env),bytes(data));
    return new TextDecoder().decode(decrypted);
  } catch { throw unavailable(); }
}

// Sending-only keys are rejected by the domain management endpoint. It cannot
// tell which specific domain the key was restricted to. Do not send test email.
export async function checkSendingKey(key) {
  if (typeof key === 'string' && /^re_[\w-]{1,500}$/.test(key)) {
    try {
      const res = await fetch('https://api.resend.com/domains?limit=1',{
        headers:{Authorization:'Bearer '+key}, redirect:'manual',signal:AbortSignal.timeout(10000)
      });
      if (res.status === 401 && (await res.json()).name === 'restricted_api_key') return;
      if (res.status === 429 || res.status >= 500) throw new Error();
    } catch { throw new MailError('暂时无法验证发信密钥权限，请稍后重试。',502); }
  }
  throw new MailError('只接受有效的 Resend Sending access 发信密钥，请在创建时限定当前域名。');
}
