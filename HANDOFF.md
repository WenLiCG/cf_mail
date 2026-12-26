# cf_mail 项目交接

## 固定约束

- 项目为 Cloudflare Workers 中文多域名邮箱，所有获准管理员共用邮件与配置。网页由 Access 和 Worker 双重认证保护，本机模拟环境不具有生产认证能力。
- 公开仓库仅保留脱敏记录。部署环境的历史交接归档在本机 HANDOFF.local.md，主机名在 mail.local.json。生产版本号、真实地址、令牌、邮件数据及本机配置不进 Git。
- 入口为 src/worker.js。public/ 的页面资源由 scripts/build.js 打包。先执行 npm ci 和 npm test，使用 npm run preview 做隔离验证。部署前按 README 核对域名、绑定、上一稳定版本和 Access，禁止将演示入口上传到生产。
- 保留私有 R2 中的原件与 settings/forwarding-v1.json，不可回退到忽略转发开关或已释放发信密钥的版本。保留 D1 和 Secret，邮件内容及附件不放入仓库。

## 历史摘要

- 2026-12-18 部署多域名收发、私有收件备份、路由和 DNS 检查、域名发信配置、暂停与恢复、释放发信域名。原 DNS 和发信记录的覆盖操作需预览并确认。
- 2026-12-19 修复重复回复时丢失发件人的问题。新增按邮箱管理自动转发、读取已验证的目标及关闭开关。自动转发独立于手动转发。

## 2026-12-26 已发送邮件的回复与转发

- 需求为已发送邮件默认回复全部，也可手动转发，发布到新建的公开 GitHub 仓库 WenLiCG/cf_mail，并更新原有 Worker。
- public/app.js、public/sending.js、public/index.html、public/style.css 提供两个操作。回复锁定原发件邮箱，排除本人、去重，允许核对和编辑收件人。手动转发不预填收件人，包含原文和可移除的原附件，支持改选发件人。收起草稿后切换操作时先确认是否丢弃。
- src/send.js 校验邮件来源、回收站和发送状态。转发使用 forwardId 与 forwardFiles 索引复用原附件，与新附件合计校验数量和大小。回复优先引用有效 Message-ID，已有会话可沿用父邮件头。只有服务商投递编号时不伪造会话标识，收件端可能单独显示。无数据库迁移。
- 首次公开前将私有主机名从代码和测试中分离，scripts/host.js 供构建及更新脚本使用。未配置时默认使用示例主机，更新脚本拒绝部署示例。真实环境继续固定单一 HTTPS 来源。
- 本地 node --check public/app.js 和 npm test 通过，共 132 项。test/sending-ui.test.js 与 test/sent-actions.test.js 覆盖收件人、附件、状态、失败及重复请求。浏览器在桌面与 375px 视口模拟提交回复和转发，核实草稿保护、改选发件人及仅携带选中附件。未向外部发送实际测试邮件。
