import { test } from 'node:test'
import assert from 'node:assert/strict'
import { local } from '../scripts/local.js'
import { messageDraft } from '../public/sending.js'

const origin = 'https://mail.example.com'

test('the default page is English even in a Chinese browser, with a matching Chinese template', async t => {
  const { mf } = await local()
  t.after(() => mf.dispose())
  const page = await mf.dispatchFetch(origin + '/', { headers: { 'Accept-Language': 'zh-CN' } })
  const html = await page.text()
  const [en, zh] = html.split('<template id="zhLabels">')
  assert.doesNotMatch(html, /\{\{|\}\}/)
  assert.match(en, /<html lang="en">/)
  assert.match(en, /<title>G60 Mail<\/title>/)
  assert.match(en, /Switch to Chinese".*>中文<\/button>/)
  assert.match(zh, /切换为英文".*>English<\/button>/)
  assert.match(en, /Domains &amp; mailboxes/)
  assert.match(zh, /域名与邮箱/)
  const ids = s => [...s.matchAll(/ id="([^"]+)"/g)].map(match => match[1])
  assert.deepEqual(ids(en), ids(zh))
  const script = await mf.dispatchFetch(origin + '/language.js')
  assert.match(script.headers.get('Content-Type'), /javascript/)
  assert.match(await script.text(), /setupLanguage/)
})

test('only an explicit Chinese selection changes API notices, never the original letter', async t => {
  const { mf, id } = await local()
  t.after(() => mf.dispose())
  for (const language of [null, 'zh-CN', 'en-US']) {
    const headers = { 'Accept-Language': 'zh-CN', ...(language && { 'X-Mail-Language': language }) }
    const response = await mf.dispatchFetch(origin + '/api/mailboxes', {
      method: 'POST',
      headers: { ...headers, Origin: origin, 'X-Mail-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: 'hello@example.com' }),
    })
    assert.equal(response.status, 409)
    assert.equal((await response.json()).error, language === 'zh-CN' ? '该邮箱已存在。' : 'This mailbox already exists.')
    const mail = await (await mf.dispatchFetch(origin + '/api/messages/' + id, { headers })).json()
    assert.equal(mail.subject, '邮件功能测试')
    assert.match(mail.text, /这是一封本地演示邮件/)
    const draft = messageDraft(mail, true, language ?? undefined)
    assert.ok(draft.text.includes(language === 'zh-CN' ? '转发的邮件' : 'Forwarded message'))
    assert.ok(draft.text.endsWith(mail.text))
    assert.equal(draft.subject, 'Fwd: ' + mail.subject)
  }
})
