import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { englishMessage } from '../src/messages.js'

const dynamic = [
  ['Cloudflare 请求失败，请到控制台核对DNS 记录，并检查 API 令牌权限。', /DNS records/],
  ['Cloudflare 请求失败，请到控制台核对Email Routing 设置和规则，并检查 API 令牌权限。', /Email Routing settings and rules/],
  ['Cloudflare 请求失败，请到控制台核对域名和账户，并检查 API 令牌权限。', /domain and account/],
  ['resend._domainkey.example.org 已有冲突记录。原记录未被覆盖。请在「发信」预览旧记录，或对照 Resend 手动核对 DNS。', /resend\._domainkey\.example\.org.*Nothing was overwritten/],
  ['已新增 1 条 Resend 发信记录，请等待 DNS 生效后重新验证。', /1 Resend sending record\./],
  ['已从 Resend 删除 example.org，释放 1 个域名名额。', /example\.org.*one domain slot/],
  ['example.org 在当前 Resend 团队未占用名额。', /example\.org is not using/],
  ['已暂停 2 个邮箱。', /2 mailboxes/],
  ['已清理 1 条发信 DNS，其他记录未改动。', /1 sending DNS record\./],
  ['已更新 2 条、补齐 1 条发信 DNS。', /Updated 2 sending DNS records and added 1/],
  ['Resend → API Keys 已存在 g60-mail-example.org，无法再次读取。请先核对用途并改名，或仅撤销确认未使用的同名密钥后重试。', /g60-mail-example\.org.*only if unused/],
  ['密钥未保存，自动撤销也未确认。请在 Resend → API Keys 核对并撤销本次新建的 g60-mail-an_id-1 后重试。', /revoke.*g60-mail-an_id-1/],
]

test('server notice translations cover static strings and all known interpolated fragments', async () => {
  const dir = new URL('../src/', import.meta.url)
  for (const file of await readdir(dir)) {
    if (!file.endsWith('.js') || file === 'messages.js') continue
    const source = await readFile(new URL(file, dir), 'utf8')
    for (const [, literal] of source.matchAll(/'([^'\n]*\p{Script=Han}[^'\n]*)'/gu)) {
      if (dynamic.some(([message]) => message.includes(literal))) continue
      assert.doesNotMatch(englishMessage(literal.trim()), /\p{Script=Han}/u, file + ' ' + literal)
    }
  }
  for (const [message, expected] of dynamic) {
    assert.match(englishMessage(message), expected)
    assert.doesNotMatch(englishMessage(message), /\p{Script=Han}/u)
  }
})

test('compound messages keep partial failures, recovery advice, domains and record counts', () => {
  const examples = [
    ['已从 Resend 删除 example.org，释放 1 个域名名额。已暂停 2 个邮箱。本地发信配置已清理，历史邮件、收信 MX、路由和独立转发已保留。发信 DNS 清理失败或结果未确认。请下载最近的发信 DNS 备份，在 Cloudflare 核查剩余记录。',
      /example\.org.*2 mailboxes.*forwarding.*failed.*backup.*Cloudflare/],
    ['已更新 1 条、补齐 3 条发信 DNS。后续验证或密钥配置未完成。请核对 Resend 的验证和密钥状态。',
      /Updated 1.*added 3.*did not finish.*Resend/],
    ['已切换全域收信 MX 并保存备份。精确地址规则已指向 g60-mail。收信 DNS 已解锁，请另核对 MX 是否仍指向 Cloudflare。请逐一检查该域其他邮箱，并保留旧服务至 DNS 缓存过期。',
      /backup.*g60-mail.*unlocked.*expire/],
    ['未能核实迁移结果。 可能已切换收信，请立即核对 Cloudflare 的 MX、SPF 和地址规则，必要时在「手动排查」下载备份恢复。',
      /migration.*immediately.*restore/],
    ['请求过于频繁，请稍后再试。未确认 Resend 域名删除成功，本地邮箱和密钥未变。请在 Resend → Domains 查看域名，再重新预览。',
      /Too many requests.*unchanged.*preview again/],
  ]
  for (const [message, expected] of examples) {
    const result = englishMessage(message)
    assert.doesNotMatch(result, /\p{Script=Han}/u)
    assert.match(result, expected)
  }
})

test('unknown values and partially recognized notices pass through intact', () => {
  for (const value of [null, undefined, 1, '', '中文邮件内容', '请检查域名。原始文本', 'toString', 'example@example.org']) {
    assert.equal(englishMessage(value), value)
  }
})
