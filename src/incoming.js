import PostalMime, { decodeWords } from 'postal-mime'
import { forwardRule, readForwards } from './forward-store.js'

// Keep MIME parsing off the critical delivery path on Workers Free.
const previewLimit = 256 * 1024
const parseLimit = 10 * 1024 * 1024
const mimeLimits = { maxNestingDepth: 32, maxHeadersSize: 256 * 1024, maxPartCount: 512 }

function line(value, length) {
  return (value || '').replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, length)
}

function header(message, key) {
  const value = (message.headers.get(key) || '').slice(0, 4096)
  try {
    return line(decodeWords(value), 512)
  } catch {
    return line(value, 512)
  }
}

async function forward(message, rule) {
  if (!rule) return 'failed'
  if (!rule.enabled) return null
  try {
    if (message.canBeForwarded === false) return 'failed'
    const result = await message.forward(rule.destination)
    return result?.permanentBounces?.length ? 'failed' : 'sent'
  } catch {
    return 'failed'
  }
}

async function digest(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')
}

async function deliveryId(message, mailbox, raw) {
  // Received and other transport headers change on redelivery. A Message-ID
  // alone can be reused by the sender, so also compare the actual MIME body.
  const mid = message.headers.get('message-id')?.trim()
  if (!mid || raw.byteLength > parseLimit) return crypto.randomUUID()
  const bytes = new Uint8Array(raw)
  const fields = ['from', 'subject', 'date', 'reply-to', 'content-type']
  const identity = [mailbox, message.from, mid, ...fields.map(key => message.headers.get(key))]
  for (let i = 1; i < Math.min(bytes.length, mimeLimits.maxHeadersSize); ++i) {
    if (bytes[i] === 10 && (bytes[i - 1] === 10 || (bytes[i - 1] === 13 && bytes[i - 2] === 10))) {
      identity.push(await digest(bytes.subarray(i + 1)))
      return digest(new TextEncoder().encode(JSON.stringify(identity)))
    }
  }
  return crypto.randomUUID()
}

async function archive(raw, env, mailbox, id, createdAt) {
  // Keep the original and enough metadata to rebuild an index if D1 goes down.
  await env.STORAGE.put('inbox/' + id, raw, {
    httpMetadata: { contentType: 'message/rfc822' },
    customMetadata: { mailbox, createdAt: String(createdAt) },
  })
}

async function enrich(env, id, raw) {
  try {
    const mail = await PostalMime.parse(raw, mimeLimits)
    const sender = mail.from?.address
    const display = sender && mail.from.name ? `${mail.from.name} <${sender}>` : sender
    const preview = mail.text || (mail.html || '').slice(0, 8192).replace(/<[^<>]*>/g, ' ')
    await env.DB.prepare(`UPDATE messages SET sender=coalesce(?,sender),
        subject=coalesce(?,subject), snippet=?, attachments=? WHERE id=?`)
      .bind(line(display, 512) || null, line(mail.subject, 512) || null,
        line(preview, 180), mail.attachments.length, id).run()
  } catch {
    console.warn('Inbox preview unavailable')
  }
}

export async function receive(message, env, ctx) {
  // Only the envelope address controls mailbox selection and forwarding.
  const mailbox = message.to.toLowerCase()
  const createdAt = Date.now()
  let rule
  try {
    rule = forwardRule(await readForwards(env), mailbox)
  } catch {
    // Do not use a legacy target that may have been disabled or replaced.
    console.error('Forwarding settings unavailable')
  }
  let raw, id, existing, forwardOnly = false
  try {
    const mailboxKnown = await env.DB.prepare(
      'SELECT EXISTS(SELECT 1 FROM removed_mailboxes r WHERE r.address=mailboxes.address) AS removed, ' +
      'EXISTS(SELECT 1 FROM mailboxes WHERE address=?) AS local_target FROM mailboxes WHERE address=?')
      .bind(rule?.enabled ? rule.destination : null, mailbox).first()
    if (!mailboxKnown) {
      message.setReject('Unknown recipient')
      return
    }
    // The destination may have been registered here since the rule was saved.
    if (mailboxKnown.local_target) rule = null
    if (mailboxKnown.removed) {
      // A pre-existing forwarding rule is independent of the local mailbox.
      forwardOnly = true
      if (rule?.enabled === false) message.setReject('Unknown recipient')
      else if (await forward(message, rule) !== 'sent') throw new Error('Forwarding unavailable')
      return
    }
    raw = await new Response(message.raw).arrayBuffer()
    id = await deliveryId(message, mailbox, raw)
    if (id.length === 64) {
      existing = await env.DB.prepare('SELECT forward_status FROM messages WHERE id=?')
        .bind(id).first()
    }
  } catch {
    if (forwardOnly) throw new Error('Forwarding unavailable')
    // A configured destination is still usable during a D1 outage.
    console.error('Mailbox lookup failed')
    if (await forward(message, rule) === 'sent') return
    throw new Error('Mailbox lookup unavailable')
  }
  if (existing) {
    if (existing.forward_status === 'failed' && await forward(message, rule) === 'sent') {
      await env.DB.prepare("UPDATE messages SET forward_status='sent' WHERE id=?").bind(id).run()
    }
    return
  }

  const [stored, status] = await Promise.all([
    archive(raw, env, mailbox, id, createdAt).then(() => true, () => false),
    forward(message, rule),
  ])
  if (status === 'failed') console.error('Mail forwarding failed')
  try {
    if (!stored) throw new Error('Archive unavailable')
    const notice = raw.byteLength > parseLimit ? '大邮件，请下载原始邮件查看' : ''
    await env.DB.prepare(`INSERT INTO messages
      (id,folder,mailbox,sender,recipient,subject,snippet,created_at,unread,attachments,status,forward_status)
      VALUES (?,'inbox',?,?,?,?,?,?,1,?,'received',?) ON CONFLICT(id) DO NOTHING`)
      .bind(id, mailbox, header(message, 'from') || line(message.from, 512), mailbox,
        header(message, 'subject') || '(无主题)', notice, createdAt, notice ? 1 : 0, status).run()
    if (raw.byteLength <= previewLimit) {
      const task = enrich(env, id, raw)
      if (ctx?.waitUntil) ctx.waitUntil(task)
      else await task
    }
  } catch {
    console.error('Local mail storage failed')
    if (status !== 'sent') throw new Error('Mail delivery unavailable')
  }
}

export async function readIncoming(env, id) {
  const object = await env.STORAGE.get('inbox/' + id)
  if (!object) throw new Error('Original mail unavailable')
  const raw = await object.arrayBuffer()
  if (raw.byteLength <= parseLimit) {
    try {
      return await PostalMime.parse(raw, mimeLimits)
    } catch {
      // Preserve access even for malformed MIME or deeply nested messages.
    }
  }
  return {
    rawFallback: true,
    text: '邮件过大或格式无法解析，请下载原始邮件后用邮件客户端查看。',
    headers: [],
    attachments: [{ filename: 'original.eml', mimeType: 'message/rfc822', content: raw }],
  }
}
