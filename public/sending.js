export function resetSender(select) {
  // A locked reply can make every option match :disabled. Only the temporary
  // unavailable address has a disabled attribute of its own.
  select.querySelector('option[disabled]')?.remove()
  select.disabled = false
}

// Sent mail stores the addresses accepted by the send API, without display names.
export function messageDraft(mail, forward = false, locale = 'en-US') {
  const sent = mail.folder === 'sent'
  const zh = locale === 'zh-CN'
  const subject = mail.subject || ''
  if (forward) {
    const date = new Date(mail.created_at).toLocaleString(locale, { hourCycle: 'h23' })
    const headers = zh
      ? ['---------- 转发的邮件 ----------', '发件人　' + mail.sender, '发送时间　' + date,
        '收件人　' + mail.recipient, '主题　' + subject]
      : ['---------- Forwarded message ----------', 'From: ' + mail.sender, 'Date: ' + date,
        'To: ' + mail.recipient, 'Subject: ' + subject]
    return {
      title: zh ? '转发邮件' : 'Forward message', forwardId: mail.id, to: '',
      subject: (/^(?:fwd?|转发)\s*[:：]/i.test(subject) ? subject : 'Fwd: ' + subject).slice(0, 300),
      text: ['', '', ...headers, '', mail.text].join('\n'),
      files: mail.files.map(({name, size}, originalIndex) => ({name, size, originalIndex})),
    }
  }
  const to = sent
    ? [...new Set(mail.recipient.split(',').map(s => s.trim().toLowerCase())
      .filter(s => s && s !== mail.mailbox.toLowerCase()))].join(', ')
    : mail.reply_to || mail.sender.match(/<([^<>]+)>$/)?.[1] || mail.sender
  return {
    title: zh ? (sent ? '回复全部' : '回复邮件') : (sent ? 'Reply all' : 'Reply'), replyId: mail.id, to,
    subject: (/^(?:re|回复)\s*[:：]/i.test(subject) ? subject : 'Re: ' + subject).slice(0, 300),
    text: '', files: [],
  }
}

// Only continue the exact Resend domain returned by an explicit setup action.
// Never replay the initial request, which may include DNS changes or credentials.
export async function waitForSending(initial, address, signal, request, onWait, locale = 'en-US') {
  const id = initial.resumeId
  if (initial.verified !== false || !id) return initial
  const until = Date.now() + 300000
  let result = initial
  for (const ms of [12000, 20000, 30000, 45000, 60000, 60000, 60000]) {
    if (signal.aborted || Date.now() + ms > until) break
    onWait(ms / 1000)
    await new Promise(resolve => {
      const timer = setTimeout(done, ms)
      function done() {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      signal.addEventListener('abort', done, { once: true })
    })
    if (signal.aborted || Date.now() > until) break
    onWait(0)
    result = await request('setup/sending', { address, resumeId: id, writeDns: false })
    if (result.verified !== false || result.resumeId !== id) return result
  }
  const message = locale === 'zh-CN'
    ? (signal.aborted ? '已停止自动检查。' : '本轮自动检查已结束。')
    : (signal.aborted ? 'Automatic checks stopped.' : 'Automatic checks finished.')
  return { verified: false, paused: true, message }
}

export function previewMode(rows) {
  if (!rows.length || rows.some(row => !['add', 'keep', 'replace'].includes(row.action))) return 'blocked'
  if (rows.some(row => row.action === 'replace')) return 'replace'
  return rows.some(row => row.action === 'add') ? 'add' : 'keep'
}
