import { address, MailError } from './common.js'

const key = 'settings/forwarding-v1.json'
const initialized = 'guards/forwarding-v1'
const unavailable = () => new MailError('转发设置暂时不可用，请稍后重新检查。', 503)
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function validateRule(mailbox, rule) {
  if (typeof mailbox !== 'string' || address(mailbox) !== mailbox ||
      !isObject(rule) || Object.keys(rule).length !== 2 ||
      typeof rule.enabled !== 'boolean' || typeof rule.destination !== 'string') {
    throw new MailError('请检查转发设置。')
  }
  if (!rule.enabled && rule.destination === '') return
  if (address(rule.destination) !== rule.destination || rule.destination === mailbox) {
    throw new MailError('请填写有效且不同于当前邮箱的转发地址。')
  }
}

function legacyDefaults(secret) {
  const defaults = {}
  let routes
  try { routes = JSON.parse(secret || '{}') } catch { return defaults }
  if (!isObject(routes)) return defaults
  for (const [mailbox, target] of Object.entries(routes)) {
    if (typeof target !== 'string') continue
    try {
      const rule = { enabled: true, destination: target.toLowerCase() }
      validateRule(mailbox, rule)
      defaults[mailbox] = rule
    } catch {
      // One bad legacy entry must not interfere with other mailboxes.
    }
  }
  return defaults
}

export async function readForwards(env) {
  const defaults = legacyDefaults(env.FORWARDS)
  try {
    const object = await env.STORAGE.get(key)
    if (object === null) {
      // A missing override after initialization must never revive a legacy target.
      if (await env.STORAGE.get(initialized)) throw unavailable()
      return { revision: 'initial', overrides: {}, defaults, versions: {} }
    }
    const data = await object.json()
    if (!object.etag || typeof object.etag !== 'string' || object.etag === '*' || object.etag === 'initial' ||
        !isObject(data) || Object.keys(data).length !== 2 || typeof data.change !== 'string' || !data.change ||
        !isObject(data.rules) || !Object.keys(data.rules).length) throw unavailable()
    for (const [mailbox, rule] of Object.entries(data.rules)) validateRule(mailbox, rule)
    // Earlier workers require exactly { change: string, rules } and accept an
    // opaque change ID. Keep that shape, including for rules not yet edited.
    const versions = data.change.startsWith('v2:') ? JSON.parse(data.change.slice(3)) : {}
    if (!isObject(versions)) throw unavailable()
    for (const [source, version] of Object.entries(versions)) {
      if (!Object.hasOwn(data.rules, source) || typeof version !== 'string' ||
          !/^[a-f0-9-]{36}$/.test(version)) throw unavailable()
    }
    return { revision: object.etag, overrides: data.rules, defaults, versions }
  } catch {
    // An unreadable override may have disabled a legacy destination. Never
    // resurrect that destination by treating an error as a missing object.
    throw unavailable()
  }
}

export function forwardRule(state, mailbox) {
  for (const rules of [state.overrides, state.defaults]) {
    if (Object.hasOwn(rules, mailbox)) return { ...rules[mailbox] }
  }
  return { enabled: false, destination: '' }
}

export async function saveForward(env, state, mailbox, rule) {
  validateRule(mailbox, rule)
  const onlyIf = state.revision === 'initial'
    ? { etagDoesNotMatch: '*' }
    : { etagMatches: state.revision }
  // Keep explicit off switches. Include a unique change ID so reverting to
  // earlier settings doesn't make a stale editor's ETag current again.
  const versions = { ...state.versions, [mailbox]: crypto.randomUUID() }
  const data = { change: 'v2:' + JSON.stringify(versions), rules: { ...state.overrides, [mailbox]: rule } }
  let result
  try {
    result = await env.STORAGE.put(key, JSON.stringify(data), { onlyIf })
    // Keep the marker separate from settings backups. A failed initial save
    // cannot block first use. A later save also repairs a missing marker.
    if (result?.etag && !await env.STORAGE.get(initialized)) {
      await env.STORAGE.put(initialized, '1', { onlyIf: { etagDoesNotMatch: '*' } })
    }
  } catch {
    throw unavailable()
  }
  if (result === null) throw new MailError('转发设置已被更新，请重新打开转发设置后再试。', 409)
  if (!result?.etag) throw unavailable()
  return result.etag
}
