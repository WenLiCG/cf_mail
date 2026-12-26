import { MailError } from './common.js';
import { prepareSendingDns } from './cloudflare.js';
import { sendingRecords } from './resend.js';

const prefix = domain => 'sending-dns-backup/' + domain + '/';
const expired = () => new MailError('域名、DNS 或邮箱信息已变化，或预览已过期。请重新预览并确认。',409);

// Bind the confirmation to a server-rendered plan. No DNS values or record
// IDs supplied by a browser are ever used to construct the batch.
export async function confirmPlan(token,scope,domain,state,confirmation) {
  const preview = confirmation === undefined;
  const issuedAt = preview ? Date.now() : Number(String(confirmation?.fingerprint).split('.')[0]);
  if (!preview && (confirmation?.domain !== domain || !Number.isSafeInteger(issuedAt) ||
      issuedAt > Date.now() || Date.now()-issuedAt > 600000)) throw expired();
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw',encoder.encode(token),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const message = encoder.encode(JSON.stringify([scope,domain,issuedAt,state]));
  const proof = await crypto.subtle.sign('HMAC',key,message);
  const fingerprint = issuedAt + '.' + btoa(String.fromCharCode(...new Uint8Array(proof)));
  if (!preview && confirmation.fingerprint !== fingerprint) throw expired();
  return fingerprint;
}

export async function sendingPlan(env,accountId,domain,info,mode) {
  if (!info) throw new MailError(mode === 'cleanup'
    ? '当前 Resend 团队不存在此域名，无法核对 DNS。请取消清理 DNS，仅清除本地发信配置。'
    : 'Resend 尚无此域名。请先取消覆盖，使用「配置并验证发信」添加域名，再按需预览。',409);
  const options = {token:env.MAIL_CF_ADMIN,accountId,domain,records:sendingRecords(info),mode};
  const {rows,snapshot} = await prepareSendingDns(options);
  const state = JSON.stringify(snapshot);
  return {
    rows,snapshot,
    async backup() {
      const needed = mode === 'cleanup' ? 'delete' : 'replace';
      if (rows.some(r=>r.action==='blocked') || !rows.some(r=>r.action===needed))
        throw new MailError('没有可安全执行的变更，请取消勾选并查看预览提示。',409);
      const createdAt = Date.now();
      const key = prefix(domain) + (Number.MAX_SAFE_INTEGER-createdAt) + '-' + crypto.randomUUID() + '.json';
      const body = JSON.stringify({domain,mode,createdAt,rows,snapshot});
      try {
        await env.STORAGE.put(key,body,{httpMetadata:{contentType:'application/json'}});
        if (await (await env.STORAGE.get(key))?.text() !== body) throw new Error();
      } catch {
        throw new MailError('发信 DNS 备份保存或回读失败，未修改 DNS 或删除域名。请稍后重试。',503);
      }
    },
    async apply() {
      // A release involves another provider between backup and deletion.
      // Read the zone again so we never apply a stale batch after that wait.
      const fresh = await prepareSendingDns(options);
      if (JSON.stringify(fresh.snapshot) !== state) throw expired();
      return fresh.apply();
    }
  };
}

export async function lastSendingBackup(storage,domain) {
  const list = await storage.list({prefix:prefix(domain),limit:1});
  if (!list.objects.length) throw new MailError('此域名还没有发信 DNS 变更备份。',404);
  const data = await (await storage.get(list.objects[0].key))?.json();
  if (data?.domain !== domain || !Array.isArray(data.rows))
    throw new MailError('发信 DNS 备份读取失败，请核对私有存储。',503);
  return data;
}
