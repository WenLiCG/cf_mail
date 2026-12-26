# cf_mail 项目交接

## 固定约束

- 项目为 Cloudflare Workers 中英双语多域名邮箱，所有获准管理员共用邮件与配置。网页由 Access 和 Worker 双重认证保护，本机模拟环境不具有生产认证能力。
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
- 公开仓库 main 的功能提交为 47d47fc，已比对 GitHub 远端。独立导出提交文件，未带本机配置，npm ci 和全部 132 项测试通过。示例构建替换访问域名后与生产构建一致。
- Cloudflare 已部署，线上模块与测试构建一致，fetch 与 email 处理器、原有绑定、Access 和私有访问范围保持。已登录浏览器核对已发送测试信，启用邮箱的回复草稿与原收件人一致，转发草稿收件人留空且含原文。暂停邮箱隐藏操作。临时窗口及测试副本已清理。部署标识与恢复步骤保留在本机交接中。

## 2026-12-26 默认英文和中文切换

- 用户要求界面默认英文并能切换中文。首次打开使用英文，左上角的语言按钮即时切换，浏览器本地保存 mail.language。其他浏览器各自选择，禁用本地存储时仅在本页生效。外部身份验证页面由 Cloudflare 管理。
- public/index.html 和 scripts/template.js 提供静态双语标签，public/language.js 原位更新文字和无障碍标签。public/app.js、public/sending.js 和 public/style.css 更新邮件、域名、转发、DNS、发信验证等动态文案及窄屏布局。切换保留当前邮件、草稿和附件，新建转发时使用当前语言生成引文头。
- src/worker.js 和 src/messages.js 按 X-Mail-Language 处理应用提示。只有 zh-CN 选择中文，其余默认英文。保持原邮件、附件和配置备份不变。没有数据库迁移、域名调整和新增权限。
- node --check public/app.js 和 npm test 通过，137 项全部成功。test/language.test.js 和 test/messages.test.js 检查了默认语言、管理接口、组合提示和转发原文。隔离浏览器实测中英切换、刷新记忆、保留草稿收件人、正文及两份附件，检查了桌面和 320、375、390 像素视口。在窄屏下允许检查 DNS 按钮换行，复测地址完整显示。未发送真实邮件。
- GitHub main 功能提交 b2d88b0 已核对。Cloudflare 全量上线后回读模块与测试构建一致，保留收信和网页处理器、原有绑定和 Access。已登录 Edge 验收英文首页、切中文并刷新、切回英文、域名管理和邮箱操作标签。匿名访问页面、脚本及配置与发信接口均重定向到 Access。临时窗口和预览服务已清理。若需回滚，使用本机交接中上一个已验收的 Worker 版本，不动邮箱数据。
