import { address, bodyWithin, json, MailError } from './common.js'
import { settings } from './secrets.js'
import { verifiedDestinations } from './cloudflare.js'
import { withLock } from './domains.js'
import { forwardRule, readForwards, saveForward } from './forward-store.js'

async function targetsFor(env, local) {
  const token = env.MAIL_CF_ADDRESSES || env.MAIL_CF_ADMIN
  let values
  try {
    // Never substitute a cached list when live verification is unavailable.
    values = token ? await verifiedDestinations(token, settings(env).accountId) : JSON.parse(env.VERIFIED || '[]')
    if (!Array.isArray(values)) throw new Error()
  } catch (error) {
    if (error.status === 403) throw new MailError('缺少 Cloudflare 目标地址读取权限。请检查账户级 Email Routing Addresses Read 授权。', 403)
    throw new MailError('暂时无法核对 Cloudflare 转发目标，请稍后刷新。', 502)
  }
  const targets = new Set()
  for (const value of values) {
    if (typeof value !== 'string') continue
    try {
      const target = address(value)
      if (!local.has(target)) targets.add(target)
    } catch { /* Ignore unsupported addresses rather than offering an unusable destination. */ }
  }
  return [...targets].sort()
}

async function loadRule(env, mailbox, change) {
  const { results } = await env.DB.prepare('SELECT m.address,r.removed_at FROM mailboxes m ' +
    'LEFT JOIN removed_mailboxes r ON r.address=m.address').all()
  const boxes = new Map(results.map(row => [row.address, row.removed_at]))
  if (!boxes.has(mailbox)) throw new MailError('找不到该邮箱。', 404)
  const paused = boxes.get(mailbox) != null
  const state = await readForwards(env)
  const rule = forwardRule(state, mailbox)
  const version = etag => [mailbox, boxes.get(mailbox), etag].join(':')
  const revision = version(state.revision)
  if (!change) {
    const last = await env.DB.prepare("SELECT forward_status AS status,created_at AS at FROM messages " +
      "WHERE mailbox=? AND folder='inbox' AND forward_status IN ('sent','failed','unknown') ORDER BY created_at DESC LIMIT 1")
      .bind(mailbox).first()
    const detail = { address: mailbox, paused, ...rule, revision, last, targets: [],
      live: !!(env.MAIL_CF_ADDRESSES || env.MAIL_CF_ADMIN) }
    try {
      detail.targets = await targetsFor(env, boxes)
    } catch (error) {
      if (!(error instanceof MailError)) throw error
      detail.warning = error.message
    }
    return json(detail)
  }
  if (change.revision !== revision) throw new MailError('转发设置或邮箱状态已变化，请刷新后重新确认。', 409)
  // Disabling must still work if the destination has been removed from Cloudflare.
  const next = { enabled: change.enabled, destination: rule.destination }
  if (next.enabled) {
    next.destination = address(change.destination)
    if (boxes.has(next.destination)) throw new MailError('不能转发到本站登记的邮箱，以免邮件循环。')
    if (!(await targetsFor(env, boxes)).includes(next.destination))
      throw new MailError('该目标没有通过 Cloudflare 验证，请完成验证后刷新列表。', 409)
  }
  const etag = await saveForward(env, state, mailbox, next)
  return json({ address: mailbox, paused, ...next, revision: version(etag) })
}

export async function forwarding(request, env) {
  const body = await bodyWithin(request, 2048)
  const input = await body.json().catch(() => null)
  if (!input || typeof input.address !== 'string') throw new MailError('请指定邮箱地址。')
  const mailbox = address(input.address)
  if (Object.keys(input).length === 1) return loadRule(env, mailbox)
  if (typeof input.enabled !== 'boolean' || typeof input.revision !== 'string' ||
      (input.enabled ? typeof input.destination !== 'string' : Object.hasOwn(input, 'destination')) ||
      Object.keys(input).some(key => !['address','revision','enabled','destination'].includes(key)))
    throw new MailError('转发参数不完整，请刷新后重试。')
  const source = mailbox.split('@')[1]
  const target = input.enabled ? address(input.destination).split('@')[1] : source
  const save = () => loadRule(env, mailbox, input)
  if (source === target) return withLock(env.DB, source, save)
  const [first, second] = [source, target].sort()
  return withLock(env.DB, first, () => withLock(env.DB, second, save))
}
