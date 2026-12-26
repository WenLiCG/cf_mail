import test from 'node:test'
import assert from 'node:assert/strict'
import { messageDraft, previewMode, resetSender, waitForSending } from '../public/sending.js'

const sent = {
  id: 'sent', folder: 'sent', mailbox: 'me@example.com', sender: 'me@example.com',
  recipient: 'one@example.com, ME@example.com, TWO@example.com, One@example.com',
  subject: 'Project review', text: 'Original body', created_at: 1700000000000,
  files: [{name: 'notes.txt', size: 7}, {name: 'photo.png', size: 82}],
}

test('sent reply-all omits the sender and duplicate addresses, never copies attachments', () => {
  const fields = messageDraft(sent)
  assert.equal(fields.replyId, sent.id)
  assert.equal(fields.to, 'one@example.com, two@example.com')
  assert.equal(fields.subject, 'Re: Project review')
  assert.equal(fields.forwardId, undefined)
  assert.deepEqual(fields.files, [])
  assert.equal(messageDraft({...sent, recipient: sent.sender}).to, '')
  assert.equal(messageDraft({...sent, subject: 'RE: subject'}).subject, 'RE: subject')
})

test('manual forwarding leaves recipients empty and keeps editable original content and file indexes', () => {
  const fields = messageDraft(sent, true)
  assert.equal(fields.replyId, undefined)
  assert.equal(fields.forwardId, sent.id)
  assert.equal(fields.to, '')
  assert.equal(fields.subject, 'Fwd: Project review')
  for (const value of [sent.subject, sent.sender, sent.recipient, sent.text]) assert.ok(fields.text.includes(value))
  fields.files.shift()
  assert.deepEqual(fields.files, [{...sent.files[1], originalIndex: 1}])
  assert.equal(sent.files.length, 2)
  assert.equal(messageDraft({...sent, subject:'Fwd: memo'}, true).subject, 'Fwd: memo')
  assert.equal(messageDraft({...sent, subject:'x'.repeat(300)}, true).subject.length, 300)
})

test('normal inbox replies keep Reply-To and do not use sent recipients', () => {
  const fields = messageDraft({...sent, folder:'inbox', reply_to:'reply@example.org'})
  assert.equal(fields.to, 'reply@example.org')
  assert.equal(fields.title, 'Reply')
  assert.equal(messageDraft({...sent, folder:'inbox'}, false, 'zh-CN').title, '回复邮件')
  assert.equal(fields.text, '')
  assert.deepEqual(fields.files, [])
})

const address = 'hello@demo.test'
const pending = { verified: false, resumeId: 'same-domain' }
const idle = () => {}

test('resetting a locked reply preserves every sender and removes only the paused draft option', () => {
  const select = {
    disabled: true,
    options: [],
    // In Chromium, a locked select makes its normal options match :disabled.
    querySelector(selector) {
      if (selector === 'option:disabled' && this.disabled) return this.options[0]
      return this.options.find(option => option.disabled)
    }
  }
  const add = (value, disabled = false) => select.options.push({
    value, disabled, remove() { select.options.splice(select.options.indexOf(this), 1) }
  })
  const active = [address, 'second@demo.test', 'third@demo.test']
  active.forEach(value => add(value))
  for (const paused of [false, true, false]) {
    select.disabled = true
    if (paused) add('paused@demo.test', true)
    resetSender(select)
    assert.deepEqual(select.options.map(option => option.value), active)
    assert.equal(select.disabled, false)
  }
})

test('sending preview distinguishes no change, additions and genuine replacement', () => {
  const mode = (...actions) => previewMode(actions.map(action => ({ action })))
  assert.equal(mode('keep', 'keep', 'keep', 'keep'), 'keep')
  assert.equal(mode('add', 'keep'), 'add')
  assert.equal(mode('add', 'replace', 'keep'), 'replace')
  for (const action of ['blocked', 'skip', 'unknown']) assert.equal(mode('replace', action), 'blocked')
  assert.equal(mode(), 'blocked')
})

test('polling saves authorization without replaying routing, DNS or credentials', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const done = { verified: true, message: '已验证' }
  const calls = []
  const result = waitForSending(pending, address, new AbortController().signal, (path, body) => {
    calls.push([path, body])
    return done
  }, idle)
  assert.equal(calls.length, 0)
  t.mock.timers.tick(12000)
  assert.equal(await result, done)
  assert.deepEqual(calls, [['setup/sending', { address, writeDns: false, resumeId: pending.resumeId }]])
})

test('close cancels the next check, including a tab waking after the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  for (const close of [true, false]) {
    const controller = new AbortController()
    const result = waitForSending(pending, address, controller.signal, assert.fail, idle)
    if (close) controller.abort()
    else t.mock.timers.tick(301000)
    assert.equal((await result).paused, true)
  }
})

test('no polling on terminal responses, missing authorization or failed request', async t => {
  for (const data of [{verified: false}, {verified: true, resumeId: 'old'}]) {
    assert.equal(await waitForSending(data, address, new AbortController().signal, assert.fail, assert.fail), data)
  }
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const result = waitForSending(pending, address, new AbortController().signal, () => { throw Error('rate limit') }, idle)
  t.mock.timers.tick(12000)
  await assert.rejects(result, /rate limit/)
})

test('pending checks have a finite budget and do not repeat after success or timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let calls = 0
  const result = waitForSending(pending, address, new AbortController().signal, () => {
    calls++
    return pending
  }, idle)
  for (const delay of [12, 20, 30, 45, 60, 60, 60]) {
    t.mock.timers.tick(delay * 1000)
    // Drain both awaited steps (timer and request) before advancing mock time.
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal((await result).paused, true)
  t.mock.timers.tick(600000)
  assert.equal(calls, 7)
})
