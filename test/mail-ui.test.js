import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as settle } from 'node:timers/promises'

const domain = 'example.com'
const address = 'test@' + domain
const other = 'other@' + domain
const box = { address, send: 'off' }
const sent = { id: 'a', folder: 'sent', mailbox: address, sender: address, recipient: other,
  status: 'sent', subject: 'A', text: 'Message A', created_at: 1, trashed: 0, files: [] }

// Minimal DOM for exercising the real page handlers, without starting a browser or Worker.
function element(tag) {
  const el = {
    tag, children: [], dataset: {}, value: '', className: '', textContent: '',
    get options() { return this.children },
    get childNodes() { return this.children },
    cloneNode() { return Object.assign(element(tag), {textContent: this.textContent}) },
    get isConnected() { return !!this.parentNode || !!this.id },
    add(option) { this.append(option) },
    append(...nodes) {
      for (const n of nodes) if (typeof n !== 'string') { n.remove(); n.parentNode = this }
      this.children.push(...nodes)
    },
    prepend(...nodes) { this.children.unshift(...nodes) },
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(n => n !== this)
      this.parentNode = null
    },
    replaceChildren(...nodes) {
      for (const child of this.children) if (typeof child !== 'string') child.parentNode = null
      this.children = []
      this.append(...nodes)
    },
    setAttribute(name, value) { this[name] = value },
    removeAttribute(name) { delete this[name] },
    closest(tag) { return this.tag === tag ? this : this.parentNode?.closest(tag) },
    querySelector(selector) {
      if (selector === '[aria-current]') return this.children.find(n => n['aria-current'])
      if (selector === '.read-status') return this.children.find(n => n.className?.includes('read-status'))
      if (selector === 'option[disabled]') return this.children.find(n => n.disabled)
      return element(selector)
    },
    querySelectorAll() { return [] },
    showModal() { this.open = true },
    close() { this.open = false; this.onclose?.() },
    focus() {}, reset() {}, setSelectionRange() {},
  }
  el.classList = {
    contains: name => el.className.split(' ').includes(name),
    add: name => { el.className += ' ' + name },
    remove: name => { el.className = el.className.split(' ').filter(n => n !== name).join(' ') },
    toggle(name, on) { if (on) this.add(name); else this.remove(name) },
  }
  return el
}

function contents(el) {
  return typeof el === 'string' ? el : [el.textContent, ...el.children.map(contents)].join(' ')
}

let instance = 0
async function page(t, { items = [], mailboxes = [box], archived = [], resend = true, dns = {}, request } = {}) {
  const calls = [], downloads = [], ids = {}
  const $ = id => ids[id] ??= Object.assign(element(['setup', 'settings', 'compose'].includes(id) ? 'dialog' : id), {id})
  const panes = Object.fromEntries(['quick', 'sending', 'manual', 'routing', 'forwarding'].map(p => [p, { ...element('button'), dataset: {pane:p} }]))
  const folders = ['inbox', 'sent', 'trash'].map(folder => Object.assign(element('button'), {dataset: {folder}}))
  $('setup').append($('sendingBackup'))
  $('settings').append($('archivedList'))
  $('quickConsent').type = 'checkbox'
  const document = {
    documentElement: {}, getElementById: $, createElementNS: (_, tag) => element(tag),
    createElement(tag) {
      const el = element(tag)
      if (tag === 'a') el.click = () => downloads.push(el.download)
      return el
    },
    createTreeWalker: () => ({nextNode: () => false}),
    querySelectorAll: selector => selector === '[data-pane]' ? Object.values(panes) : selector === '[data-folder]' ? folders : [],
  }
  const globals = { document, window: { addEventListener() {} }, location: {origin:'https://mail.example.com'},
    NodeFilter: {}, matchMedia: () => ({}),
    Option: class { constructor(text, value) { return Object.assign(element('option'), {text, value}) } },
    confirm: () => true }
  t.after(async () => { await settle() })
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key)
    globalThis[key] = value
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key])
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(URL, 'createObjectURL', () => 'blob:test')
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const path = url.slice('/api/'.length).split('?')[0]
    const body = opts.body && JSON.parse(opts.body)
    if (body) calls.push([path, body])
    if (path === 'config') return Response.json({ mailboxes, archived, auto: { domains: [domain], cloudflare: true, resend } })
    if (path === 'messages') return Response.json({ items, unread: items.filter(i => i.unread).length })
    if (path === 'dns') return Response.json(dns)
    const response = request?.(path, body)
    return Response.json(await (response ?? items.find(item => path === 'messages/' + item.id) ?? {}))
  })
  await import('../public/app.js?test=' + ++instance)
  await settle()
  $('from').value = address
  return { $, panes, folders, calls, downloads }
}

test('Quick setup rejects a temporary team before routing or MX writes, but allows Receive', async t => {
  const { $, calls, panes } = await page(t, { resend: false })
  $('configureSender').onclick()
  assert.equal($('setupBlocked').hidden, false)
  assert.equal($('applySetup').disabled, true)
  assert.equal($('mxMigration').hidden, true)
  $('quickConsent').checked = true
  $('resendToken').value = 'temporary'
  await $('applySetup').onclick()
  assert.deepEqual(calls, [])
  panes.sending.onclick()
  assert.equal($('applySetup').disabled, false)
  $('writeDns').checked = true
  $('writeDns').onchange()
  assert.equal($('applySetup').disabled, true)
  await $('applySetup').onclick()
  assert.deepEqual(calls, [])
  panes.routing.onclick()
  await $('applySetup').onclick()
  assert.deepEqual(calls.map(([path]) => path), ['setup/routing'])
})

test('an existing domain key skips sending setup without a Resend admin key', async t => {
  const { $, calls } = await page(t, { resend: false, mailboxes: [{address, send:'resend'}] })
  $('configureSender').onclick()
  $('quickConsent').checked = true
  await $('applySetup').onclick()
  assert.deepEqual(calls.map(([path]) => path), ['setup/routing'])
})

test('a missing-only sending preview requests additions without replacement permission', async t => {
  const { $, calls, panes } = await page(t, { request(path) {
    if (path === 'setup/sending-preview') return {domain, fingerprint:'example',
      rows:[{name:'send.' + domain, type:'MX', action:'add'}]}
    if (path === 'setup/sending') return {verified:true, message:'Verified'}
  } })
  $('configureSender').onclick()
  panes.sending.onclick()
  $('replaceDns').checked = true
  await $('replaceDns').onchange()
  assert.equal($('writeDns').checked, true)
  await $('applySetup').onclick()
  assert.deepEqual(calls.at(-1), ['setup/sending', {address, writeDns:true, resendToken:'', cfToken:''}])
})

test('an unconfirmed forwarding attempt is distinguished from a confirmed failure', async t => {
  const { $, panes } = await page(t, { request(path) {
    if (path === 'forwarding') return {address, targets:[], enabled:false, last:{status:'unknown', at:1}}
  } })
  $('configureSender').onclick()
  panes.forwarding.onclick()
  await settle()
  assert.match(contents($('lastForward')), /Forwarding unconfirmed/)
  assert.doesNotMatch(contents($('lastForward')), /Forwarding failed/)
})

for (const alias of ['optional', 'required', 'conflict', 'legacy']) {
  test('sending readiness with ' + alias + ' alias', async t => {
    const dns = { resendCheck: 'matched', mx: true, dkim: true, spf: true, returnMx: true,
      rsend: alias === 'required', sources: { rsend: alias === 'conflict' ? 'conflict' : 'missing' } }
    if (alias !== 'legacy') dns.requiredSending = ['dkim', 'spf', 'returnMx', ...(alias === 'optional' ? [] : ['rsend'])]
    const { $ } = await page(t, { dns })
    $('configureSender').onclick()
    await settle()
    assert.equal($('sendingNotice').hidden, !['optional', 'required'].includes(alias))
    assert.ok(contents($('domains')).includes(alias === 'optional' ? '4/4' : alias === 'required' ? '5/5' : '4/5'))
  })
}

for (const entry of ['draft', 'settings', 'archived', 'closed', 'switched']) {
  test('sending backup via ' + entry, async t => {
    const backup = Promise.withResolvers()
    const archived = entry === 'archived'
    const { $, panes, downloads } = await page(t, {
      mailboxes: archived ? [] : [box], archived: archived ? [box] : [], request: () => backup.promise,
    })
    if (archived || entry === 'settings') $('manage').onclick()
    if (!archived) {
      $('configureSender').onclick()
      panes.manual.onclick()
    }
    const parent = $(archived ? 'archivedList' : 'sendingBackup')
    const download = parent.children.at(-1).children[0].onclick()
    if (entry === 'closed') $('closeSetup').onclick()
    if (entry === 'switched') panes.quick.onclick()
    backup.resolve({domain, createdAt: 123, rows: []})
    await download
    assert.deepEqual(downloads, ['closed', 'switched'].includes(entry) ? [] : [domain + '-sending-dns-123.json'])
  })
}

test('unknown delivery requires confirmation, updates the original record and never resends', async t => {
  const item = {...sent, status:'unknown'}
  const { $, calls } = await page(t, { items: [item], request(path, body) {
    if (body?.confirmedSent) { item.status = 'sent'; return {ok:true} }
  } })
  await $('messages').children[0].onclick()
  const button = $('letter').children.find(el => el.tag === 'button')
  assert.match(contents($('letter')), /sending logs/)
  globalThis.confirm = () => false
  await button.onclick()
  assert.deepEqual(calls, [])
  globalThis.confirm = () => true
  await button.onclick()
  assert.deepEqual(calls, [['messages/a', {confirmedSent:true}]])
  assert.equal($('forwardMail').hidden, false)
  assert.doesNotMatch(contents($('messages')), /unconfirmed/)
})

test('unavailable original keeps the move action but hides downloads and sending actions', async t => {
  const item = {...sent, status:'unknown', contentUnavailable:true, text:'', files:[]}
  const { $ } = await page(t, { items: [item] })
  await $('messages').children[0].onclick()
  assert.match(contents($('letter')), /original message is unavailable/)
  assert.equal($('letter').children.some(el => el.tag === 'button' || el.tag === 'a'), false)
  assert.equal($('tools').hidden, false)
  assert.equal($('move').disabled, false)
  assert.equal($('reply').hidden, true)
  assert.equal($('forwardMail').hidden, true)
})

test('unavailable incoming message remains unread and keeps the EML fallback', async t => {
  const item = {...sent, folder:'inbox', status:'received', unread:1, contentUnavailable:true, raw_url:'/api/messages/a/raw'}
  const { $, calls } = await page(t, { items: [item] })
  await $('messages').children[0].onclick()
  assert.match(contents($('letter')), /Download original/)
  assert.equal($('reply').hidden, true)
  assert.deepEqual(calls, [])
})

test('a minimized forward keeps its sender and content while the original mailbox is paused', async t => {
  const mailboxes = [box, { address: other, send: 'resend' }]
  const archived = []
  const { $, calls } = await page(t, { items: [sent], mailboxes, archived, request(path) {
    if (path === 'mailboxes/remove') { archived.push(mailboxes.shift()); return {} }
    if (path === 'mailboxes') { mailboxes.push(archived.pop()); return {} }
  } })
  await $('messages').children[0].onclick()
  $('forwardMail').onclick()
  $('from').value = other
  const body = $('body').value
  assert.match(body, /Message A/)
  $('minimize').onclick()
  $('manage').onclick()
  const row = $('domains').children[0].children[2]
  row.children.at(-1).children.find(button => button.textContent === 'Pause').onclick()
  await settle()
  $('closeSettings').onclick()
  $('write').onclick()
  assert.equal($('send').disabled, true)
  assert.match($('sendHint').textContent, /Resume the original mailbox/)
  await $('draft').onsubmit({ preventDefault() {} })
  assert.deepEqual(calls.map(([path]) => path), ['mailboxes/remove'])
  $('minimize').onclick()
  $('manage').onclick()
  const paused = $('archivedList').children[1]
  await paused.children.at(-1).children.find(button => button.textContent === 'Resume').onclick()
  $('closeSetup').onclick()
  $('closeSettings').onclick()
  $('write').onclick()
  assert.equal($('send').disabled, false)
  assert.equal($('from').value, other)
  assert.equal($('body').value, body)
})

for (const first of ['move', 'read']) {
  test('opening B while moving A keeps B selected when ' + first + ' finishes first', async t => {
    const a = {...sent, folder:'inbox', status:'received'}
    const b = {...a, id:'b', subject:'B', text:'Message B'}
    const move = Promise.withResolvers(), read = Promise.withResolvers()
    const { $ } = await page(t, { items: [a,b], request(path, body) {
      if (body?.trashed) return move.promise
      if (path === 'messages/b') return read.promise
    } })
    const [one, two] = $('messages').children
    await one.onclick()
    const moving = $('move').onclick()
    const opening = two.onclick()
    if (first === 'move') { move.resolve({ok:true}); await moving }
    read.resolve(b)
    await opening
    if (first === 'read') { move.resolve({ok:true}); await moving }
    assert.deepEqual($('messages').children.map(row => row.dataset.id), ['b'])
    assert.match(contents($('letter')), /Message B/)
    assert.equal(two['aria-current'], 'true')
  })
}

test('moving the last message clears the reader and refreshes the empty list', async t => {
  const items = [{...sent, folder:'inbox', status:'received'}]
  const { $ } = await page(t, { items, request(path, body) {
    if (body?.trashed) { items.length = 0; return {ok:true} }
  } })
  await $('messages').children[0].onclick()
  await $('move').onclick()
  assert.match(contents($('messages')), /No messages/)
  assert.equal($('tools').hidden, true)
})

test('a late move does not refresh a different folder or close its reader', async t => {
  const move = Promise.withResolvers()
  const items = [{...sent, folder:'inbox', status:'received'}]
  const { $, folders } = await page(t, { items, request(path, body) {
    if (body?.trashed) return move.promise
  } })
  await $('messages').children[0].onclick()
  const moving = $('move').onclick()
  items[0] = {...sent, id:'b', text:'Sent B'}
  folders.find(el => el.dataset.folder === 'sent').onclick()
  await settle()
  await $('messages').children[0].onclick()
  move.resolve({ok:true})
  await moving
  assert.match(contents($('letter')), /Sent B/)
})

test('screen reader descriptions follow read state, attachment count and language', async t => {
  const item = {...sent, folder:'inbox', status:'received', forward_status:'unknown', unread:1, attachments:2}
  const { $ } = await page(t, { items: [item] })
  const row = $('messages').children[0]
  assert.match(contents(row), /Unread.*2 attachments/)
  await row.onclick()
  await settle()
  assert.match(contents(row), /Read.*2 attachments/)
  assert.match(contents($('letter')), /Forwarding unconfirmed/)
  $('language').onclick()
  assert.match(contents(row), /已读.*2 个附件/)
  assert.match(contents($('letter')), /转发结果待确认/)
  $('language').onclick()
})
