import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { MailError } from '../src/common.js'
import { readForwards, forwardRule, saveForward } from '../src/forward-store.js'
import { receive } from '../src/incoming.js'

const primary = 'hello@example.org'
const second = 'another@example.org'
const legacy = { enabled: true, destination: 'old@example.net' }
const replacement = { enabled: true, destination: 'new@example.net' }
const off = { enabled: false, destination: '' }
const secret = JSON.stringify({ [primary]: legacy.destination })
const missing = { get: async () => null }
const problem = status => error => error instanceof MailError && error.status === status

test('legacy settings are optional, validated per exact address and never written on read', async () => {
  for (const FORWARDS of [undefined, '{', 'null', '[]', '{"hello@example.org":true}']) {
    const state = await readForwards({ STORAGE: missing, FORWARDS })
    assert.deepEqual(forwardRule(state, primary), off)
  }
  const state = await readForwards({ STORAGE: missing, FORWARDS: JSON.stringify({
    [primary]: legacy.destination, [second]: second.toUpperCase(), 'x@example.org': ['untrusted@example.net']
  }) })
  assert.equal(state.revision, 'initial')
  assert.deepEqual(forwardRule(state, primary), legacy)
  for (const unknown of [second, 'x@example.org', '__proto__', 'other@example.org'])
    assert.deepEqual(forwardRule(state, unknown), off)
})

test('invalid destinations and malformed switches cannot reach R2', async () => {
  let writes = 0
  const env = { STORAGE: { ...missing, put: async () => { writes++ } } }
  const state = await readForwards(env)
  for (const rule of [null, [], {}, { ...legacy, extra: true }, { ...legacy, enabled: 1 },
    { enabled: true, destination: '' }, ...[primary, primary.toUpperCase(), 'a@b', ['x@example.net'],
      'a@b.org,foo@b.org', 'a@b.org\n'].map(destination => ({ enabled: true, destination }))]) {
    await assert.rejects(saveForward(env, state, primary, rule), problem(400))
  }
  await assert.rejects(saveForward(env, state, '__proto__', legacy), problem(400))
  assert.equal(writes, 0)
})

test('saving one mailbox does not copy unrelated legacy secrets or erase a disabled target', async () => {
  let stored = null
  const env = { FORWARDS: secret, STORAGE: {
    get: async () => stored,
    put: async (_, body) => {
      stored = { etag: 'sample', json: async () => JSON.parse(body) }
      return stored
    }
  } }
  const disabled = { ...replacement, enabled: false }
  await saveForward(env, await readForwards(env), second, disabled)
  assert.deepEqual((await stored.json()).rules, { [second]: disabled })
  const state = await readForwards(env)
  assert.deepEqual(forwardRule(state, primary), legacy)
  assert.deepEqual(forwardRule(state, second), disabled)
})

test('invalid or unavailable overrides never fall back to a legacy forwarding address', async () => {
  const bad = { change: 'one', rules: { [primary]: { ...legacy, enabled: 0 } } }
  for (const data of [null, {}, [], { change: 'one', rules: {} }, bad,
    { change: 'one', rules: { [primary.toUpperCase()]: off } }]) {
    const STORAGE = { get: async () => ({ etag: 'one', json: async () => data }) }
    await assert.rejects(readForwards({ STORAGE, FORWARDS: secret }), problem(503))
  }
  const fail = async () => { throw Error('private details') }
  const env = { FORWARDS: secret, STORAGE: { get: fail, put: fail } }
  await assert.rejects(readForwards(env), problem(503))
  const state = await readForwards({ STORAGE: missing })
  await assert.rejects(saveForward(env, state, primary, off), problem(503))
})

test('legacy overrides remain readable and rule versions change only for the edited mailbox', async () => {
  let data = { change: 'legacy-id', rules: { [primary]: legacy } }
  const env = { STORAGE: {
    get: async () => ({ etag: 'sample', json: async () => data }),
    put: async (_, body) => {
      data = JSON.parse(body)
      return { etag: crypto.randomUUID() }
    },
  } }
  const initial = await readForwards(env)
  assert.deepEqual(initial.versions, {})
  await saveForward(env, initial, primary, replacement)
  const edited = await readForwards(env)
  assert.ok(edited.versions[primary])
  await saveForward(env, edited, second, off)
  const unrelated = await readForwards(env)
  assert.equal(unrelated.versions[primary], edited.versions[primary])
  await saveForward(env, unrelated, primary, legacy)
  assert.notEqual((await readForwards(env)).versions[primary], edited.versions[primary])
  // v1 readers accept only these two fields and the exact, unextended rule.
  assert.deepEqual(Object.keys(data).sort(), ['change', 'rules'])
  assert.equal(typeof data.change, 'string')
  assert.deepEqual(data.rules, { [primary]: legacy, [second]: off })
  data.change = 'v2:{"bad":"x"}'
  await assert.rejects(readForwards(env), problem(503))
})

test('R2 serializes simultaneous creates and edits, including disabling the fallback', async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0, compatibilityDate: '2026-12-16',
    modules: [{ type: 'ESModule', path: 'empty.js', contents: 'export default {}' }],
    r2Buckets: ['STORAGE']
  }))
  t.after(() => mf.dispose())
  const env = { STORAGE: await mf.getR2Bucket('STORAGE'), FORWARDS: secret }
  const first = await readForwards(env)
  for (let i = 0; i < 2; i++) {
    const state = await readForwards(env)
    const outcomes = await Promise.allSettled([
      saveForward(env, state, second, replacement), saveForward(env, state, primary, off)
    ])
    assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1)
    const lost = outcomes.findIndex(r => r.status === 'rejected')
    assert.ok(problem(409)(outcomes[lost].reason))
    const latest = await readForwards(env)
    assert.notEqual(latest.revision, state.revision)
    assert.equal(latest.revision, outcomes[1 - lost].value)
    await saveForward(env, latest, lost === 0 ? second : primary, lost === 0 ? replacement : off)
  }
  const saved = await readForwards(env)
  assert.deepEqual(forwardRule(saved, primary), off)
  assert.deepEqual(forwardRule(saved, second), replacement)
  await assert.rejects(saveForward(env, first, primary, legacy), problem(409))
  await saveForward(env, saved, primary, replacement)
  const changed = await readForwards(env)
  assert.deepEqual(forwardRule(changed, primary), replacement)
  await saveForward(env, changed, primary, off)
  await assert.rejects(saveForward(env, saved, primary, legacy), problem(409))
  assert.deepEqual(forwardRule(await readForwards(env), primary), off)
  await env.STORAGE.put('settings/forwarding-v1.json', '{')
  await assert.rejects(readForwards(env), problem(503))
  await env.STORAGE.delete('settings/forwarding-v1.json')
  await assert.rejects(readForwards(env), problem(503))
})

test('D1 and R2 recover an index without replacing the first original or repeating forwarding', async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0, compatibilityDate: '2026-12-16',
    modules: [{ type: 'ESModule', path: 'empty.js', contents: 'export default {}' }],
    d1Databases: ['DB'], r2Buckets: ['STORAGE'],
  }))
  t.after(() => mf.dispose())
  const DB = await mf.getD1Database('DB')
  const STORAGE = await mf.getR2Bucket('STORAGE')
  const env = { DB, STORAGE }
  const sql = await readFile(new URL('../schema.sql', import.meta.url), 'utf8')
  for (const statement of sql.split(';')) {
    if (statement.trim()) await DB.prepare(statement).run()
  }
  await DB.prepare('INSERT INTO mailboxes VALUES (?, 1)').bind(primary).run()
  await saveForward(env, await readForwards(env), primary, replacement)
  const calls = []
  const deliver = value => receive({
    from: 'from@example.com', to: primary,
    headers: new Headers({ 'message-id': '<abc@example.com>' }),
    raw: new Response('Received: ' + value + '\r\n\r\nHello').body,
    async forward(target) { calls.push(target) },
  }, env)
  await Promise.all([deliver('one'), deliver('two')])
  const index = () => DB.prepare('SELECT id,forward_status,payload_hash FROM messages').first()
  const original = await index()
  assert.equal(original.forward_status, 'sent')
  assert.ok(original.payload_hash)
  const snapshot = await STORAGE.head('inbox/' + original.id)
  assert.equal(snapshot.customMetadata.ruleHash, original.payload_hash)
  await DB.prepare('DELETE FROM messages WHERE id=?').bind(original.id).run()
  await deliver('three')
  assert.deepEqual(await index(), original)
  assert.equal((await STORAGE.head('inbox/' + original.id)).etag, snapshot.etag)
  assert.deepEqual(calls, [replacement.destination])
})
