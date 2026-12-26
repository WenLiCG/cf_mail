import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { receive, readIncoming } from '../src/incoming.js'
import { readForwards, saveForward } from '../src/forward-store.js'

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const mailbox = 'me@example.org'
const destination = 'archive@example.net'
const rawMail = [
  'From: =?UTF-8?B?5rWL6K+V?= <alice@example.net>',
  'To: victim@example.org',
  'Subject: =?UTF-8?B?5L2g5aW9?=',
  'Message-ID: <123@example.net>',
  'Reply-To: alice-reply@example.net',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="part"',
  '', '--part', 'Content-Type: text/plain; charset=utf-8', '', '你好，世界',
  '--part', 'Content-Type: text/plain; name="hello.txt"',
  'Content-Disposition: attachment; filename="hello.txt"',
  'Content-Transfer-Encoding: base64', '', 'SGVsbG8h', '--part--', '',
].join('\r\n')

function fixture(t, raw = rawMail) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(schema)
  db.prepare('INSERT INTO mailboxes VALUES (?,?)').run(mailbox, 1)
  const store = new Map()
  const forwarded = []
  const rejected = []
  const tasks = []
  const env = {
    FORWARDS: JSON.stringify({ [mailbox]: destination, 'victim@example.org': 'other@example.net' }),
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql)
        return { bind: (...args) => ({ first: () => stmt.get(...args), run: () => stmt.run(...args) }) }
      },
    },
    STORAGE: {
      async put(key, body, metadata) {
        const object = { arrayBuffer: () => body.slice(0), metadata,
          etag: crypto.randomUUID(), json: async () => JSON.parse(body) }
        store.set(key, object)
        return object
      },
      async get(key) { return store.get(key) || null },
    },
  }
  const message = {
    to: mailbox.toUpperCase(),
    from: 'smtp@example.net',
    raw: new Response(raw).body,
    headers: new Headers({ subject: '=?UTF-8?B?5L2g5aW9?=', 'message-id': '<123@example.net>' }),
    async forward(target) { forwarded.push(target) },
    setReject(reason) { rejected.push(reason) },
  }
  const rows = () => db.prepare('SELECT * FROM messages').all()
  async function deliver() {
    await receive(message, env, { waitUntil: task => tasks.push(task) })
    await Promise.all(tasks)
  }
  async function setForward(target, enabled = true) {
    await saveForward(env, await readForwards(env), mailbox, { enabled, destination: target })
  }
  return { db, env, message, rows, forwarded, rejected, store, deliver, setForward }
}

test('SMTP envelope controls routing, MIME preview and attachment are available', async t => {
  const { env, rows, forwarded, rejected, store, deliver } = fixture(t)
  await deliver()
  assert.deepEqual(forwarded, [destination])
  assert.deepEqual(rejected, [])
  assert.equal(rows().length, 1)
  const [mail] = rows()
  assert.equal(mail.mailbox, mailbox)
  assert.equal(mail.recipient, mailbox)
  assert.equal(mail.sender, '测试 <alice@example.net>')
  assert.equal(mail.subject, '你好')
  assert.equal(mail.snippet, '你好，世界')
  assert.equal(mail.attachments, 1)
  assert.equal(mail.unread, 1)
  assert.equal(mail.status, 'received')
  assert.equal(mail.forward_status, 'sent')
  const original = store.get('inbox/' + mail.id)
  assert.equal(original.metadata.customMetadata.mailbox, mailbox)
  assert.equal(new TextDecoder().decode(original.arrayBuffer()), rawMail)
  const parsed = await readIncoming(env, mail.id)
  assert.equal(parsed.replyTo[0].address, 'alice-reply@example.net')
  assert.equal(parsed.messageId, '<123@example.net>')
  assert.equal(parsed.attachments[0].filename, 'hello.txt')
  assert.equal(new TextDecoder().decode(parsed.attachments[0].content), 'Hello!')
})

test('removed mailbox preserves independent forwarding without storing mail', async t => {
  const { db, rows, forwarded, rejected, store, deliver } = fixture(t)
  db.prepare('INSERT INTO removed_mailboxes VALUES (?,?)').run(mailbox, 1)
  await deliver()
  assert.deepEqual(forwarded, [destination])
  assert.deepEqual(rejected, [])
  assert.equal(store.size, 0)
  assert.deepEqual(rows(), [])
})

test('removed mailbox without forwarding rejects mail', async t => {
  const { db, env, rejected, store, deliver } = fixture(t)
  db.prepare('INSERT INTO removed_mailboxes VALUES (?,?)').run(mailbox, 1)
  delete env.FORWARDS
  await deliver()
  assert.equal(rejected.length, 1)
  assert.equal(store.size, 0)
})

test('removed mailbox does not conceal or immediately retry failed forwarding', async t => {
  const { db, message, deliver } = fixture(t)
  db.prepare('INSERT INTO removed_mailboxes VALUES (?,?)').run(mailbox, 1)
  let attempts = 0
  message.forward = async () => { attempts++; throw new Error() }
  await assert.rejects(deliver, /Forwarding unavailable/)
  assert.equal(attempts, 1)
})

test('unknown recipient is rejected even if a stale forward target exists', async t => {
  const { message, rows, forwarded, rejected, store, deliver } = fixture(t)
  message.to = 'victim@example.org'
  await deliver()
  assert.equal(rejected.length, 1)
  assert.deepEqual(forwarded, [])
  assert.deepEqual(rows(), [])
  assert.equal(store.size, 0)
})

test('redelivery with different transit headers preserves read and trash state, forwards once', async t => {
  const { db, message, rows, forwarded, store, deliver } = fixture(t)
  await deliver()
  const [first] = rows()
  assert.match(first.id, /^[0-9a-f]{64}$/)
  db.exec('UPDATE messages SET unread=0,trashed=1')
  message.raw = new Response('Received: 2027-01-01\r\n' + rawMail).body
  await deliver()
  assert.deepEqual(forwarded, [destination])
  assert.equal(store.size, 1)
  assert.equal(rows().length, 1)
  assert.equal(rows()[0].unread, 0)
  assert.equal(rows()[0].trashed, 1)
})

test('reused Message-ID with different body or envelope mailbox is a new delivery', async t => {
  const { db, message, rows, forwarded, store, deliver } = fixture(t)
  await deliver()
  message.raw = new Response(rawMail.replace('你好', '再见')).body
  await deliver()
  db.prepare('INSERT INTO mailboxes VALUES (?,?)').run('other@example.org', 2)
  message.to = 'other@example.org'
  message.raw = new Response(rawMail).body
  await deliver()
  assert.deepEqual(forwarded, [destination, destination])
  assert.equal(store.size, 3)
  assert.equal(rows().length, 3)
})

test('no Message-ID never suppresses a later delivery', async t => {
  const { message, rows, deliver } = fixture(t)
  message.headers.delete('message-id')
  await deliver()
  message.raw = new Response(rawMail).body
  await deliver()
  assert.equal(rows().length, 2)
})

test('disabled forwarding still delivers locally', async t => {
  const { env, rows, forwarded, deliver } = fixture(t)
  delete env.FORWARDS
  await deliver()
  assert.deepEqual(forwarded, [])
  assert.equal(rows()[0].forward_status, null)
})

test('a web rule enables forwarding without a legacy mapping and keeps a local copy', async t => {
  const { env, setForward, rows, store, forwarded, deliver } = fixture(t)
  delete env.FORWARDS
  await setForward(destination)
  await deliver()
  assert.deepEqual(forwarded, [destination])
  assert.equal(rows()[0].forward_status, 'sent')
  assert.ok(store.has('inbox/' + rows()[0].id))
})

test('replacing and disabling forwarding never reactivates a legacy target', async t => {
  const { setForward, rows, forwarded, message, deliver } = fixture(t)
  const target = 'new@example.net'
  await setForward(target)
  await deliver()
  await setForward(target, false)
  message.raw = new Response(rawMail + 'new delivery').body
  await deliver()
  assert.deepEqual(forwarded, [target])
  assert.equal(rows().length, 2)
  assert.equal(rows().filter(mail => mail.forward_status === null).length, 1)
})

test('redelivery after a permanent bounce honors a later switch-off', async t => {
  const { setForward, rows, message, forwarded, deliver } = fixture(t)
  const target = 'bounced@example.net'
  await setForward(target)
  message.forward = async recipient => {
    forwarded.push(recipient)
    return { permanentBounces: [recipient] }
  }
  await deliver()
  assert.equal(rows()[0].forward_status, 'failed')
  await setForward(target, false)
  message.raw = new Response(rawMail).body
  await deliver()
  assert.deepEqual(forwarded, [target])
  assert.equal(rows().length, 1)
  assert.equal(rows()[0].forward_status, 'failed')
})

test('paused mailbox honors changes to independent forwarding without storing mail', async t => {
  const { db, setForward, forwarded, rejected, rows, store, deliver } = fixture(t)
  db.prepare('INSERT INTO removed_mailboxes VALUES (?,?)').run(mailbox, 1)
  const target = 'only@example.net'
  await setForward(target)
  await deliver()
  assert.deepEqual(forwarded, [target])
  await setForward(target, false)
  await deliver()
  assert.deepEqual(forwarded, [target])
  assert.equal(rejected.length, 1)
  assert.deepEqual(rows(), [])
  assert.equal([...store.keys()].some(key => key.startsWith('inbox/')), false)
})

test('unreadable settings never leak to a legacy destination or discard local mail', async t => {
  const { env, db, forwarded, rows, store, rejected, deliver } = fixture(t)
  env.STORAGE.get = async () => { throw new Error('offline') }
  await deliver()
  assert.equal(rows()[0].forward_status, 'failed')
  assert.ok(store.has('inbox/' + rows()[0].id))
  db.prepare('INSERT INTO removed_mailboxes VALUES (?,?)').run(mailbox, 1)
  await assert.rejects(deliver, /Forwarding unavailable/)
  assert.deepEqual(forwarded, [])
  assert.deepEqual(rejected, [])
})

test('do not forward if a destination has since become a local mailbox', async t => {
  const { db, setForward, rows, forwarded, deliver } = fixture(t)
  const target = 'later@example.net'
  await setForward(target)
  db.prepare('INSERT INTO mailboxes VALUES (?,?)').run(target, 2)
  await deliver()
  assert.deepEqual(forwarded, [])
  assert.equal(rows()[0].forward_status, 'failed')
})

test('during D1 outage, only the current enabled web destination may receive mail', async t => {
  const { env, setForward, forwarded, deliver } = fixture(t)
  const target = 'override@example.net'
  await setForward(target)
  env.DB.prepare = () => { throw new Error('offline') }
  await deliver()
  await setForward(target, false)
  await assert.rejects(deliver, /Mailbox lookup unavailable/)
  assert.deepEqual(forwarded, [target])
})

test('forwarding errors do not discard the local copy', async t => {
  const { message, rows, store, forwarded, deliver } = fixture(t)
  const forward = message.forward
  message.forward = async () => { throw new Error('unavailable') }
  await deliver()
  assert.equal(rows()[0].forward_status, 'failed')
  assert.equal(store.size, 1)
  message.forward = forward
  message.raw = new Response(rawMail).body
  await deliver()
  assert.deepEqual(forwarded, [destination])
  assert.equal(rows()[0].forward_status, 'sent')
  assert.equal(store.size, 1)
})

for (const stage of ['lookup', 'archive', 'index']) {
  test('forward independently on failure during ' + stage, async t => {
    const { env, forwarded, store, rows, deliver } = fixture(t)
    const prepare = env.DB.prepare
    env.DB.prepare = sql => {
      if (stage === 'lookup' || (stage === 'index' && sql.startsWith('INSERT'))) {
        throw new Error('unavailable')
      }
      return prepare(sql)
    }
    if (stage === 'archive') env.STORAGE.put = async () => { throw new Error('unavailable') }
    await deliver()
    assert.deepEqual(forwarded, [destination])
    assert.deepEqual(rows(), [])
    assert.equal(store.size, stage === 'index' ? 1 : 0)
  })
}

test('when neither destination succeeds the handler fails', async t => {
  const { env, message, deliver } = fixture(t)
  env.STORAGE.put = async () => { throw new Error('unavailable') }
  message.canBeForwarded = false
  await assert.rejects(deliver, /Mail delivery unavailable/)
})

for (const [kind, size] of [['oversized MIME header', 300 * 1024], ['large EML', 11 * 1024 * 1024]]) {
  test(kind + ' is still downloadable byte for byte', async t => {
    const raw = 'Subject: ' + 'a'.repeat(size) + '\r\n\r\nbody'
    const { env, rows, deliver } = fixture(t, raw)
    await deliver()
    const [message] = rows()
    const result = await readIncoming(env, message.id)
    assert.equal(result.rawFallback, true)
    assert.equal(result.attachments[0].filename, 'original.eml')
    assert.equal(new TextDecoder().decode(result.attachments[0].content), raw)
  })
}
