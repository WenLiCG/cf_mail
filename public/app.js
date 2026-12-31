'use strict'

import { messageDraft, previewMode, resetSender, waitForSending } from './sending.js'
import { locale, setupLanguage, t } from './language.js'

const $ = id => document.getElementById(id)
const icons = {
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20M12 2q-8 10 0 20M12 2q8 10 0 20',
  compose: 'M13 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-8M18 3l3 3L11 16l-4 1 1-4Z',
  inbox: 'M3 13l3-9h12l3 9v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM3 13h5l2 3h4l2-3h5',
  send: 'M21.5 2.5 3 10l8 3 3 8ZM11 13 21.5 2.5',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  settings: 'M3 6h3m5 0h10M3 18h10m5 0h3M6 6a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0M13 18a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0',
  exit: 'M10 3H5v18h5M10 12h11m-5-5 5 5-5 5',
  refresh: 'M20 10a8.1 8.1 0 0 0-13.5-4L4 9M4 4v5h5M4 14a8.1 8.1 0 0 0 13.5 4l2.5-3m0 5v-5h-5',
  search: 'M17 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0M15 15l6 6',
  back: 'M15 5l-7 7 7 7',
  next: 'M9 5l7 7-7 7',
  reply: 'M10 5 3 11l7 6v-4c6 0 9 1 11 6 0-7-3-10-11-10z',
  replyAll: 'M8 6l-6 5 6 5M14 5l-6 6 6 6v-4c4 0 6 1 8 6 0-7-2-10-8-10z',
  forward: 'M14 5l7 6-7 6v-4c-6 0-9 1-11 6 0-7 3-10 11-10z',
  mail: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM3 6l9 7 9-7',
  read: 'M3 9l9-6 9 6v12H3zM3 9l9 6 9-6',
  restore: 'M4 4v6h6M4 10a8.5 8.5 0 1 1 1.5 8M12 8v5l3 2',
  minimize: 'M4 12h16',
  clip: 'M20 11 11 20A5.7 5.7 0 0 1 3 12l9-9a4 4 0 0 1 5.7 5.7L9 17.4a2 2 0 1 1-2.8-2.8l8.3-8.3',
  close: 'M6 6l12 12M6 18 18 6',
  add: 'M4 12h16M12 4v16',
  alert: 'M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0M12 7v6m0 3v.1'
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  for (const [k, v] of Object.entries({
    class: 'icon', viewBox: '0 0 24 24', 'aria-hidden': true,
    stroke: 'currentColor', fill: 'none', 'stroke-width': 1.75,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  })) svg.setAttribute(k, v)
  path.setAttribute('d', icons[name])
  svg.append(path)
  return svg
}

setupLanguage(refreshLanguage)
for (const el of document.querySelectorAll('[data-icon]')) el.prepend(icon(el.dataset.icon))

function node(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text) el.textContent = text
  return el
}

function empty(name, title, help, action, handler) {
  const box = node('div', 'empty')
  box.append(icon(name), node('h2', '', title), node('p', 'hint', help))
  if (handler) {
    const button = node('button', '', action)
    button.onclick = handler
    box.append(button)
  }
  return box
}

let toastTimer
function notify(message) {
  $('toast').textContent = message
  $('toast').hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { $('toast').hidden = true }, 4500)
}

async function api(path, body) {
  const opts = { cache: 'no-store', redirect: 'manual', headers: { 'X-Mail-Language': locale } }
  if (body) {
    opts.method = 'POST'
    opts.headers['X-Mail-Request'] = '1'
    if (body instanceof FormData) opts.body = body
    else {
      opts.headers['Content-Type'] = 'application/json'
      opts.body = JSON.stringify(body)
    }
  }
  const response = await fetch('/api/' + path, opts).catch(() => {
    throw new Error(t('Connection lost. Check your network and try again.', '网络连接中断，请检查网络后重试。'))
  })
  if (!response.status || response.status === 401) {
    throw new Error(t('Your session expired. Open a new tab to sign in, then try again.', '登录已失效，请在新标签页登录后重试。'))
  }
  const result = await response.json().catch(() => null)
  if (!result || !response.ok) throw new Error(result?.error || t('Request failed. Please try again.', '请求失败，请稍后重试。'))
  return result
}

let mailboxes = []
let archived = []
let auto = {}
const activeMailbox = address => mailboxes.find(box => box.address === address)
const pausedMailbox = address => archived.some(box => box.address === address)
let folder = 'inbox'
let page = 1
let listRequest = 0
let detailRequest = 0
let selected
let unread = 0
let queryTimer
const folders = () => ({ inbox: t('Inbox', '收件箱'), sent: t('Sent', '已发送'), trash: t('Trash', '回收站') })
const deliveryStatus = () => ({
  pending: t('Sending', '发送中'), failed: t('Send failed', '发送失败'), unknown: t('Delivery unconfirmed', '发送状态待确认'),
})
const narrow = matchMedia('(max-width: 980px)')
const detailPath = id => 'messages/' + encodeURIComponent(id)
const firstLine = value => (value || '').replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
let lastList
let shortDate, shortTime
function dateFormats() {
  shortDate = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric' })
  shortTime = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}
dateFormats()

function timestamp(ms, full = false) {
  const date = new Date(ms)
  const now = new Date()
  const local = date.toLocaleString(locale, { hourCycle: 'h23' })
  let label = local
  if (!full) {
    if (date.toDateString() === now.toDateString()) label = shortTime.format(date)
    else if (date.getFullYear() === now.getFullYear()) label = shortDate.format(date)
    else label = date.toLocaleDateString(locale)
  }
  const time = node('time', '', label)
  time.title = local
  time.dateTime = date.toISOString()
  return time
}

function renderUnread(value) {
  unread = Math.max(0, Number(value) || 0)
  $('unread').textContent = unread > 99 ? '99+' : (unread || '')
  $('unread').title = t(unread === 1 ? '1 unread message' : unread + ' unread messages', unread + ' 封未读邮件')
  document.title = (unread ? '(' + unread + ') ' : '') + folders()[folder] + t(' · G60 Mail', ' · G60 邮箱')
}

function displaySubject(mail) {
  const subject = firstLine(mail.subject)
  if (!subject || (mail.folder === 'inbox' && subject === '(无主题)')) return t('(No subject)', '（无主题）')
  return subject
}

function readStatus(mail) {
  if (mail.folder !== 'inbox') return ''
  return mail.unread ? t('Unread', '未读') : t('Read', '已读')
}

function row(mail) {
  const el = node('button', 'row' + (mail.unread ? ' unread' : ''))
  el.dataset.id = mail.id
  const sender = mail.folder === 'sent' ? t('To ', '致 ') + mail.recipient : mail.sender
  const who = node('span', 'who truncate', firstLine(sender))
  who.title = who.textContent
  const date = node('span', 'date')
  if (mail.attachments) {
    const count = mail.attachments
    date.append(icon('clip'), node('span', 'visually-hidden',
      t(count === 1 ? '1 attachment' : count + ' attachments', count + ' 个附件')))
  }
  date.append(timestamp(mail.created_at))
  const subject = node('span', 'sub truncate', displaySubject(mail))
  const state = deliveryStatus()[mail.status]
  if (state) subject.prepend(node('span', 'attention', state + ' · '))
  const showAddress = (mailboxes.length > 1 || archived.length) && !$('mailbox').value
  const snippet = mail.folder === 'inbox' && mail.snippet === '大邮件，请下载原始邮件查看'
    ? t('Large message. Download the original to read it.', mail.snippet) : mail.snippet
  const preview = (showAddress ? mail.mailbox + ' · ' : '') + firstLine(snippet)
  el.append(node('span', 'visually-hidden read-status', readStatus(mail)), who, date, subject, node('span', 'snippet truncate', preview))
  el.onclick = () => openMail(mail.id, el)
  return el
}

function closeLetter() {
  detailRequest++
  selected = null
  $('workspace').classList.remove('reading')
  $('tools').hidden = true
  $('messages').querySelector('[aria-current]')?.removeAttribute('aria-current')
  $('letter').replaceChildren(empty('read', t('Select a message', '选择一封邮件'), t('Choose a message from the list to read it here.', '点击左侧的邮件，在这里阅读。')))
}

function emptyList(query) {
  if (query) return empty('search', t('No matching messages', '没有匹配的邮件'), t('Try another search or clear the current one.', '换个关键词，或清除当前搜索。'),
    t('Clear search', '清除搜索'), () => { $('query').value = ''; loadList() })
  if (folder === 'sent') return empty('send', t('No sent messages', '还没有发送记录'), t('Messages you send will appear here.', '发出的邮件会保存在这里。'))
  if (folder === 'trash') return empty('trash', t('Trash is empty', '回收站为空'), t('You can restore messages moved here.', '移到这里的邮件可以还原。'))
  if ($('mailbox').value && !activeMailbox($('mailbox').value))
    return empty('inbox', t('No saved messages', '没有历史邮件'), t('This mailbox is paused. Resume it in Domains & mailboxes.', '此邮箱已暂停，可在「域名与邮箱」中恢复使用。'), t('Manage mailboxes', '管理邮箱'), manage)
  if (!mailboxes.length) return empty('inbox', t('No active mailboxes', '暂无使用中的邮箱'), t('Add or resume a mailbox, then follow the setup steps.', '添加或恢复邮箱后，按提示配置收发信。'), t('Manage mailboxes', '管理邮箱'), manage)
  return empty('inbox', t('No messages', '暂无邮件'), t('New mail will appear here.', '新邮件会出现在这里。'), t('Check receiving settings', '查看收信设置'), manage)
}

async function loadList(nextPage = 1) {
  clearTimeout(queryTimer)
  const token = ++listRequest
  lastList = null
  const q = $('query').value.trim()
  const params = new URLSearchParams({ folder, q, address: $('mailbox').value, page: nextPage })
  closeLetter()
  $('pages').hidden = true
  $('refresh').disabled = true
  $('messages').replaceChildren(node('p', 'loading', t('Loading messages…', '正在载入邮件…')))
  try {
    const data = await api('messages?' + params)
    if (token !== listRequest) return
    if (!data.items.length && nextPage > 1) return loadList(nextPage - 1)
    page = nextPage
    renderUnread(data.unread)
    $('workspace').classList.toggle('wide-list', !data.items.length)
    lastList = {items: data.items, q}
    $('messages').replaceChildren(...(data.items.length ? data.items.map(row) : [emptyList(q)]))
    $('messages').scrollTop = 0
    $('pages').hidden = !data.more && page === 1
    $('page').textContent = t('Page ' + page, '第 ' + page + ' 页')
    $('prev').disabled = page === 1
    $('next').disabled = !data.more
  } catch (error) {
    if (token === listRequest) showListError(error)
  } finally {
    if (token === listRequest) $('refresh').disabled = false
  }
}

function showListError(error) {
  $('workspace').classList.add('wide-list')
  $('messages').replaceChildren(empty('alert', t('Could not load your mailbox', '无法加载邮箱'), error.message, t('Retry', '重试'), init))
}

function showFolder(name) {
  folder = name
  $('folder').textContent = folders()[name]
  $('query').value = ''
  for (const el of document.querySelectorAll('[data-folder]')) {
    if (el.dataset.folder === name) el.setAttribute('aria-current', 'page')
    else el.removeAttribute('aria-current')
  }
  loadList()
}

for (const el of document.querySelectorAll('[data-folder]')) el.onclick = () => showFolder(el.dataset.folder)
$('mailbox').onchange = () => {
  $('mailbox').title = $('mailbox').value
  showFolder(folder)
}
$('search').onsubmit = event => { event.preventDefault(); loadList() }
$('query').oninput = () => {
  clearTimeout(queryTimer)
  queryTimer = setTimeout(() => loadList(), 350)
}
$('prev').onclick = () => loadList(page - 1)
$('next').onclick = () => loadList(page + 1)
$('refresh').onclick = () => $('manage').disabled ? init() : loadList()
$('back').onclick = () => {
  const source = $('messages').querySelector('[aria-current]')
  closeLetter()
  source?.focus()
}

function safeUrl(path) {
  if (!path?.startsWith('/api/')) return
  const url = new URL(path, location.origin)
  if (url.origin === location.origin && url.pathname.startsWith('/api/')) return url.href
}

function size(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1048576) return Math.ceil(bytes / 1024) + ' KB'
  return (bytes / 1048576).toFixed(1) + ' MB'
}

function showLetter(mail) {
  const letter = $('letter')
  const meta = node('div', 'meta')
  meta.append(node('strong', '', firstLine(mail.sender)), timestamp(mail.created_at, true))
  letter.replaceChildren(node('h2', '', displaySubject(mail)), meta,
    node('p', 'hint', t('To　', '收件人　') + firstLine(mail.recipient)))
  if (mail.folder === 'inbox' && mail.reply_to && mail.sender !== mail.reply_to &&
      !mail.sender.endsWith('<' + mail.reply_to + '>')) {
    letter.append(node('p', 'hint', t('Reply to　', '回复至　') + firstLine(mail.reply_to)))
  }
  const state = deliveryStatus()[mail.status]
  if (state) letter.append(node('p', 'attention', state))
  if (mail.folder === 'sent' && mail.status === 'unknown') {
    letter.append(node('p', 'hint', t('Check your provider’s sending logs before sending again. The original request may have been accepted.',
      '请先查看服务商的发信记录。原请求可能已被接受，核对前请勿再次发送。')))
    if (!mail.trashed && !mail.contentUnavailable) {
      const button = node('button', '', t('Mark as submitted', '标记为已提交'))
      button.onclick = () => confirmSubmitted(mail, button)
      letter.append(button)
    }
  }
  if (mail.forward_status === 'sent') letter.append(node('p', 'hint forward-ok', t('Submitted for forwarding', '已提交转发')))
  if (mail.forward_status === 'failed') letter.append(node('p', 'attention', mail.contentUnavailable ?
    t('Forwarding failed.', '转发失败。') : t('Forwarding failed. The original is saved in this mailbox.', '转发失败，原件已保存在此邮箱。')))
  if (mail.forward_status === 'unknown' || mail.forward_status === 'pending')
    letter.append(node('p', 'attention', t('Forwarding unconfirmed. Check the destination inbox.', '转发结果待确认，请核对目标收件箱。')))
  if (!activeMailbox(mail.mailbox)) letter.append(node('p', 'hint', mail.mailbox + t(' is paused. Check mail settings after you resume it.', ' 已暂停。恢复后请检查收发设置。')))
  if (mail.contentUnavailable) {
    letter.append(node('p', 'message-body', t('The original message is unavailable. Only the message details are shown. Reopen it later to check again.',
      '无法读取邮件原件，当前仅显示邮件信息。请稍后重新打开查看。')))
  } else showBody(letter, mail)
  const raw = safeUrl(mail.raw_url)
  if (raw && !mail.files?.some(file => file.url === mail.raw_url)) {
    const a = node('a', 'download', t('Download original (.eml)', '下载原始邮件 (.eml)'))
    a.href = raw
    a.download = 'message.eml'
    letter.append(a)
  }
  letter.scrollTop = 0
  $('tools').hidden = false
  $('move').replaceChildren(icon(mail.trashed ? 'restore' : 'trash'), mail.trashed ? t('Restore', '还原') : t('Move to trash', '移到回收站'))
  $('move').disabled = false
  const sent = mail.folder === 'sent' && mail.status === 'sent'
  const available = !mail.trashed && !mail.contentUnavailable && activeMailbox(mail.mailbox)
  $('reply').hidden = !available || (!sent && mail.folder !== 'inbox')
  $('reply').replaceChildren(icon(sent ? 'replyAll' : 'reply'), sent ? t('Reply all', '回复全部') : t('Reply', '回复'))
  $('forwardMail').hidden = !available || !sent
  $('toggleRead').hidden = mail.folder !== 'inbox' || !!mail.trashed
  updateReadButton(mail.unread)
}

function showBody(letter, mail) {
  const html = safeUrl(mail.html_url)
  const text = mail.rawFallback ? t('Download the original message to view it in a mail app.', mail.text) : mail.text
  const body = node('div', 'message-body', text || (html ? t('Only an HTML version is available.', '此邮件只有 HTML 正文。') : t('(No message body)', '（无正文）')))
  if (html) {
    const toggle = node('button', '', t('View HTML', '查看 HTML'))
    const frame = node('iframe')
    frame.title = t('HTML message', 'HTML 邮件正文')
    frame.hidden = true
    frame.setAttribute('sandbox', '')
    frame.referrerPolicy = 'no-referrer'
    toggle.onclick = () => {
      if (!frame.src) frame.src = html
      frame.hidden = !frame.hidden
      body.hidden = !frame.hidden
      toggle.textContent = frame.hidden ? t('View HTML', '查看 HTML') : t('View plain text', '查看纯文本')
    }
    letter.append(toggle, frame)
  }
  letter.append(body)
  if (mail.files?.length) {
    const attachments = node('div', 'files')
    for (const file of mail.files) {
      const href = safeUrl(file.url)
      if (!href) continue
      const a = node('a', '', firstLine(file.name) + ' · ' + size(file.size))
      a.prepend(icon('clip'))
      a.href = href
      a.download = ''
      attachments.append(a)
    }
    letter.append(attachments)
  }
}

async function confirmSubmitted(mail, button) {
  if (!confirm(t('Have you verified that your provider accepted this message? This updates the record only and will not resend the message.',
    '已向服务商核实这封邮件已被接受？此操作只更新记录，不会重新发送。'))) return
  button.disabled = true
  try {
    await api(detailPath(mail.id), { confirmedSent: true })
    const item = lastList?.items.find(item => item.id === mail.id)
    if (item) {
      item.status = 'sent'
      const source = [...$('messages').children].find(el => el.dataset.id === mail.id)
      source?.replaceChildren(...row(item).childNodes)
      if (selected === mail && source) await openMail(mail.id, source)
    }
    notify(t('Marked as submitted', '已标记为已提交'))
  } catch (error) {
    button.disabled = false
    notify(error.message)
  }
}

function updateReadButton(value) {
  $('toggleRead').disabled = false
  $('toggleRead').replaceChildren(icon(value ? 'read' : 'mail'), value ? t('Mark as read', '标为已读') : t('Mark as unread', '标为未读'))
}

async function markRead(unreadValue) {
  const message = selected
  const source = $('messages').querySelector('[aria-current]')
  $('toggleRead').disabled = true
  try {
    await api(detailPath(message.id), { unread: unreadValue })
    if (!source?.isConnected) return
    if (source.classList.contains('unread') !== !!unreadValue) renderUnread(unread + (unreadValue ? 1 : -1))
    source.classList.toggle('unread', !!unreadValue)
    message.unread = unreadValue
    const item = lastList?.items.find(item => item.id === message.id)
    if (item) item.unread = unreadValue
    source.querySelector('.read-status').textContent = readStatus(message)
  } catch (error) {
    notify(error.message)
  } finally {
    if (selected === message) updateReadButton(message.unread)
  }
}

async function openMail(id, source) {
  const token = ++detailRequest
  selected = null
  $('messages').querySelector('[aria-current]')?.removeAttribute('aria-current')
  source.setAttribute('aria-current', 'true')
  $('workspace').classList.add('reading')
  $('tools').hidden = true
  $('letter').replaceChildren(node('p', 'loading', t('Opening message…', '正在打开邮件…')))
  if (narrow.matches) $('back').focus()
  try {
    const message = await api(detailPath(id))
    if (token !== detailRequest) return
    selected = message
    showLetter(message)
    if (message.unread && !message.trashed && !message.contentUnavailable && message.folder === 'inbox') markRead(0)
  } catch (error) {
    if (token === detailRequest) {
      $('letter').replaceChildren(empty('alert', t('Could not open message', '无法打开邮件'), error.message, t('Retry', '重试'), () => openMail(id, source)))
    }
  }
}

$('toggleRead').onclick = () => markRead(selected.unread ? 0 : 1)
$('move').onclick = async () => {
  const message = selected
  const token = detailRequest
  $('move').disabled = true
  try {
    await api(detailPath(message.id), { trashed: message.trashed ? 0 : 1 })
    notify(message.trashed ? t('Message restored', '邮件已还原') : t('Moved to trash', '邮件已移到回收站'))
    if (token === detailRequest) return loadList(page)
    if (!lastList || message.trashed !== Number(folder === 'trash')) return
    const source = [...$('messages').children].find(el => el.dataset.id === message.id)
    if (source) {
      if (message.folder === 'inbox' && source.classList.contains('unread'))
        renderUnread(unread + (message.trashed ? 1 : -1))
      source.remove()
      lastList.items = lastList.items.filter(item => item.id !== message.id)
      if (!lastList.items.length) await loadList(page)
    }
  } catch (error) {
    if (selected === message) $('move').disabled = false
    notify(error.message)
  }
}

let lastAttempt
let replyId
let forwardId
let forwardSource
let replyAll = false
let attached = []
let sending = false
const draft = $('draft')
const compose = $('compose')

function hasDraft() {
  return !!($('to').value || $('subject').value || $('body').value || attached.length)
}

function resetDraft() {
  draft.reset()
  attached = []
  lastAttempt = null
  replyId = null
  forwardId = null
  forwardSource = null
  replyAll = false
  $('composeTitle').textContent = t('Compose', '写信')
  $('recipientList').open = false
  updateRecipients()
  $('fileList').replaceChildren()
  $('sendError').textContent = ''
  $('write').replaceChildren(icon('compose'), t('Compose', '写信'))
  $('write').disabled = !mailboxes.length
  resetSender($('from'))
}

function sendHint() {
  const address = $('from').value
  const provider = activeMailbox(address)?.send
  const hints = {
    off: '',
    verified_only: t('This domain can only send to verified Cloudflare addresses.', '此域名当前仅能发往已配置的 Cloudflare 验证地址。'),
  }
  let hint = hints[provider] || ''
  if (!provider) {
    if (pausedMailbox(address)) {
      hint = replyId ? t('This mailbox is paused. Resume it before replying.', '回复地址已暂停，请恢复该邮箱后再发送。') : t('This mailbox is paused. Resume it or choose another sender.', '发件地址已暂停，请选择其他地址或恢复该邮箱。')
    } else {
      hint = replyId ? t('Cannot confirm the reply address. Keep this draft and open the original message in a new tab.', '无法确认回复地址。请保留草稿，在新标签页打开原邮件后重新回复。') : t('Choose an active sender.', '请选择可用的发件地址。')
    }
  }
  const sourceUnavailable = forwardSource && !activeMailbox(forwardSource)
  if (sourceUnavailable) hint = t('Resume the original mailbox ' + forwardSource + ' before forwarding. Your draft is preserved.',
    '请先恢复原发件邮箱 ' + forwardSource + ' 再转发。当前草稿已保留。')
  $('sendHint').textContent = hint
  $('send').disabled = sending || !!sourceUnavailable || !provider || provider === 'off'
  $('draftSetup').hidden = !!sourceUnavailable || provider !== 'off'
}

$('configureSender').onclick = () => {
  const address = $('from').value
  if (busy || !activeMailbox(address)) return
  domains()
  openSetup(address)
}

function editMail(source, forward = false) {
  if (source && (source.contentUnavailable || !activeMailbox(source.mailbox))) return
  if (!hasDraft() && !mailboxes.length) return manage()
  if (source && hasDraft() && source.id !== (forward ? forwardId : replyId)) {
    if (!confirm(t(forward ? 'Discard the current draft and forward this message?' : 'Discard the current draft and reply?',
      '丢弃当前草稿并' + (forward ? '转发' : '回复') + '这封邮件？'))) return
    resetDraft()
  }
  if (!hasDraft()) {
    resetDraft()
    $('from').value = source?.mailbox || activeMailbox($('mailbox').value)?.address || mailboxes[0].address
    if (source) {
      const fields = messageDraft(source, forward, locale)
      replyAll = !forward && source.folder === 'sent'
      replyId = fields.replyId
      forwardId = fields.forwardId
      if (forward) forwardSource = source.mailbox
      $('composeTitle').textContent = fields.title
      $('to').value = fields.to
      $('subject').value = fields.subject
      $('body').value = fields.text
      $('body').setSelectionRange(0, 0)
      attached = fields.files
      fileList()
      updateRecipients()
    }
  }
  $('from').disabled = !!replyId
  sendHint()
  compose.showModal()
  $($('to').value ? 'body' : 'to').focus()
}

$('write').onclick = () => editMail()
$('reply').onclick = () => editMail(selected)
$('forwardMail').onclick = () => editMail(selected, true)
$('from').onchange = sendHint
function updateRecipients() {
  const recipients = $('to').value.split(',').map(value => value.trim()).filter(Boolean)
  const list = $('recipientList')
  list.hidden = recipients.length < 2
  list.querySelector('summary').textContent = t('Review recipients (' + recipients.length + ')', '核对收件人（' + recipients.length + ' 位）')
  list.querySelector('p').textContent = recipients.join('\n')
}
$('to').oninput = () => {
  if (/[，;；]/.test($('to').value)) $('to').value = $('to').value.replace(/[，;；]/g, ',')
  updateRecipients()
}
$('minimize').onclick = () => compose.close()
compose.oncancel = event => { if (sending) event.preventDefault() }
compose.onclose = () => {
  if (hasDraft()) {
    $('write').replaceChildren(icon('compose'), t('Resume draft', '继续写信'))
    notify(t('Draft minimized. It is only saved in this tab.', '草稿已收起，仅保留在当前页面。'))
  }
}
$('discard').onclick = () => {
  if (hasDraft() && !confirm(t('Discard this unsent draft?', '丢弃这封未发送的草稿？'))) return
  resetDraft()
  compose.close()
}
window.addEventListener('beforeunload', event => {
  if (!hasDraft()) return
  event.preventDefault()
  event.returnValue = true
})

draft.oninput = () => { $('sendError').textContent = '' }

function fileList() {
  $('sendError').textContent = ''
  $('fileList').replaceChildren(...attached.map((file, index) => {
    const button = node('button', '', firstLine(file.name) + ' · ' + size(file.size))
    button.type = 'button'
    button.title = t('Remove attachment', '移除附件')
    button.setAttribute('aria-label', t('Remove attachment ', '移除附件 ') + firstLine(file.name))
    button.append(icon('close'))
    button.onclick = () => {
      attached.splice(index, 1)
      fileList()
    }
    return button
  }))
}

$('attach').onclick = () => $('files').click()
$('files').onchange = () => {
  const next = attached.concat(Array.from($('files').files))
  $('files').value = ''
  if (next.length > 10 || next.reduce((sum, file) => sum + file.size, 0) > 5 * 1024 * 1024) {
    $('sendError').textContent = t('Files not added. Attach up to 10 files, 5 MiB in total.', '未添加新附件。最多 10 个附件，总大小不能超过 5 MiB。')
    return
  }
  attached = next
  fileList()
}

draft.onsubmit = async event => {
  event.preventDefault()
  sendHint()
  if ($('send').disabled) return
  if ($('to').value.split(',').length > 10) {
    $('sendError').textContent = t('You can send to up to 10 recipients.', '每封邮件最多 10 位收件人。')
    return
  }
  if ($('body').value.length > $('body').maxLength) {
    $('sendError').textContent = t('Shorten the message to 200,000 characters, including forwarded text.', '正文含转发内容最多 20 万字，请删减后发送。')
    return
  }
  const form = new FormData(draft)
  form.set('from', $('from').value)
  if (replyId) form.set('replyId', replyId)
  if (forwardId) form.set('forwardId', forwardId)
  for (const file of attached) {
    if (file.originalIndex != null) form.append('forwardFiles', file.originalIndex)
  }
  // Preserve the idempotency key when retrying the same payload after a disconnect.
  const fields = JSON.stringify([...form])
  if (lastAttempt?.fields !== fields || lastAttempt.files.length !== attached.length ||
      attached.some((file, i) => file !== lastAttempt.files[i])) {
    lastAttempt = { fields, files: [...attached], id: crypto.randomUUID() }
  }
  form.set('id', lastAttempt.id)
  for (const file of attached) if (file.originalIndex == null) form.append('files', file)

  sending = true
  $('sendError').textContent = ''
  $('send').replaceChildren(icon('send'), t('Sending…', '发送中…'))
  for (const el of draft.elements) el.disabled = true
  try {
    const response = await api('send', form)
    if (response.status !== 'sent') throw new Error(t('Check Sent first to avoid sending a duplicate.', '请先检查发送记录，避免重复发送。'))
    resetDraft()
    compose.close()
    notify(t('Submitted for delivery', '已提交发送'))
    if (folder === 'sent') loadList()
  } catch (error) {
    $('sendError').textContent = error.message
  } finally {
    sending = false
    for (const el of draft.elements) el.disabled = false
    $('from').disabled = !!replyId
    $('send').replaceChildren(icon('send'), t('Send', '发送'))
    sendHint()
  }
}

async function config() {
  const data = await api('config')
  mailboxes = data.mailboxes
  archived = data.archived || []
  auto = data.auto || {}
  $('settingsUser').textContent = $('user').textContent = $('user').title = data.user
  mailboxOptions()
}

function mailboxOptions() {
  for (const select of [$('mailbox'), $('from')]) {
    const saved = select.value
    select.replaceChildren(...mailboxes.map(box => new Option(box.address, box.address)))
    if (select === $('mailbox')) {
      select.prepend(new Option(t('All mailboxes', '全部邮箱'), ''))
      if (archived.length) {
        const group = node('optgroup')
        group.label = t('Paused · Read only', '已暂停 · 仅查看历史')
        group.append(...archived.map(box => new Option(box.address + t(' (paused)', '（已暂停）'), box.address)))
        select.append(group)
      }
    } else if (hasDraft() && !activeMailbox(saved)) {
      // Never silently switch a draft to the first active sender.
      if (saved) {
        const label = pausedMailbox(saved) ? t(' (paused)', '（已暂停）') : t(' (unavailable)', '（不可用）')
        const unavailable = new Option(saved + label, saved)
        unavailable.disabled = true
        select.append(unavailable)
      }
      select.value = saved
      continue
    }
    if (Array.from(select.options).some(option => option.value === saved)) select.value = saved
  }
  $('mailbox').title = $('mailbox').value
  $('mailbox').disabled = !mailboxes.length && !archived.length
  $('write').disabled = !mailboxes.length && !hasDraft()
  $('manage').disabled = false
  if (compose.open) sendHint()
}

function refreshLanguage() {
  dateFormats()
  $('toast').hidden = true
  $('folder').textContent = folders()[folder]
  renderUnread(unread)
  if (!$('manage').disabled) mailboxOptions()
  $('write').replaceChildren(icon('compose'), hasDraft() ? t('Resume draft', '继续写信') : t('Compose', '写信'))
  $('composeTitle').textContent = forwardId ? t('Forward message', '转发邮件')
    : replyAll ? t('Reply all', '回复全部') : replyId ? t('Reply', '回复邮件') : t('Compose', '写信')
  $('send').replaceChildren(icon('send'), t('Send', '发送'))
  updateRecipients()
  fileList()
  sendHint()
  if (!lastList) {
    if (!$('refresh').disabled) init()
    return
  }
  const list = $('messages')
  const { items, q } = lastList
  if (!items.length) list.replaceChildren(emptyList(q))
  else {
    const byId = new Map(items.map(item => [item.id, item]))
    for (const prev of [...list.children]) {
      const item = byId.get(prev.dataset.id)
      if (!item) continue
      prev.replaceChildren(...row(item).childNodes)
    }
  }
  $('page').textContent = t('Page ' + page, '第 ' + page + ' 页')
  if (selected && !$('tools').hidden) {
    const scroll = $('letter').scrollTop
    showLetter(selected)
    $('letter').scrollTop = scroll
  } else if (!$('workspace').classList.contains('reading')) closeLetter()
}

const dnsRows = new Map()

function renderDns(row, result) {
  const dnsLabels = {
    mx: t('Inbound MX', '收信 MX'), dkim: 'DKIM', spf: 'SPF',
    returnMx: t('Bounce MX', '退信 MX'), rsend: t('rsend alias', 'rsend 别名'),
  }
  const sending = Array.isArray(result.requiredSending) ? result.requiredSending : ['dkim', 'spf', 'returnMx', 'rsend']
  const keys = ['mx', ...sending]
  const sources = keys.map(key => result.sources?.[key])
  const matches = key => result[key] && result.sources?.[key] !== 'conflict'
  const items = keys.map(key => {
    const label = dnsLabels[key]
    const source = result.sources?.[key]
    if (source === 'conflict') return node('span', 'missing', label + t(' differs from Resend', ' 与 Resend 不符'))
    if (result[key]) return node('span', 'ok', label + ' ✓')
    if (source === 'configured') return node('span', 'configured', label + t(' configured', ' 已配置'))
    if (source === 'error') return node('span', 'error', label + t(' lookup failed', ' 查询失败'))
    return node('span', 'missing', label + t(' unmatched', ' 未匹配'))
  })
  const passed = keys.filter(matches).length
  const time = new Date().toLocaleTimeString(locale, { hour12: false })
  const google = sources.filter(s => s === 'google').length
  const info = [t('Checked at ' + time, time + ' 已检查'), t('Public DNS ', '公开解析 ') + passed + '/' + keys.length]
  info.push(result.resendCheck === 'matched' ? t('Checked against Resend', '已对照 Resend 当前值') : t('Format only', '仅检查格式'))
  if (google) info.push(t('Confirmed by Google DNS · ' + google, 'Google DNS 复核通过 ' + google + ' 项'))
  items.push(node('span', 'dns-note', info.join(' · ')))
  if (sources.includes('conflict'))
    items.push(node('span', 'dns-note missing', t('Open the Send tab to compare existing records with Resend’s requirements, or check each record under Troubleshoot.', '请在「发信」预览旧记录与 Resend 当前要求，或按「手动排查」逐项核对。')))
  if (result.resendCheck === 'unavailable')
    items.push(node('span', 'dns-note', t('Could not check Resend’s current values. Records in the right format may still conflict.', '本次未能核对 Resend 当前记录，格式符合也可能存在冲突。')))
  if (sources.includes('configured'))
    items.push(node('span', 'dns-note', t('Records marked “configured” exist in Cloudflare and are awaiting public DNS confirmation.', '标为「已配置」的记录在 Cloudflare 后台存在，公开解析尚未确认。')))
  if (result.zoneUnavailable)
    items.push(node('span', 'dns-note', t('Could not read Cloudflare settings. Check again later.', '本次无法读取 Cloudflare 后台，请稍后复查。')))
  row.box.replaceChildren(...items)
  row.sendingReady = result.resendCheck === 'matched' && sending.length > 0 && sending.every(matches)
}

function syncSetupDns(domain, row) {
  if (!setup.open || domainOf(editing) !== domain) return
  const target = $('setupDns')
  target.replaceChildren(...Array.from(row.box.childNodes, n => n.cloneNode(true)))
  $('checkSetupDns').disabled = busy || row.pending
  updateSendingNotice()
}

async function dns(domain, row, compare = false) {
  if (row.pending && (!compare || row.compare)) {
    syncSetupDns(domain, row)
    return
  }
  // A setup check supersedes an in-flight list check, even on the same row.
  row.compare = compare
  row.pending = true
  row.sendingReady = false
  row.box.textContent = compare ? t('Checking DNS against Resend…', '正在检查 DNS 并核对 Resend 记录…') : t('Checking DNS…', '正在检查 DNS…')
  syncSetupDns(domain, row)
  const request = row.request = api('dns?domain=' + encodeURIComponent(domain) + (compare ? '&compare=1' : ''))
  try {
    const result = await request
    if (request === row.request) renderDns(row, result)
  } catch (error) {
    if (request === row.request) row.box.textContent = error.message
  } finally {
    if (request === row.request) {
      row.pending = false
      if (dnsRows.get(domain) === row) syncSetupDns(domain, row)
    }
  }
}

const settings = $('settings')
const setup = $('setup')
let editing = ''
let pane = ''
let busy = false
let dnsPass = 0

const domainOf = address => address.split('@')[1]

function summary(box) {
  const routeLabels = { exact: t('Exact route', '已配置精确路由'), catch_all: t('Catch-all route', '已配置兜底路由') }
  const sendLabels = {
    off: t('Sending not set up', '未配置发信'),
    verified_only: t('Verified recipients only', '仅发往验证地址'),
    resend: t('Resend key saved', '已配置 Resend 密钥'),
  }
  return [routeLabels[box.routing] || t('Receiving unchecked', '收信待检查'),
    sendLabels[box.send] || t('Sending unchecked', '发信待检查'),
    box.forwarding === null ? t('Forwarding status unavailable', '转发状态暂不可用') :
      box.forwarding && t('Forwarding on', '已设置转发')].filter(Boolean).join(' · ')
}

function action(label, target, handler, style = '') {
  const button = node('button', style, label)
  button.setAttribute('aria-label', label + ' ' + target)
  button.disabled = busy
  button.onclick = handler
  return button
}

function mailboxRow(box, paused = false) {
  const row = node('div', 'mailbox-row')
  const info = node('div')
  const { address } = box
  info.append(node('p', '', address))
  row.append(info)
  const actions = node('div', 'mailbox-actions')
  if (paused) {
    info.append(node('small', '', box.forwarding === null ? t('Forwarding status unavailable', '转发状态暂不可用') :
      box.forwarding ? t('Still forwarding', '仍按原设置转发') : t('New mail rejected while paused', '暂停期间拒收新邮件')))
    actions.append(action(t('Resume', '恢复使用'), address, () => changeMailbox({ address }, 'restore'), 'configure'))
  } else {
    info.append(node('small', '', summary(box)))
    actions.append(action(t('Mail setup', '配置收发'), address, () => openSetup(address), 'configure'))
  }
  actions.append(action(t('Forwarding', '转发'), address, () => openSetup(address, 'forwarding')))
  if (!paused) actions.append(action(t('Pause', '暂停'), address, () => pauseMailbox(box)))
  row.append(actions)
  return row
}

function byDomain(boxes) {
  const groups = new Map()
  for (const box of boxes) {
    const domain = domainOf(box.address)
    if (!groups.has(domain)) groups.set(domain, [])
    groups.get(domain).push(box)
  }
  return groups
}

async function domains() {
  const pass = ++dnsPass
  const groups = byDomain(mailboxes)
  $('domains').replaceChildren()
  dnsRows.clear()
  for (const [domain, boxes] of groups) {
    const section = node('section', 'domain')
    const header = node('div', 'domain-heading')
    header.append(node('h3', '', domain),
      action(t('Manage domain', '管理域名'), domain, () => openRemoval(domain, boxes)))
    const results = node('div', 'dns', t('Checking DNS…', '正在检查 DNS…'))
    section.append(header, results, ...boxes.map(box => mailboxRow(box)))
    $('domains').append(section)
    dnsRows.set(domain, { box: results })
  }
  if (!groups.size) $('domains').append(node('p', 'hint', t('No active mailboxes.', '暂无使用中的邮箱。')))
  $('archived').hidden = !archived.length
  $('archivedList').replaceChildren()
  for (const [domain, boxes] of byDomain(archived)) {
    const header = node('div', 'domain-heading')
    header.append(node('b', '', domain))
    if (!groups.has(domain)) {
      if (boxes.every(box => box.released)) header.append(node('small', '', t('Resend domain released', 'Resend 已清理')))
      else header.append(action(t('Free Resend slot', '释放 Resend 名额'), domain, () => openRemoval(domain, []), 'remove'))
    }
    $('archivedList').append(header, ...boxes.map(box => mailboxRow(box, true)))
    if (!groups.has(domain)) $('archivedList').append(sendingBackup(domain))
  }

  $('recheck').disabled = true
  for (const [domain, row] of dnsRows) {
    if (pass !== dnsPass || !settings.open) return
    if (!row.request) await dns(domain, row)
  }
  if (pass === dnsPass) $('recheck').disabled = !groups.size
}

function lockControls(value) {
  busy = value
  for (const control of document.querySelectorAll(
    '#addMailbox button, #address, .domain button, #setupPanel button, #setupPanel input, #setupPanel select'
  )) control.disabled = value
  if (setup.open && dnsRows.get(domainOf(editing))?.pending) $('checkSetupDns').disabled = true
  if (setup.open) updateSetupButton()
}

function feedback(message = '', error = '') {
  $(setup.open ? 'setupFeedback' : 'mailboxFeedback').textContent = message
  $(setup.open ? 'setupError' : 'addError').textContent = error
  if (setup.open) $('setupPanel').scrollTop = 0
  else if (settings.open) settings.querySelector('.panel').scrollTop = 0
  else if (message || error) notify([message, error].filter(Boolean).join(' '))
}

function manage() {
  settings.showModal()
  if (!busy) feedback()
  domains()
}
$('manage').onclick = manage
$('closeSettings').onclick = () => settings.close()
$('recheck').onclick = domains

function pauseMailbox({ address, forwarding }) {
  const incoming = forwarding === null ? t('Forwarding status is unknown. Any existing forwarding rule will remain active.', '未能确认转发状态，已有的独立转发会继续。') :
    forwarding ? t('New messages will still be forwarded.', '新邮件仍按原设置转发。') : t('New messages will be rejected.', '新邮件将被拒收。')
  if (!confirm(t('Pause ' + address + '?\n\nThis mailbox will stop saving new mail and sending messages. ',
    '暂停 ' + address + '？\n\n本站将停止保存新邮件，也不能再用此地址发信。') + incoming +
    t('\n\nExisting messages, attachments and settings will be kept. You can resume at any time. Pausing keeps your Resend domain slot in use.',
      '\n\n保留历史邮件、附件和收发配置，可随时恢复使用。暂停不会释放 Resend 域名名额。'))) return
  changeMailbox({ address }, 'pause')
}

function downloadJson(filename, data) {
  const link = node('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  link.download = filename + '.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}

function backupStatus(createdAt) {
  const date = new Date(createdAt).toLocaleString(locale)
  return t('Requested download of the backup from ' + date + '.', '已请求下载 ' + date + ' 的备份。')
}

function sendingBackup(domain) {
  const box = node('div', 'sending-backup')
  const status = node('p', 'hint')
  status.setAttribute('role', 'status')
  const button = action(t('Download latest sending DNS backup', '下载最近的发信 DNS 备份'), domain, async () => {
    button.disabled = true
    status.textContent = t('Loading backup…', '正在读取备份…')
    try {
      const backup = await api('setup/sending-backup', { domain })
      const dialog = box.closest('dialog')
      if (!box.isConnected || !dialog?.open || (dialog === setup && domainOf(editing) !== domain)) return
      if (backup.domain !== domain || !backup.createdAt || !Array.isArray(backup.rows))
        throw new Error(t('Could not verify the backup. Reopen this dialog and try again.', '无法确认备份内容，请重新打开后再试。'))
      downloadJson(domain + '-sending-dns-' + backup.createdAt, backup)
      status.textContent = backupStatus(backup.createdAt)
    } catch (error) {
      status.textContent = error.message
    } finally {
      button.disabled = busy
    }
  }, 'configure')
  box.append(button, status)
  return box
}

function renderDnsPlan(container, { domain, rows }, mode) {
  const dnsActions = {
    add: t('Add', '新增'), replace: t('Replace', '替换'), keep: t('Keep', '保留'),
    delete: t('Delete', '删除'), skip: t('Skip', '跳过'), blocked: t('Conflict', '冲突'),
  }
  const actions = mode === 'cleanup' ? ['delete', 'keep', 'skip', 'blocked'] : ['replace', 'add', 'keep', 'skip', 'blocked']
  if (!Array.isArray(rows) || !rows.every(r => actions.includes(r.action) &&
      typeof r.name === 'string' && r.name.endsWith('.' + domain) && typeof r.type === 'string'))
    throw new Error(t('The sending DNS preview is incomplete. Check again.', '发信记录预览不完整，请重新检查。'))
  const createdAt = Date.now()
  const list = node('ul', 'dns-plan')
  for (const { name, type, action, before, after, reason } of rows) {
    const entry = node('li', action)
    const heading = node('div')
    heading.append(node('b', '', dnsActions[action]), node('strong', '', type + ' ' + name))
    entry.append(heading)
    for (const [label, value] of [[t('Current', '当前'), before], [t('Target', '目标'), after !== before ? after : '']]) {
      if (!value) continue
      const line = node('p')
      line.append(node('span', '', label), node('code', '', value))
      entry.append(line)
    }
    if (reason) entry.append(node('p', 'hint', reason))
    list.append(entry)
  }
  const counts = actions.map(key => {
    const count = rows.filter(r => r.action === key).length
    return count ? dnsActions[key] + ' ' + count + t('', ' 项') : ''
  }).filter(Boolean)
  const summary = node('p', 'dns-summary', counts.join(' · '))
  summary.setAttribute('role', 'status')
  const save = node('button', 'configure', t('Download preview', '下载预览清单'))
  save.onclick = () => downloadJson(domain + '-sending-dns-preview-' + createdAt, { domain, mode, createdAt, rows })
  container.replaceChildren(summary, list, save)
}

const removalDialog = $('removeDomain')
let removal
let releaseExpiry

function openRemoval(domain, boxes) {
  if (busy) return
  removal = { domain, addresses: boxes.map(box => box.address).sort() }
  $('removalTitle').textContent = boxes.length ? t('Manage domain', '管理域名') : t('Free Resend slot', '释放 Resend 名额')
  $('removalDomain').textContent = $('releaseName').textContent = domain
  $('removalScope').textContent = boxes.length
    ? t('Pausing stops sending and saving new mail for ' + boxes.length + (boxes.length === 1 ? ' active mailbox' : ' active mailboxes') + ' on this domain. You can resume each mailbox separately.',
      '暂停后，该域名下正在使用的 ' + boxes.length + ' 个邮箱将停止保存新邮件和发信。可逐个恢复使用。')
    : t('All mailboxes on this domain are paused. You can now review and remove the sending domain from Resend.', '该域名下的邮箱已全部暂停。可以单独检查并删除 Resend 发信域名。')
  $('releaseLabel').textContent = boxes.length
    ? t('Also remove the domain from Resend to free a slot', '同时删除 Resend 域名，释放名额')
    : t('Remove the domain from Resend to free a slot', '删除 Resend 域名，释放名额')
  $('releaseOption').hidden = !auto.cloudflare || !auto.resend
  $('releaseResend').checked = false
  $('cleanupDns').checked = false
  previewRelease()
  removalDialog.showModal()
  removalDialog.querySelector('.panel').scrollTop = 0
}

function updateRemoval() {
  const button = $('confirmRemoval')
  const { domain, addresses, plan, cleanupDns } = removal
  const release = $('releaseResend').checked
  const typed = $('releaseDomain').value.trim().toLowerCase()
  $('releaseHint').textContent = typed && typed !== domain ? t('The domain does not match.', '输入的域名不匹配。') : ''
  button.disabled = busy || (release ? !plan || typed !== domain || cleanupDns !== $('cleanupDns').checked : !addresses.length)
  button.classList.toggle('destructive', release)
  if (release && plan) {
    const remove = addresses.length ? t('Pause and remove ', '暂停并删除 ') : t('Remove ', '删除 ')
    button.textContent = plan.found || cleanupDns
      ? remove + (cleanupDns ? t('Resend domain and sending DNS', 'Resend 域名及发信 DNS') : t('Resend domain', 'Resend 域名'))
      : addresses.length ? t('Pause and clear local sending settings', '暂停并清除本地发信配置') : t('Clear local sending settings', '清除本地发信配置')
  } else {
    button.textContent = addresses.length && !release ? t('Pause all mailboxes', '暂停全部邮箱') : t('Free Resend slot', '释放 Resend 名额')
  }
}

async function previewRelease() {
  // Discard responses from a previous checkbox selection or a closed dialog.
  clearTimeout(releaseExpiry)
  const { domain, addresses } = removal
  if (!$('releaseResend').checked) $('cleanupDns').checked = false
  const cleanupDns = $('cleanupDns').checked
  const current = removal = { domain, addresses, cleanupDns }
  $('releaseDomain').value = $('releaseError').textContent = ''
  $('releasePreview').hidden = true
  $('cleanupOption').hidden = !cleanupDns
  $('cleanupPreview').hidden = true
  $('cleanupRows').replaceChildren()
  updateRemoval()
  const status = $('releaseStatus')
  if ($('releaseOption').hidden) {
    status.textContent = t('To free a slot, save admin credentials for Cloudflare and Resend. You can also review domains in Resend under Domains.', '释放名额需要 Cloudflare 和 Resend 的长期管理授权。请在 Resend 的 Domains 页面手动核对。')
    return
  }
  if (!$('releaseResend').checked) {
    status.textContent = t('Select this option to preview changes. Leaving it off keeps your Resend settings and DNS records. The domain will still count toward your limit.', '勾选后先检查。未勾选时保留 Resend 配置和 DNS，已添加的域名仍会占用名额。')
    return
  }
  status.textContent = t('Checking the Resend domain and mailbox list. Nothing has been deleted…', '正在核对 Resend 域名和邮箱列表，尚未执行删除…')
  try {
    const plan = await api('mailboxes/resend-preview', cleanupDns ? { domain, cleanupDns } : { domain })
    if (current !== removal || !removalDialog.open) return
    if (plan.domain !== domain || typeof plan.found !== 'boolean' || !plan.fingerprint ||
        !Array.isArray(plan.addresses) || plan.addresses.length !== addresses.length ||
        plan.addresses.sort().some((address, i) => address !== addresses[i]))
      throw new Error(t('The domain or mailbox list changed. Refresh the page and try again.', '域名或邮箱列表不一致，请刷新页面后重试。'))
    status.textContent = ''
    $('cleanupOption').hidden = !plan.found && !cleanupDns
    $('releaseConfirm').hidden = false
    if (cleanupDns) {
      renderDnsPlan($('cleanupRows'), plan, 'cleanup')
      const canDelete = plan.found && plan.rows.some(row => row.action === 'delete') &&
        !plan.rows.some(row => row.action === 'blocked')
      $('cleanupRisk').hidden = !canDelete
      $('cleanupNote').textContent = canDelete
        ? t('Records are backed up before cleanup. Those marked “Keep” or “Skip” will remain.', '清理前自动备份。标为「保留」或「跳过」的记录不会删除。')
        : t('There are no records that can be removed safely. Clear the DNS cleanup option to free the slot.', '没有可安全清理的记录。请取消勾选「同时清理」后再释放名额。')
      $('cleanupPreview').hidden = false
      $('releaseConfirm').hidden = !canDelete
    }
    $('releaseDomain').setAttribute('aria-describedby', cleanupDns ? 'releaseImpact cleanupRisk cleanupNote releaseHint' : 'releaseImpact releaseHint')
    $('releaseImpact').textContent = plan.found
      ? t('Removing this domain stops all apps in this Resend team from sending mail from it.', '删除后，当前 Resend 团队的所有应用都将无法使用此域名发信。') + (cleanupDns ? '' : t(' Cloudflare DNS records will stay in place.', 'Cloudflare DNS 保留。'))
      : t('This domain is not in your Resend team and does not count toward your limit. Only local sending settings will be cleared.', '当前 Resend 团队没有该域名，未占用名额。仅清除本站的发信配置。')
    $('releasePreview').hidden = false
    if (!$('releaseConfirm').hidden) current.plan = plan
    releaseExpiry = setTimeout(() => {
      if (current !== removal || !removalDialog.open) return
      current.plan = null
      $('releasePreview').hidden = true
      $('releaseDomain').value = ''
      $('releaseError').textContent = t('Preview expired. Clear the option and select it again to recheck.', '预览已过期，请取消勾选后重新检查。')
      updateRemoval()
    }, 10 * 60 * 1000)
    updateRemoval()
  } catch (error) {
    if (current !== removal || !removalDialog.open) return
    status.textContent = ''
    $('releaseError').textContent = error.message + t(' Clear the option and select it again to recheck.', ' 可取消勾选后重新检查。')
  }
}

$('releaseResend').onchange = $('cleanupDns').onchange = previewRelease
$('releaseDomain').oninput = updateRemoval
$('closeRemoval').onclick = $('cancelRemoval').onclick = () => removalDialog.close()
removalDialog.onclose = () => {
  if (removalDialog.open) return
  clearTimeout(releaseExpiry)
  removal = null
  $('releaseResend').checked = false
  $('cleanupDns').checked = false
  $('releaseDomain').value = ''
  $('releasePreview').hidden = true
}
$('confirmRemoval').onclick = () => {
  updateRemoval()
  if ($('confirmRemoval').disabled) return
  const payload = { domain: removal.domain }
  if ($('releaseResend').checked) {
    payload.releaseResend = { domain: $('releaseDomain').value.trim().toLowerCase(), fingerprint: removal.plan.fingerprint }
    if (removal.cleanupDns) payload.releaseResend.cleanupDns = true
  }
  removalDialog.close()
  changeMailbox(payload, 'pause')
}

async function changeMailbox(payload, operation) {
  if (busy) return
  const pausing = operation === 'pause'
  const progress = pausing ? t('Pausing…', '正在暂停…') : operation === 'restore' ? t('Resuming…', '正在恢复…') : t('Adding…', '正在添加…')
  const completed = pausing ? t('Paused', '已暂停') : operation === 'restore' ? t('Resumed', '已恢复') : t('Added', '已添加')
  lockControls(true)
  feedback(payload.releaseResend ? t('Checking and clearing Resend settings…', '正在核对并清除 Resend 发信配置…') : progress)
  let result = ''
  try {
    const response = await api(pausing ? 'mailboxes/remove' : 'mailboxes', payload)
    const target = payload.address || t('all mailboxes on ' + payload.domain, payload.domain + ' 下的全部邮箱')
    result = payload.releaseResend ? response.message : completed + ' ' + target +
      (pausing ? t('. Previous mail is preserved.', '，历史邮件已保留。') : t('. Check your mail settings.', '，请检查收发设置。'))
    if (operation === 'add') $('address').value = ''
    await config()
    domains()
    loadList()
    if (response.dnsCleanupFailed) feedback('', result)
    else feedback(result)
    if (!pausing && settings.open && activeMailbox(payload.address)) {
      lockControls(false)
      openSetup(payload.address)
    }
  } catch (error) {
    feedback(result, (result ? t('Could not update the list. Refresh the page. ', '列表更新失败，请刷新页面。') : '') + error.message)
  } finally {
    lockControls(false)
  }
}

$('addMailbox').onsubmit = event => {
  event.preventDefault()
  changeMailbox({ address: $('address').value.trim().toLowerCase() }, 'add')
}

const paneButtons = document.querySelectorAll('[data-pane]')
const routeHints = () => ({
  exact: t('Reuse any rule that already sends this address to g60-mail. Otherwise, try to create an exact rule for this address.', '若当前地址已有规则指向 g60-mail，则沿用现有规则。否则尝试添加该地址的精确规则。'),
  check: t('Check whether this address routes to g60-mail without changing any settings.', '检查当前地址是否已路由到 g60-mail，保留现有设置。'),
  catch_all: t('Send mail with no exact match to g60-mail. Registered addresses on this domain can share the rule.', '将没有精确规则的邮件交给 g60-mail。已登记的同域地址可共用这一条规则。')
})
const routeButtons = () => ({
  exact: t('Set up exact route', '配置精确路由'),
  check: t('Check incoming route', '检查收信路由'),
  catch_all: t('Set up catch-all route', '配置兜底路由'),
})

let mxPlan
let mxRevision = 0
let mxExpiry

let sendingPlan
let sendingRevision = 0
let sendingExpiry
let verification
let pausedVerification = false
let previewResult = ''

function managedSending() {
  return auto.cloudflare && auto.resend && auto.domains?.includes(domainOf(editing))
}

// A saved Cloudflare token cannot write DNS for a temporary Resend team.
// Reject this combination before Quick setup gets a chance to change routing.
function blockedSendingDns() {
  const write = pane === 'quick' ? activeMailbox(editing)?.send !== 'resend' :
    pane === 'sending' && $('writeDns').checked
  return write && auto.cloudflare && !auto.resend && auto.domains?.includes(domainOf(editing))
}

function updateSendingNotice() {
  const notice = $('sendingNotice')
  if (!setup.open || verification) return
  const missing = activeMailbox(editing)?.send !== 'resend'
  const canFinish = missing && managedSending() && (pausedVerification || dnsRows.get(domainOf(editing))?.sendingReady)
  const quick = pane === 'quick' && !$('replaceMx').checked
  const sending = pane === 'sending' && !$('replaceDns').checked
  const preview = sending && previewResult
  notice.hidden = busy || !(quick || sending) || !(canFinish || preview) ||
    (sending && $('writeDns').checked && preview !== 'add')
  const button = $('applySetup')
  // Keep the action next to its explanation, even on short screens.
  const parent = !notice.hidden && sending ? notice : $('automatic')
  if (button.parentNode !== parent) parent.append(button)
  if (notice.hidden) return
  $('authorizeSending').hidden = !quick
  $('stopWaiting').hidden = true
  if (preview === 'add') {
    $('sendingTitle').textContent = t('Only missing records need to be added', '只缺少部分发信记录，无需覆盖')
    $('sendingDetail').textContent = t('All existing records will be kept.', '仅添加缺失项，已有记录会保留。')
    return
  }
  $('sendingTitle').textContent = preview === 'keep' ? t('All sending records match', '发信记录全部匹配，无需覆盖') :
    pausedVerification ? t('Sending authorization is pending', '发信授权尚未完成') : t('DNS is ready. Finish authorizing sending.', '发信 DNS 已就绪，还差发信授权')
  $('sendingDetail').textContent = missing
    ? t('After verification, the domain key is saved automatically. Receiving and DNS stay unchanged.', '验证通过后自动保存域名专用密钥，不改收信和 DNS。')
    : t('The sending key is saved. You can close this dialog.', '已配置发信密钥，可直接关闭窗口。')
}

function showVerification(seconds) {
  $('setupPanel').classList.add('waiting')
  $('sendingNotice').hidden = false
  $('sendingTitle').textContent = t('Waiting for Resend to verify your domain', '正在等待 Resend 验证发信域名')
  $('sendingDetail').textContent = seconds
    ? t('Checking again in about ' + seconds + ' seconds, for up to 5 minutes. The key will be saved once verified. Closing this dialog stops the checks.',
      '约 ' + seconds + ' 秒后自动复查，最长等待 5 分钟。通过后自动保存密钥，关闭窗口会停止后续检查。')
    : t('Checking verification status. The key will be saved automatically once verified…', '正在复查验证状态。通过后将保存密钥，请稍候…')
  $('authorizeSending').hidden = true
  $('stopWaiting').hidden = !seconds
  $('stopWaiting').disabled = false
}
$('stopWaiting').onclick = () => verification?.abort()

function clearSendingPreview() {
  sendingRevision++
  clearTimeout(sendingExpiry)
  sendingPlan = null
  previewResult = ''
  $('replaceDns').checked = false
  $('writeOption').hidden = false
  $('sendingPreview').hidden = true
  $('sendingDomain').value = ''
  $('sendingRows').replaceChildren()
  $('sendingDetails').open = false
  $('sendingStatus').textContent = $('sendingHint').textContent = $('sendingError').textContent = ''
}

function sendingConfirmation() {
  if (pane !== 'sending' || !setup.open || sendingPlan?.address !== editing ||
      $('replaceDnsOption').hidden || !$('replaceDns').checked || $('replaceMx').checked) return null
  const domain = $('sendingDomain').value.trim().toLowerCase()
  return domain === domainOf(editing) ? { domain, fingerprint: sendingPlan.fingerprint } : null
}

$('replaceDns').onchange = async () => {
  const checked = $('replaceDns').checked
  clearSendingPreview()
  if (pane !== 'sending' || !checked || $('replaceDnsOption').hidden) {
    updateSetupButton()
    return
  }
  $('replaceDns').checked = true
  $('writeOption').hidden = true
  $('setupError').textContent = $('setupFeedback').textContent = ''
  $('sendingStatus').textContent = t('Comparing Cloudflare records with Resend. DNS is unchanged…', '正在对照 Cloudflare 与 Resend，尚未修改 DNS…')
  updateSetupButton()
  const revision = sendingRevision
  const address = editing
  try {
    const plan = await api('setup/sending-preview', { address })
    if (revision !== sendingRevision || !setup.open) return
    if (plan.domain !== domainOf(address) || !plan.fingerprint || !plan.rows?.length)
      throw new Error(t('Could not confirm sending records. Select the option again to preview.', '未能确认当前域名的发信记录，请重新勾选预览。'))
    renderDnsPlan($('sendingRows'), plan, 'replace')
    const mode = previewMode(plan.rows)
    $('sendingStatus').textContent = ''
    $('sendingPreview').hidden = false
    $('sendingRisk').hidden = $('sendingConfirm').hidden = mode !== 'replace'
    $('sendingDetails').open = mode === 'replace' || mode === 'blocked'
    $('sendingDetails').querySelector('summary').textContent = mode === 'keep'
      ? t('View unchanged sending records (' + plan.rows.length + ')', '查看保留的 ' + plan.rows.length + ' 项发信记录')
      : t('View DNS records', '查看 DNS 记录')
    if (mode === 'blocked') $('sendingHint').textContent = t('Some records cannot be replaced automatically. Review the list manually. No changes will be applied.', '存在不能自动覆盖的记录。请按清单手动核对，系统不会写入本次变更。')
    else if (mode === 'replace') sendingPlan = { address, fingerprint: plan.fingerprint }
    else {
      // A matching plan never requires a destructive confirmation.
      previewResult = mode
      $('replaceDns').checked = false
      $('writeOption').hidden = false
      $('writeDns').checked = mode === 'add'
      $('setupPanel').scrollTop = 0
      updateSetupButton()
      return
    }
    sendingExpiry = setTimeout(() => {
      clearSendingPreview()
      $('sendingError').textContent = t('Preview expired. Select the replacement option again.', '预览已过期，请重新勾选覆盖选项。')
      updateSetupButton()
    }, 10 * 60 * 1000)
  } catch (error) {
    if (revision !== sendingRevision || !setup.open) return
    $('sendingStatus').textContent = ''
    $('sendingError').textContent = error.message + t(' Clear the option to exit preview.', ' 取消勾选可退出预览。')
  }
  updateSetupButton()
}

function clearMx() {
  // Ignore late preview and backup responses, including after reopening the same mailbox.
  mxRevision++
  clearTimeout(mxExpiry)
  mxPlan = null
  $('replaceMx').checked = false
  $('mxPreview').hidden = true
  $('mxSpf').open = false
  $('mxDomain').value = ''
  $('mxProgress').textContent = $('mxError').textContent = $('mxBackupStatus').textContent = ''
  $('mxBackup').disabled = busy
  updateSetupButton()
}

function mxConfirmation() {
  const domain = $('mxDomain').value.trim().toLowerCase()
  if (!mxPlan || mxPlan.address !== editing || mxPlan.pane !== pane || domain !== domainOf(editing)) return null
  if ($('mxMigration').hidden || $('mxOption').hidden || !$('replaceMx').checked) return null
  if (pane === 'quick' ? !$('quickConsent').checked :
      pane !== 'routing' || $('routeMode').value !== 'exact' || !$('enableRouting').checked) return null
  return { domain, fingerprint: mxPlan.fingerprint }
}

function updateSetupButton() {
  const replace = $('replaceMx').checked
  const replaceDns = $('replaceDns').checked
  const button = $('applySetup')
  updateSendingNotice()
  button.classList.toggle('overwrite', replace || replaceDns)
  button.disabled = busy || blockedSendingDns() || (replace && !mxConfirmation()) || (replaceDns && !sendingConfirmation())
  if (replaceDns) {
    button.textContent = t('Replace sending DNS and verify', '覆盖发信 DNS 并验证')
    if (sendingPlan) {
      const typed = $('sendingDomain').value.trim().toLowerCase()
      $('sendingHint').textContent = typed && typed !== domainOf(editing) ? t('The domain does not match.', '输入的域名不匹配。') : t('A backup is saved before changes. Download it under Troubleshoot.', '变更前自动备份，可在「手动排查」下载。')
    }
    return
  }
  button.textContent = replace ? (pane === 'quick' ? t('Replace MX and set up mail', '覆盖 MX 并配置收发') : t('Replace MX and set up receiving', '覆盖 MX 并配置收信')) :
    pane === 'quick' ? t('Set up mail', '一键配置收发') : pane === 'routing' ? routeButtons()[$('routeMode').value] :
    $('writeDns').checked ? t('Add missing DNS records and verify sending', '补齐 DNS 并验证发信') : t('Set up and verify sending', '配置并验证发信')
  let hint = ''
  if (replace && mxPlan) {
    const value = $('mxDomain').value.trim().toLowerCase()
    if (value && value !== domainOf(editing)) hint = t('Enter the exact domain of this mailbox.', '请输入与当前邮箱完全一致的域名。')
    else if (pane === 'quick' && !$('quickConsent').checked) hint = t('Approve Quick setup above first.', '请先勾选上方的一键配置授权。')
    else if (pane === 'routing' && !$('enableRouting').checked) hint = t('Allow receiving to be enabled above first.', '请先勾选上方的「允许启用」。')
  }
  $('mxHint').textContent = hint
}

function renderMx(id, records) {
  $(id).replaceChildren(...records.map(record => {
    const row = node('p')
    row.append(node('span', '', t('Priority ', '优先级 ') + record.priority), node('span', '', record.content))
    return row
  }))
}

function failPreview(message) {
  clearMx()
  $('mxError').textContent = message
}

$('replaceMx').onchange = async () => {
  const checked = $('replaceMx').checked
  clearMx()
  if (!checked || $('mxMigration').hidden || $('mxOption').hidden) return
  $('replaceMx').checked = true
  $('setupError').textContent = ''
  $('mxProgress').textContent = t('Reading MX and SPF records. DNS is unchanged…', '正在读取 MX 和 SPF，尚未更改 DNS…')
  updateSetupButton()
  const revision = mxRevision
  const address = editing
  try {
    const result = await api('setup/mx-preview', { address })
    if (revision !== mxRevision || !setup.open) return
    if (result.domain !== domainOf(address) || !result.fingerprint || !result.oldMx?.length || !result.newMx?.length)
      throw new Error(t('Could not confirm the MX records for this domain. Select the option again to preview.', '未能核对该域名的 MX 记录，请重新勾选预览。'))
    renderMx('oldMx', result.oldMx)
    renderMx('newMx', result.newMx)
    $('oldSpf').textContent = result.oldSpf || t('None', '无')
    $('newSpf').textContent = result.newSpf
    $('mxSpfSummary').textContent = !result.oldSpf ? t('Add SPF', '新增 SPF') :
      result.oldSpf === result.newSpf ? t('Keep existing SPF', '保留现有 SPF') : t('Merge existing SPF', '合并现有 SPF')
    $('spfMxNotice').hidden = !/\s[+?~-]?mx(?:[\s/]|$)/i.test(result.oldSpf || '')
    $('mxAddresses').textContent = result.addresses.join(t(', ', '、'))
    $('mxProgress').textContent = ''
    $('mxPreview').hidden = false
    mxPlan = { address, pane, fingerprint: result.fingerprint }
    mxExpiry = setTimeout(() => failPreview(t('Preview expired. Select the replacement option again.', '预览已过期，请重新勾选覆盖选项。')), 10 * 60 * 1000)
    updateSetupButton()
  } catch (error) {
    if (revision === mxRevision && setup.open) failPreview(error.message)
  }
}
$('sendingDomain').oninput = $('mxDomain').oninput = $('quickConsent').onchange = $('enableRouting').onchange = updateSetupButton

$('mxBackup').onclick = async () => {
  const revision = mxRevision
  const address = editing
  const status = $('mxBackupStatus')
  $('mxBackup').disabled = true
  status.textContent = t('Loading the latest backup…', '正在获取最近的备份…')
  try {
    const backup = await api('setup/mx-backup', { address })
    if (revision !== mxRevision || !setup.open) return
    if (backup.domain !== domainOf(address)) throw new Error(t('The backup is for a different domain. Refresh and try again.', '备份与当前域名不符，请刷新后重试。'))
    downloadJson(backup.domain + '-mx-' + backup.createdAt, backup)
    status.textContent = backupStatus(backup.createdAt)
  } catch (error) {
    if (revision === mxRevision) status.textContent = error.message
  } finally {
    if (revision === mxRevision) $('mxBackup').disabled = busy
  }
}

let forwardVersion = 0
let forwardDetail

function resetForwarding() {
  forwardVersion++
  forwardDetail = null
  $('forwardForm').hidden = true
  $('forwardTarget').replaceChildren()
  $('forwardLoading').textContent = $('forwardCheck').textContent = ''
  $('refreshTargets').disabled = busy
}

function updateForwarding() {
  const current = forwardDetail
  if (!current) return
  const enabled = $('forwardEnabled').checked
  const target = $('forwardTarget').value
  const valid = current.targets.includes(target)
  const changed = enabled !== current.enabled || (enabled && target !== current.destination)
  $('forwardDestination').hidden = !enabled
  const impact = $('forwardImpact')
  impact.classList.toggle('warn', current.paused)
  impact.textContent = current.paused
    ? (enabled ? t('Mailbox paused. New mail will be forwarded without saving a local copy.', '邮箱已暂停。只转发新邮件，本站不保存副本。') : t('Mailbox paused. New mail will be rejected when forwarding is off.', '邮箱已暂停，未开启转发时会拒收新邮件。'))
    : (enabled ? t('Keep the original here and forward a copy to the selected address.', '本站保留原件，同时转发一份到指定邮箱。') : t('New mail will only be saved here.', '新邮件只保存在本站。'))
  const check = $('forwardCheck')
  check.className = 'hint'
  if (current.warning || (enabled && !current.targets.length)) {
    check.textContent = current.warning || t('No external addresses are available. Add and verify one in Cloudflare first.', '暂无可用的外部目标。请先到 Cloudflare 添加并验证地址。')
    check.classList.add('warn')
  } else if (!enabled) {
    check.textContent = current.destination ? t('Previous destination · ', '上次设置的目标为 ') + current.destination : ''
  } else if (!target) {
    check.textContent = t('Choose a verified external address.', '请选择已验证的外部邮箱。')
  } else if (!valid) {
    check.textContent = t('This destination is no longer available. Check it again or turn off forwarding.', '当前目标不在可用列表中，请重新核对或关闭转发。')
    check.classList.add('warn')
  } else {
    check.textContent = current.live ? t('Verified by Cloudflare', '已通过 Cloudflare 验证') : t('Listed as verified on this site', '已列入本站的已验证目标')
    check.classList.add('ok')
  }
  const save = $('saveForward')
  save.hidden = !changed
  save.disabled = busy || !changed || (enabled && !valid)
  save.textContent = !enabled ? t('Turn off forwarding', '关闭转发') : current.enabled ? t('Change destination', '更换转发目标') : t('Turn on forwarding', '开启转发')
}

async function loadForwarding() {
  const previous = forwardDetail
  const enabled = $('forwardEnabled').checked
  const target = $('forwardTarget').value
  resetForwarding()
  const version = forwardVersion
  const address = editing
  feedback()
  $('refreshTargets').disabled = true
  $('forwardLoading').textContent = t('Checking forwarding addresses…', '正在核对转发目标…')
  try {
    const current = await api('forwarding', { address })
    if (version !== forwardVersion) return
    if (current.address !== address || !Array.isArray(current.targets)) throw new Error(t('Could not confirm forwarding status. Refresh the destination list.', '未能确认转发状态，请刷新目标。'))
    forwardDetail = current
    const sameRule = previous?.address === address && previous.revision === current.revision
    $('forwardEnabled').checked = sameRule ? enabled : current.enabled
    const select = $('forwardTarget')
    select.add(new Option(t('Choose a verified address', '请选择已验证的邮箱'), ''))
    for (const address of current.targets) select.add(new Option(address, address))
    if (current.destination && !current.targets.includes(current.destination)) {
      const old = new Option(current.destination + t(' (unavailable)', '（暂不可选）'), current.destination)
      old.disabled = true
      select.add(old)
    }
    select.value = sameRule && current.targets.includes(target) ? target : current.destination
    const last = $('lastForward')
    last.textContent = t('No forwarding history', '暂无转发记录')
    if (current.last) {
      const sent = current.last.status === 'sent'
      const uncertain = ['pending', 'unknown'].includes(current.last.status)
      last.replaceChildren(t('Last forwarding attempt · ', '上次转发记录　'), timestamp(current.last.at, true),
        node('strong', sent ? 'forward-ok' : 'error', sent ? t(' · Submitted for forwarding', ' · 已提交转发') :
          uncertain ? t(' · Forwarding unconfirmed. Check the destination inbox.', ' · 转发结果待确认，请核对目标收件箱。') :
            t(' · Forwarding failed', ' · 转发失败')))
    }
    if (current.paused) last.append(t('. Forwarding results are not recorded while paused.', '。暂停期间不记录转发结果。'))
    $('forwardForm').hidden = false
    updateForwarding()
  } catch (error) {
    if (version === forwardVersion) feedback('', error.message)
  } finally {
    if (version === forwardVersion) {
      $('refreshTargets').disabled = false
      $('forwardLoading').textContent = ''
    }
  }
}

$('forwardEnabled').onchange = $('forwardTarget').onchange = () => {
  $('setupFeedback').textContent = $('setupError').textContent = ''
  updateForwarding()
}
$('refreshTargets').onclick = loadForwarding
$('saveForward').onclick = async () => {
  const current = forwardDetail
  if (!current || busy || pane !== 'forwarding' || current.address !== editing || $('saveForward').disabled) return
  const version = forwardVersion
  const { address, revision } = current
  const enabled = $('forwardEnabled').checked
  const destination = $('forwardTarget').value
  const action = enabled
    ? t('Forward new mail from ' + address + ' to ' + destination + '?', '将 ' + address + ' 的新邮件转发到 ' + destination + '？')
    : t('Turn off forwarding for ' + address + '?', '关闭 ' + address + ' 的转发？')
  if (!confirm(action + '\n\n' + $('forwardImpact').textContent)) return
  lockControls(true)
  feedback(t('Saving forwarding settings…', '正在保存转发设置…'))
  let saved = false
  try {
    const result = await api('forwarding', { address, revision, enabled, ...(enabled ? { destination } : {}) })
    saved = true
    if (version === forwardVersion) {
      forwardDetail = { ...current, ...result }
      $('forwardTarget').value = result.destination
    }
    const message = enabled ? t('New mail will be forwarded to ' + result.destination + '.', '已开启转发，新邮件将转发到 ' + result.destination + '。')
      : t('Forwarding is off.', '已关闭转发。')
    await config()
    domains()
    if (version !== forwardVersion) return notify(message)
    const box = activeMailbox(address)
    $('setupState').textContent = box ? summary(box) : t('Mailbox paused', '邮箱已暂停')
    feedback(message)
  } catch (error) {
    const detail = (saved ? t('Settings saved, but the page did not update. ', '已保存，但页面未更新。') : '') + error.message + t(' Refresh the destination list to check.', ' 请刷新目标后核对。')
    if (version === forwardVersion) feedback('', detail)
    else notify(detail)
  } finally {
    lockControls(false)
    if (version === forwardVersion) updateForwarding()
  }
}

function setupOptions() {
  const blocked = !!blockedSendingDns()
  $('setupBlocked').hidden = !blocked
  if (pane === 'forwarding') {
    $('automatic').hidden = $('mxMigration').hidden = true
    updateSendingNotice()
    return
  }
  const box = activeMailbox(editing)
  if (!box) return
  const automatic = pane !== 'manual'
  const sendingNeeded = pane === 'sending' || (pane === 'quick' && box.send !== 'resend')
  const authorized = auto.domains?.includes(domainOf(editing))
  const useCloudflare = authorized && auto.cloudflare
  const useResend = authorized && auto.resend
  const cfNeeded = pane === 'routing' || pane === 'quick' || (pane === 'sending' && ($('writeDns').checked || useResend))
  const mode = $('routeMode').value

  $('setupState').textContent = summary(box)
  $('automatic').hidden = !automatic
  $('cfCredentials').hidden = blocked || !cfNeeded || !!useCloudflare
  $('cfManaged').hidden = blocked || !cfNeeded || !useCloudflare
  $('resendCredentials').hidden = blocked || !sendingNeeded || !!useResend
  $('resendManaged').hidden = !sendingNeeded || !useResend
  $('temporary').hidden = $('cfCredentials').hidden && $('resendCredentials').hidden
  $('routeHint').textContent = routeHints()[mode]
  $('enableOption').hidden = mode === 'check'
  $('catchOption').hidden = mode !== 'catch_all'
  $('mxMigration').hidden = blocked || (pane !== 'quick' && !(pane === 'routing' && mode === 'exact'))
  $('mxOption').hidden = !useCloudflare
  $('mxUnavailable').hidden = !!useCloudflare
  $('replaceDnsOption').hidden = !useCloudflare || !useResend || pane !== 'sending'
  $('quick').hidden = pane !== 'quick' || blocked
  $('quickInfo').textContent = sendingNeeded
    ? t('Check incoming mail routes, then set up DNS for sending. ', '先检查收信路由，再配置发信 DNS。') + (managedSending()
      ? t('Keep this dialog open. Verification is checked for up to 5 minutes. Once verified, the sending key is saved automatically.', '保持窗口打开，系统会自动复查验证状态，最长 5 分钟。通过后自动保存发信密钥。')
      : t('The sending key is saved automatically once Resend verifies the domain. If verification is pending, try again later.', 'Resend 验证通过后自动保存发信密钥。等待验证时请稍后重试。'))
    : t('Check incoming mail routes and add an exact rule if needed. Sending setup will be skipped because this domain already has a Resend key.', '检查收信路由，按需添加精确规则。该域已配置 Resend 密钥，将跳过发信设置。')
  $('quickConsentText').textContent = t(
    'Allow receiving on this domain and add MX and SPF records as needed.' +
      (sendingNeeded ? ' Add Resend verification records, generate a domain sending key and store it encrypted.' : '') +
      ' Keep conflicting records by default and leave the catch-all rule unchanged.',
    '同意按需启用该域收信，添加收信 MX、SPF' +
      (sendingNeeded ? ' 和 Resend 验证记录，生成并加密保存域名发信密钥' : '') +
      '。默认保留冲突记录，不修改兜底规则。')
  updateSetupButton()
  $('secretNotice').hidden = box.keySource !== 'secret'
  $('secretAlternative').hidden = box.keySource === 'database' || !box.secretName
  $('newSecretName').textContent = $('secretName').textContent = box.secretName || ''
  $('keyEntry').hidden = box.keySource === 'secret'
  $('replaceOption').hidden = box.keySource !== 'database'
}

function showPane(name) {
  resetForwarding()
  clearSendingPreview()
  clearMx()
  pane = name
  for (const button of paneButtons) {
    const visible = button.dataset.pane === name
    button.setAttribute('aria-pressed', String(visible))
    $(button.dataset.pane).hidden = !visible
  }
  feedback()
  $('sendingBackup').replaceChildren()
  if (pane === 'manual') $('sendingBackup').append(sendingBackup(domainOf(editing)))
  setupOptions()
  if (pane === 'forwarding') loadForwarding()
}
for (const button of paneButtons) button.onclick = () => showPane(button.dataset.pane)
$('routeMode').onchange = () => {
  clearMx()
  $('replaceDrop').checked = $('enableRouting').checked = false
  setupOptions()
}
$('writeDns').onchange = () => {
  clearSendingPreview()
  setupOptions()
}

function checkSetupDns() {
  const domain = domainOf(editing)
  const row = dnsRows.get(domain)
  if (row) return dns(domain, row, !!(auto.cloudflare && auto.resend && auto.domains?.includes(domain)))
}

function clearCredentials() {
  resetForwarding()
  verification?.abort()
  pausedVerification = false
  clearSendingPreview()
  $('sendingBackup').replaceChildren()
  clearMx()
  for (const input of setup.querySelectorAll('input[type=password]')) input.value = ''
}

function openSetup(address, initialPane = 'quick') {
  if (busy) return
  const box = activeMailbox(address)
  if (!box && (initialPane !== 'forwarding' || !pausedMailbox(address))) return
  clearCredentials()
  for (const input of setup.querySelectorAll('input[type=checkbox]')) input.checked = false
  $('routeMode').value = 'exact'
  for (const details of setup.querySelectorAll('details')) details.open = false
  editing = address
  setup.classList.toggle('forward-only', !box)
  $('setupTitle').textContent = box ? t('Mail setup', '配置收发') : t('Forwarding settings', '转发设置')
  $('setupState').textContent = box ? summary(box) : t('Mailbox paused', '邮箱已暂停')
  $('setupDns').replaceChildren()
  $('setupAddress').textContent = $('manualAddress').textContent = address
  for (const label of setup.querySelectorAll('[data-domain]')) label.textContent = domainOf(address)
  setup.showModal()
  showPane(initialPane)
  if (box) checkSetupDns()
}

$('checkSetupDns').onclick = checkSetupDns
$('closeSetup').onclick = () => {
  clearCredentials()
  setup.close()
}
setup.oncancel = clearCredentials
setup.onclose = () => {
  if (setup.open) return
  clearCredentials()
  editing = ''
}
window.addEventListener('pagehide', clearCredentials)

function needed(id, message) {
  const input = $(id)
  if (input.type === 'checkbox' ? !input.checked : !input.value.trim()) {
    input.focus()
    throw new Error(message)
  }
}

function validateSetup() {
  if (blockedSendingDns()) throw new Error($('setupBlocked').textContent)
  if (pane === 'manual') {
    if (!$('replaceOption').hidden) needed('replaceKey', t('Confirm that you want to replace the existing domain sending key.', '请确认替换已有的域名发信密钥。'))
    needed('sendKey', t('Enter a Sending access key restricted to this domain.', '请填写仅限此域名的 Sending access 发信密钥。'))
    return
  }
  if (pane === 'quick') needed('quickConsent', t('Review and approve the Quick setup changes first.', '请先确认一键配置的操作范围。'))
  if (pane === 'routing' && $('routeMode').value === 'catch_all')
    needed('replaceDrop', t('Confirm the impact of the catch-all rule on unregistered addresses.', '请确认兜底规则对未登记地址的影响。'))
  if (!$('cfCredentials').hidden) needed('cfToken', t('Enter a Cloudflare API token.', '请填写 Cloudflare API 令牌。'))
  if (!$('resendCredentials').hidden) needed('resendToken', t('Enter a temporary Resend admin key.', '请填写 Resend 临时管理密钥。'))
}

async function applySetup(authorizeOnly = false) {
  const address = editing
  if (busy || !address || !setup.open) return
  if (authorizeOnly && (pane !== 'quick' || !managedSending() || $('sendingNotice').hidden ||
      $('authorizeSending').hidden || $('replaceMx').checked || $('replaceDns').checked)) return
  let migration, replaceDns
  try {
    if (!authorizeOnly) validateSetup()
    if ($('replaceDns').checked) {
      replaceDns = sendingConfirmation()
      if (!replaceDns) throw new Error(t('Review the records on the Send tab and enter the full domain before confirming replacement.', '请在「发信」核对记录并输入完整域名，再确认覆盖。'))
    }
    if ($('replaceMx').checked) {
      migration = mxConfirmation()
      if (!migration) throw new Error(t('Review the MX changes and enter the full domain first.', '请先核对 MX 变更并输入完整域名。'))
      if (!confirm(t('Replace the root MX records for ' + migration.domain + '?\n\nThis only sets up a route for ' + address +
        '. Switching the domain may stop delivery to other mailboxes. Existing messages will not be migrated.',
        '确定覆盖 ' + migration.domain + ' 的根域 MX？\n\n本次仅为 ' + address +
        ' 配置路由。整域切换后，其他旧邮箱可能停止收信，历史邮件不会迁移。'))) {
        $('mxDomain').value = ''
        updateSetupButton()
        return
      }
    }
  } catch (error) {
    feedback('', error.message)
    return
  }
  lockControls(true)
  pausedVerification = false
  clearSendingPreview()
  clearMx()
  const quick = pane === 'quick' && !authorizeOnly
  const messages = []
  let errorText = ''
  let step = ''
  try {
    if (pane === 'manual') {
      feedback(t('Saving the sending key…', '正在保存发信密钥…'))
      const request = api('setup/key', {
        address, sendKey: $('sendKey').value.trim(), replace: !$('replaceOption').hidden && $('replaceKey').checked
      })
      $('sendKey').value = ''
      $('replaceKey').checked = false
      messages.push((await request).message)
    }
    if (quick || pane === 'routing') {
      step = quick ? t('Step 1 · Receiving', '第一步，收信') : t('Receiving', '收信')
      feedback(step + t(' setup in progress…', '配置中…'))
      const mode = quick ? 'exact' : $('routeMode').value
      const result = await api('setup/routing', {
        address, mode, cfToken: $('cfCredentials').hidden ? '' : $('cfToken').value.trim(),
        enableRouting: quick || (mode !== 'check' && $('enableRouting').checked),
        replaceDrop: mode === 'catch_all' && $('replaceDrop').checked,
        ...(migration ? { migration } : {})
      })
      messages.push(result.message)
    }
    if (quick && activeMailbox(address).send === 'resend') {
      messages.push(t('A Resend key already exists. Sending setup was skipped.', '已有 Resend 密钥，已跳过发信配置。'))
    } else if (quick && !setup.open) {
      messages.push(t('The dialog was closed before sending setup could continue.', '配置窗口已关闭，未继续发信配置。'))
    } else if (quick || pane === 'sending' || authorizeOnly) {
      step = quick ? t('Step 2 · Sending', '第二步，发信') : t('Sending', '发信')
      feedback([...messages, step + t(' setup in progress…', '配置中…')].join('\n'))
      let result = await api('setup/sending', authorizeOnly ? { address, writeDns: false } : {
        address, writeDns: quick || !!replaceDns || $('writeDns').checked,
        ...(replaceDns ? { replaceDns } : {}),
        resendToken: $('resendCredentials').hidden ? '' : $('resendToken').value.trim(),
        cfToken: $('cfCredentials').hidden ? '' : $('cfToken').value.trim()
      })
      if (result.resumeId && !result.verified && setup.open && managedSending()) {
        if (result.dnsSummary) messages.push(result.dnsSummary)
        verification = new AbortController()
        feedback(messages.join('\n'))
        checkSetupDns()
        result = await waitForSending(result, address, verification.signal, api, showVerification, locale)
        pausedVerification = !!result.paused && setup.open
      }
      messages.push(result.message)
    }
  } catch (error) {
    errorText = (step ? step + t(' setup incomplete. ', '未完成。') : '') + error.message +
      (pane === 'manual' ? '' : t(' Check the Troubleshoot tab, then try again.', ' 可查看「手动排查」，处理后重试。'))
  } finally {
    verification = null
    $('setupPanel').classList.remove('waiting')
    $('sendingNotice').hidden = true
    try {
      await config()
      domains()
      if (setup.open && activeMailbox(address)) {
        setupOptions()
        checkSetupDns()
      } else if (setup.open) {
        setup.close()
      }
    } catch (error) {
      errorText += t(' Could not update the status. Refresh to check. ', ' 当前状态更新失败，请刷新后核对。') + error.message
    }
    feedback(messages.join('\n'), errorText)
    lockControls(false)
  }
}
$('applySetup').onclick = $('saveKey').onclick = () => applySetup()
$('authorizeSending').onclick = () => applySetup(true)

async function init() {
  $('refresh').disabled = true
  try {
    await config()
    await loadList()
  } catch (error) {
    $('refresh').disabled = false
    showListError(error)
  }
}
init()
