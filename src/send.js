import { address, filename, provider, bodyWithin, MailError, json } from './common.js';
import { senderKey } from './secrets.js';
import { readIncoming } from './incoming.js';

const MB = 1024 * 1024;
function base64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  const parts = [];
  for (let i = 0; i < bytes.length; i += 24576) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i+24576))));
  }
  return parts.join('');
}

async function sourceFor(form, env, from) {
  const ids = [...form.getAll('replyId'), ...form.getAll('forwardId')];
  const forwarding = form.has('forwardId');
  if (!forwarding && form.has('forwardFiles')) throw new MailError('请先指定要转发的邮件。');
  if (!ids.length) return;
  const [id] = ids;
  if (ids.length !== 1 || typeof id !== 'string' || !/^[a-f0-9-]{36,64}$/.test(id)) {
    throw new MailError('请只选择一封有效的原邮件。');
  }
  const row = await env.DB.prepare(
    'SELECT folder,mailbox,status,provider_id, EXISTS(SELECT 1 FROM removed_mailboxes WHERE address=messages.mailbox) AS paused '+
    'FROM messages WHERE id=? AND trashed=0'
  ).bind(id).first();
  if (!row || (row.folder === 'sent' && row.status !== 'sent')) {
    throw new MailError('原邮件不存在、已移到回收站或尚未成功发送。');
  }
  if (row.paused) throw new MailError('原邮件所属邮箱已暂停，请恢复后再发送。',403);
  if (!forwarding && row.mailbox !== from) throw new MailError('请使用原邮箱回复。');
  if (row.folder === 'inbox') {
    if (forwarding) throw new MailError('请选择已发送的邮件进行转发。');
    const {messageId} = await readIncoming(env,id);
    if (/^<[^<>\s\x00-\x1f]{1,500}>$/.test(messageId)) return {messageId};
    return;
  }

  const original = await (await env.STORAGE.get('sent/'+id))?.json();
  if (!original || original.from !== row.mailbox) throw new MailError('已发送的原邮件暂不可用，请稍后重试。',503);
  if (forwarding) return {files: original.attachments || []};
  // Resend returns a delivery UUID, not a Message-ID. A previous reply can
  // still reference the same conversation via the stored parent header.
  const messageId = [row.provider_id, original.headers?.['In-Reply-To']].find(value =>
    typeof value === 'string' && value.length <= 502 && /^<[^<>\s@\x00-\x1f\x7f]+@[^<>\s@\x00-\x1f\x7f]+>$/.test(value));
  return {messageId};
}

async function attachmentsFor(form, originals) {
  const indices = form.getAll('forwardFiles');
  const files = form.getAll('files').filter(f=>typeof f !== 'string' && f.name);
  const limit = () => new MailError('最多 10 个附件，总大小不能超过 5 MiB。');
  if (indices.length + files.length > 10) throw limit();
  if (new Set(indices).size !== indices.length) throw new MailError('请勿重复选择同一个原附件。');
  let total = files.reduce((sum,file)=>sum+file.size,0);
  const attachments = indices.map(index => {
    if (typeof index !== 'string' || !/^[0-9]$/.test(index) || !Array.isArray(originals) || !originals[index]) {
      throw new MailError('原附件不存在，请重新打开原邮件。');
    }
    const {filename:name, content} = originals[index];
    if (typeof name !== 'string' || typeof content !== 'string' || content.length % 4 !== 0) {
      throw new MailError('原附件暂不可用，请重新打开原邮件。',503);
    }
    // Sent objects already contain Base64. Avoid decoding and re-encoding large files.
    total += content.length / 4 * 3 - (content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0);
    return {filename:filename(name), content};
  });
  if (total > 5*MB) throw limit();
  for (const file of files) {
    attachments.push({filename:filename(file.name),content:base64(new Uint8Array(await file.arrayBuffer()))});
  }
  return attachments;
}

async function compose(req, env) {
  const form = await (await bodyWithin(req,6*MB)).formData().catch(e=>{
    if (e instanceof MailError) throw e;
    throw new MailError('邮件格式无效，请检查附件。');
  });
  const id = form.get('id');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
    throw new MailError('发送编号无效，请重新打开写信窗口。');
  const from = address(form.get('from'));
  const to = [...new Set(String(form.get('to') || '').split(/[,，;；]/).map(address))];
  if (to.length > 10) throw new MailError('每次最多发送给 10 个收件人。');
  const subject = String(form.get('subject') || '').trim();
  const text = String(form.get('text') || '');
  if (!subject || /[\x00-\x1f\x7f]/.test(subject) || subject.length > 300) throw new MailError('请输入不超过 300 字的单行主题。');
  if (!text.trim() || text.length > 200000) throw new MailError('请输入正文，最多 20 万字。');
  const row = await env.DB.prepare('SELECT k.sealed_key, r.retired_hashes FROM mailboxes m LEFT JOIN sender_keys k ON k.domain=?1 '+
    'LEFT JOIN resend_releases r ON r.domain=?1 '+
    'WHERE m.address=? AND NOT EXISTS(SELECT 1 FROM removed_mailboxes WHERE address=m.address)').bind(from.split('@')[1],from).first();
  if (!row) throw new MailError('该发件地址未添加或已暂停。',403);
  const credential = await senderKey(env,from,row.sealed_key,row.retired_hashes);
  const channel = provider(env,from,credential);
  if (channel === 'off') throw new MailError('此域名尚未配置发信。');
  if (channel === 'verified_only') {
    const allowed = JSON.parse(env.VERIFIED || '[]');
    if (!to.every(t => allowed.includes(t))) throw new MailError('此域名尚未启用 Resend，目前只可发往已配置的 Cloudflare 验证地址。');
  }
  const mail = {from, to, subject, text};
  const source = await sourceFor(form,env,from);
  const messageId = source?.messageId;
  if (messageId) mail.headers = {'In-Reply-To':messageId,'References':messageId};
  const attachments = await attachmentsFor(form,source?.files);
  if (attachments.length) mail.attachments = attachments;
  return {mail,id,channel,credential};
}

async function deliver(env, mail, id, channel, credential) {
  if (channel === 'verified_only') {
    let result;
    try {
      result = await env.EMAIL.send({
        ...mail, attachments: mail.attachments?.map(f=>({...f,type:'application/octet-stream',disposition:'attachment'}))
      });
    } catch (error) {
      // Only explicit pre-delivery refusals are safe to retry as a whole.
      if (['E_RECIPIENT_SUPPRESSED','E_CONTENT_TOO_LARGE','E_HEADER_NOT_ALLOWED','E_ACCOUNT_SUSPENDED',
        'E_DAILY_LIMIT_EXCEEDED','E_RATE_LIMIT_EXCEEDED'].includes(error?.code))
        throw new MailError('Cloudflare 已拒绝发送，请核对地址、邮件内容和发信额度。',422);
      throw error;
    }
    if (result?.permanentBounces?.length) {
      if (mail.to.every(recipient=>result.permanentBounces.includes(recipient)))
        throw new MailError('收件服务器拒收，请核对地址。',422);
      throw new Error('Partial delivery');
    }
    if (!result?.messageId) throw new Error('Missing delivery confirmation');
    return result.messageId;
  }
  const res = await fetch('https://api.resend.com/emails',{
    method:'POST', redirect:'manual', signal:AbortSignal.timeout(20000),
    headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json','Idempotency-Key':'mail/'+id},
    body:JSON.stringify(mail)
  });
  if (res.status >= 500 || res.status === 409) throw new Error('delivery uncertain');
  if (!res.ok) {
    const reason = {401:'发信密钥无效。',403:'请检查发件域名验证和密钥权限。',429:'已达到发信额度或频率限制，请稍后再试。'};
    throw new MailError(reason[res.status] || 'Resend 拒绝发送，请检查地址和附件。',422);
  }
  const data = await res.json();
  if (!data.id) throw new Error('provider did not confirm');
  return data.id;
}

export async function send(req, env) {
  const {mail,id,channel,credential} = await compose(req,env);
  const raw = JSON.stringify(mail);
  const digest = base64(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw))));
  const claim = await env.DB.prepare("INSERT OR IGNORE INTO messages (id,folder,mailbox,sender,recipient,subject,snippet,created_at,unread,attachments,status,payload_hash) VALUES (?,'sent',?,?,?,?,?,?,0,?,'pending',?)")
    .bind(id,mail.from,mail.from,mail.to.join(', '),mail.subject,mail.text.slice(0,180),Date.now(),mail.attachments?.length || 0,digest).run();
  if (!claim.meta.changes) {
    const prev = await env.DB.prepare('SELECT status,payload_hash FROM messages WHERE id=?').bind(id).first();
    if (prev.payload_hash !== digest) throw new MailError('内容已修改，请重新创建邮件。',409);
    if (prev.status === 'sent') return json({id,status:'sent'});
    if (prev.status !== 'failed' || !(await env.DB.prepare("UPDATE messages SET status='pending',created_at=? WHERE id=? AND status='failed' AND trashed=0").bind(Date.now(),id).run()).meta.changes)
      throw new MailError('正在发送或结果未知，请先检查已发送，避免重复投递。',409);
  }
  let committed = false, remoteId;
  try {
    await env.STORAGE.put('sent/'+id, raw);
    committed = true;
    remoteId = await deliver(env,mail,id,channel,credential);
    await env.DB.prepare("UPDATE messages SET status='sent',provider_id=? WHERE id=? AND status='pending'").bind(remoteId,id).run();
    return json({id,status:'sent'});
  } catch (e) {
    const status = !committed || e instanceof MailError ? 'failed' : 'unknown';
    try {
      // A lost D1 acknowledgement must not downgrade an already committed send.
      await env.DB.prepare("UPDATE messages SET status=?,provider_id=? WHERE id=? AND status='pending'")
        .bind(remoteId ? 'sent' : status,remoteId || null,id).run();
      if (remoteId) return json({id,status:'sent'});
    } catch {
      console.error('Send result could not be recorded');
    }
    if (e instanceof MailError) throw e;
    throw new MailError(committed ? '发信状态暂时无法确认，请先核对发件记录，避免重复发送。' : '保存失败，邮件未发送，请稍后重试。',502);
  }
}
