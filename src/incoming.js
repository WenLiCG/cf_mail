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
    // An exception does not establish whether the destination accepted it.
    return 'unknown'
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

const createOnly = { etagDoesNotMatch: '*' }

async function archive(raw, env, mailbox, id, createdAt, ruleHash) {
  // Keep the first EML and its original routing decision across D1 outages.
  const key = 'inbox/' + id
  const metadata = { mailbox, createdAt: String(createdAt), ruleHash: ruleHash || '' }
  try {
    const saved = await env.STORAGE.put(key, raw, {
      onlyIf: createOnly,
      httpMetadata: { contentType: 'message/rfc822' },
      customMetadata: metadata,
    })
    if (saved) return metadata
  } catch {
    // A write may have succeeded even though the response was lost.
    console.error('Original write unconfirmed')
  }
  const original = await env.STORAGE.head(key)
  return original ? original.customMetadata || {} : null
}

// Use the same atomic claim when the inbox index is missing, D1 is down, or
// the mailbox is paused. No mail content or addresses are stored in receipts.
// Each key is written once: R2 rate-limits successive writes to the same key.
async function forwardOnce(message, env, id, rule, ruleHash) {
  if (!rule?.enabled || id.length !== 64) return { status: await forward(message, rule) }
  // Bound the work per redelivery even after repeated explicit rejections.
  for (let attempt = 0; attempt < 3; attempt++) {
    const key = 'forward-attempts/' + id + '/' + attempt
    const previous = await env.STORAGE.get(key + '/result')
    if (previous) {
      const result = await previous.json()
      if (result.status === 'failed' && result.ruleHash === ruleHash) continue
      return { status: result.status === 'sent' ? 'sent' : 'failed' }
    }
    // A claim without a result may already have reached the recipient.
    const claim = await env.STORAGE.put(key, ruleHash, { onlyIf: createOnly })
    if (!claim) return { status: 'unknown' }
    const status = await forward(message, rule)
    if (status !== 'unknown') {
      try {
        await env.STORAGE.put(key + '/result', JSON.stringify({ status, ruleHash }), { onlyIf: createOnly })
      } catch {
        // Leave the claim in place. Never infer failure from a lost receipt.
        console.error('Forwarding receipt unavailable')
      }
    }
    return { status, owner: true }
  }
  return { status: 'failed' }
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
  let rule, version
  try {
    const state = await readForwards(env)
    rule = forwardRule(state, mailbox)
    version = state.versions[mailbox]
  } catch {
    // Do not use a legacy target that may have been disabled or replaced.
    console.error('Forwarding settings unavailable')
  }
  let box
  try {
    box = await env.DB.prepare(
      'SELECT EXISTS(SELECT 1 FROM removed_mailboxes r WHERE r.address=mailboxes.address) AS removed, ' +
      'EXISTS(SELECT 1 FROM mailboxes WHERE address=?) AS local_target FROM mailboxes WHERE address=?')
      .bind(rule?.enabled ? rule.destination : null, mailbox).first()
    if (!box) {
      message.setReject('Unknown recipient')
      return
    }
  } catch {
    // Only a rule verified under the current local-registration checks can
    // stand alone. Unknown mailbox status must never authorize an archive.
    if (!version || !rule?.enabled) throw new Error('Mailbox lookup unavailable')
    console.error('Mailbox lookup failed')
  }
  if (box?.local_target) rule = null
  const forwardOnly = !box || box.removed
  if (forwardOnly && !rule?.enabled) {
    if (!rule) throw new Error('Forwarding unavailable')
    message.setReject('Unknown recipient')
    return
  }

  const raw = await new Response(message.raw).arrayBuffer()
  const id = await deliveryId(message, mailbox, raw)
  const ruleHash = rule?.enabled
    ? await digest(new TextEncoder().encode(JSON.stringify([mailbox, rule.destination, version || 'legacy'])))
    : null
  let existing
  if (id.length === 64 && box) {
    try {
      existing = await env.DB.prepare('SELECT forward_status,payload_hash FROM messages WHERE id=?')
        .bind(id).first()
    } catch {
      // A failed index read does not invalidate the earlier mailbox check.
      console.error('Inbox index lookup failed')
    }
  }
  if (existing && (existing.forward_status !== 'failed' || !ruleHash || existing.payload_hash !== ruleHash)) return

  let original
  if (!existing) {
    if (forwardOnly) {
      // The same delivery may have been archived before a pause or D1 outage.
      if (id.length === 64) original = (await env.STORAGE.head('inbox/' + id))?.customMetadata
    } else {
      original = await archive(raw, env, mailbox, id, createdAt, ruleHash)
    }
  }

  let result
  try {
    // Never forward an unversioned historical EML, or retry an old decision
    // after switching the destination, even when the D1 index was lost.
    if (original && (original.ruleHash || null) !== ruleHash) {
      result = { status: original.ruleHash ? 'unknown' : null }
    } else {
      result = await forwardOnce(message, env, id, rule, ruleHash)
    }
  } catch {
    console.error('Forwarding claim unavailable')
    // No external action was taken by this worker. An ambiguous claim will
    // still prevent any new call on redelivery.
    result = { status: 'failed' }
  }
  const { status, owner } = result
  if (forwardOnly) {
    if (status !== 'sent') throw new Error('Forwarding unavailable')
    return
  }
  if (status === 'failed' || status === 'unknown') console.error('Mail forwarding unsuccessful')
  try {
    if (existing) {
      if (owner || status === 'sent') {
        await env.DB.prepare("UPDATE messages SET forward_status=? WHERE id=? AND forward_status='failed' AND payload_hash=?")
          .bind(status, id, ruleHash).run()
      }
      return
    }
    if (!original) throw new Error('Archive unavailable')
    const notice = raw.byteLength > parseLimit ? '大邮件，请下载原始邮件查看' : ''
    // A concurrent non-owner may have indexed the EML before the claim owner.
    // Update only that provisional outcome. Preserve read, trash and date.
    await env.DB.prepare(`INSERT INTO messages
      (id,folder,mailbox,sender,recipient,subject,snippet,created_at,unread,attachments,status,forward_status,payload_hash)
      VALUES (?,'inbox',?,?,?,?,?,?,1,?,'received',?,?)
      ON CONFLICT(id) DO UPDATE SET forward_status=excluded.forward_status
      WHERE ? AND messages.forward_status='unknown' AND messages.payload_hash=excluded.payload_hash`)
      .bind(id, mailbox, header(message, 'from') || line(message.from, 512), mailbox,
        header(message, 'subject') || '(无主题)', notice, Number(original.createdAt) || createdAt,
        notice ? 1 : 0, status, original.ruleHash || null, Number(!!owner || status === 'sent')).run()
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
