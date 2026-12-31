# cf_mail · G60 Mail

G60 Mail is a shared, multi-domain mailbox for Cloudflare Workers. It opens in English. Choose **中文** next to the mailbox logo to switch to Simplified Chinese, or **English** to switch back. The choice is saved in the current browser. Mail and drafts keep their original text.

G60 邮箱支持在同一工作区管理多个域名和邮箱。界面默认英文，点击左上角的 **中文** 或 **English** 即可切换，当前浏览器会记住选择。切换时保留草稿和附件。Cloudflare Workers 处理网页和来信，D1 保存索引，私有 R2 保存邮件原件和附件。可通过 Resend 发信。

**所有获准登录的用户共享邮件和管理权限。** 请在 Cloudflare Access 中只允许可信用户登录，并在 Worker 的 `OWNERS` 中登记对应邮箱。登录验证码只填在 Cloudflare 登录页。

## 本地预览

使用 Node.js 24，在项目根目录运行以下命令。

```sh
npm ci
npm test
npm run preview
```

打开 [本机预览](http://127.0.0.1:8796/)，按 Ctrl+C 退出。预览使用隔离的 D1 和 R2，模拟发信，不向外部邮箱投递。可以用演示邮箱给 `alice@example.org,bob@example.org` 写一封带附件的邮件，再到「已发送」检查回复和转发。

预览跳过 Access，仅供本机使用。请勿公开预览端口或把 `scripts/local.js` 部署到线上。已有 Cloudflare 环境的更新方法见下方「运维」。

## 日常使用

- 在「全部邮箱」中切换地址，选择「写信」或在邮件中点「回复」。可添加最多 10 个收件人和 10 个附件，发件附件合计上限为 5 MiB。用英文逗号分隔多个收件人。如果发件地址还没开通发信，点「配置发信」即可打开当前邮箱的配置窗口。完成后关闭配置窗口回到草稿，发送仍需自己点击。刷新或关闭整个网页前请另存草稿内容。
- 「收起」的草稿只在当前页面保留。发送中断时先查「已发送」。提交超过 5 分钟仍无回执时，刷新后显示为待核对。先查看 [Resend](https://resend.com/emails) 或对应服务商的记录，确认服务商已接受后再手动标记为已提交。这个操作只更新本地状态，不会发信。部分收件人已收到或结果不明时不要整封重发。原件缺失的记录仍可移入回收站和还原。
- 搜索范围为地址、主题和摘要。小于等于 256 KiB 的来信会在入库后补全摘要及附件数量。超过 10 MiB 或无法解析的原始邮件可以下载 EML。在收件详情默认显示纯文本，HTML 预览隔离脚本、表单、外部图片和可跳转链接。打开下载的附件前请自行检查来源。
- 回收站中的邮件可以还原，当前没有定期清空任务。留意 D1、R2、Workers 和 Resend 的用量及套餐限制。本站提供网页邮箱，无 IMAP、POP3 或客户端 SMTP 登录。

### 回复或转发已发送的邮件

在「已发送」打开一封发送成功的邮件。原发件邮箱须已启用，移入回收站的邮件需先还原。

- **回复全部**　默认从原发件邮箱回复，自动填入原邮件的全部收件人，去除重复地址和原发件人。可以手动增删收件人。原附件不会自动加入回复。
- **转发**　收件人留空，可另选发件邮箱。草稿包含原文和原附件，可以删除不需要的附件或添加新附件。请核对原文中包含的地址及其他信息是否适合分享。

两种操作都会打开草稿，只有点「发送」才会提交。手动转发一封邮件不会改变新邮件的自动转发规则。

## 添加、暂停和恢复

1. 进入「域名与邮箱」，输入完整地址，如 `support@example.com`。首次输入某个域名时自动分组，添加后自动打开「配置收发」。添加是本地登记，不会立即改动 DNS。
2. 查看当前地址，勾选操作范围，点击「一键配置收发」。优先复用已指向 `g60-mail` 的路由，否则只为该地址添加精确规则。新域按需启用收信，检查现有 MX、SPF 和规则冲突。原有转发、停用规则或第三方收件服务有冲突时请先处理。若当前地址已有同域发信密钥，会复用并跳过发信配置。
3. 一键配置会补齐所需的发信 DNS 并向 Resend 申请验证。已配置双方长期管理授权时，请保持配置窗口打开，系统会在等待验证期间自动复查，最长 5 分钟，验证通过后自动保存仅限该域发信的密钥。复查不会重复修改 DNS 或收信路由。「停止等待」或关闭配置窗口会停止后续检查，已提交的操作仍可能完成。若之前只配置了 DNS，在「一键配置」的黄色提示中点「完成发信授权」即可单独继续。仅收信可单独选「收信」。系统不购买域名、不升级套餐。可添加的发信域数量取决于 [Resend 套餐](https://resend.com/pricing)。
4. 如需同域地址登记后自动收信，可在「收信」另行选择兜底并确认。只有原兜底丢弃或停用且无其他目标时才可切换，已有精确规则优先。未登记且没有独立转发的地址会被拒收。默认操作不修改兜底。
5. 点「暂停」可暂停单个邮箱。点「管理域名 → 暂停全部邮箱」可暂停该域名下的全部邮箱，不含子域。暂停期间本站不保存新邮件，也不能使用该地址发信。已设置独立转发的地址继续转发，其余地址由 Worker 拒收。历史邮件、附件、Cloudflare 路由和 DNS 均保留。默认保留 Resend 配置和域名密钥，仍占用域名名额。
6. 从邮箱下拉列表选择已暂停的地址可查看历史邮件。在「已暂停的邮箱」点「恢复使用」或重新添加同一地址，即可恢复该邮箱。请检查收发设置。

## 管理新邮件的自动转发

1. 打开「域名与邮箱」，点对应邮箱右侧的「转发」。也可从「配置收发 → 转发」进入。规则按完整邮箱地址生效。新邮箱默认关闭转发，已有的 `FORWARDS` 规则会继续生效，直到在网页上更改。
2. 打开「转发新邮件」，选一个已验证的外部邮箱，点「开启转发」并核对弹窗中的两个地址。改选其他目标后点「更换转发目标」。关掉开关后需点「关闭转发」并确认。只影响以后送达这个 Worker 的新邮件，不补转历史邮件，不修改 DNS、收信路由或发信设置。
3. 新目标请在 [Cloudflare Email Routing](https://dash.cloudflare.com/?to=/:account/email-service/routing) 的 Destination Addresses 添加，到目标邮箱[完成验证](https://developers.cloudflare.com/email-service/configuration/destination-addresses/)，回本站点「刷新目标」。有读取授权时保存前会在线复核，查询失败时禁止启用或更换目标。未配置读取授权的环境仅使用管理员维护的 `VERIFIED` 静态名单，不自动检查过期，请先在 Cloudflare 核实并及时移除失效地址。本站登记的邮箱不可选，将目标登记为本站邮箱前需先关闭或更换对应转发。目标失效或核对失败时仍可关闭转发。
4. 启用中的邮箱会保存原件并按设置转发。**暂停的邮箱不保存新邮件，开启转发时只转发，关闭时拒收。**「上次转发记录」取自该邮箱有记录的最近一次收件，可能对应之前的目标。显示「已提交转发」仅说明转发请求已提交，实际到达请查目标收件箱和垃圾箱。

## 重新添加域名时修复旧发信记录

1. 在该地址的「配置收发 → 发信」勾选「覆盖旧的 Resend 发信记录」。这一步只预览。若当前团队还没有该域名，先取消覆盖，使用「配置并验证发信」添加域名。两种新操作均要求已保存的 Cloudflare 和 Resend 管理授权，域名须属于当前账户，且 Resend 只启用发信。
2. 全部匹配时会自动退出覆盖模式，直接点「配置并验证发信」。仅缺少记录时可点「补齐 DNS 并验证发信」，保留已有记录。对照清单核实旧值和目标值，可下载预览清单。只允许替换单条可识别的 `resend._domainkey` TXT 和 `send` 退信 MX，也会补齐缺少的默认记录。已有匹配值保留。遇到代理、受保护、多条或其他不能确认的冲突记录时整批停止，请手动检查。此功能不处理根域 MX、网站解析和原有收信路由。
3. 确认其他应用不再依赖旧记录后，在 10 分钟内输入完整域名，点「覆盖发信 DNS 并验证」。预览后数据变化需重新核对。窗口会自动等待验证。若等待结束仍未通过，稍后回到「一键配置」点「完成发信授权」，无需再覆盖。请勿反复删除域名。
4. 覆盖或清理前先在私有 R2 的 `sending-dns-backup/` 下保存并回读原记录。可从「手动排查」或已全部暂停的域名下下载最近一次发信 DNS 备份。备份记录的是操作前状态，无法证明写入成功。需要恢复时，先核对当前 DNS，按备份中的 `snapshot.records[].before` 手动恢复受影响的原值、优先级及 TTL。对原来不存在的项目，只在确认没有其他应用依赖且仍是本次新增的值时移除。DNS 还原无法恢复已删除的 Resend 域名或密钥。

## 释放 Resend 域名名额

1. 在「域名与邮箱 → 管理域名」勾选「同时删除 Resend 域名，释放名额」。如果该域所有地址都已暂停，到「已暂停的邮箱」找到域名，点「释放 Resend 名额」再勾选。暂停单个地址不会删除 Resend 配置。
2. 勾选仅预览。确认该团队的其他应用也不再用该域名发信后，输入完整域名，点击删除按钮。预览 10 分钟内有效。系统会复查 Cloudflare 当前账户的同名活动区域、Resend 团队和域名 ID、邮箱及发信配置。需要两项长期授权。若未确认 Resend 收信已关闭，会停止操作。
3. 默认保留 DNS。若不再使用发信记录，可在预览中另勾选「同时清理 Resend 发信 DNS」，核对新的清单，再次输入域名确认。仅删除与本次 Resend 目标值完全匹配、可识别且可管理的记录。跳过不匹配和无法确认归属的记录。若域名已在 Resend 删除或没有可清理项，请取消清理选项。
4. [Resend 删除域名接口](https://resend.com/docs/api-reference/domains/delete-domain)确认成功后，本站暂停该域邮箱、清除本地加密密钥并停用旧 Worker 发信凭据，然后才按选择执行 [Cloudflare DNS 批量变更](https://developers.cloudflare.com/dns/manage-dns-records/how-to/batch-record-changes/)。保留历史邮件、附件、独立转发、收信 MX 及路由。若 DNS 清理失败，域名名额已释放，请对照备份手动核查。不会按名字撤销团队其他 API Keys，遗留密钥可在 [API Keys](https://resend.com/api-keys) 核对用途后单独撤销。
5. 如提示删除结果不明，到 [Resend Domains](https://resend.com/domains) 核对后重新预览。若域名已删除但本地清理未完成，确认仅清理本地配置即可。若预览发现域名已被其他应用重新添加，请先确认该应用的用途。已从 Cloudflare 移出的域名需在 Resend 控制台手动处理。
6. 「恢复使用」只能恢复本地邮箱。再次启用发信时，到「配置收发 → 发信」重新验证并配置新密钥。若新 DKIM 或退信 MX 与保留的旧值冲突，请按上节预览修复。

## 迁移已有其他收信服务的域名

**覆盖根域 MX 会改变整个域名的收信去向。** 如果只是使用本系统发信，请单独使用「发信」，继续保留原 MX。切换不会迁移历史邮件，也不会自动为其他地址建规则。没有匹配规则的来信可能直接退回。先列出仍需使用的旧地址，安排切换时间。

1. 打开「域名与邮箱 → 配置收发」，在「一键配置」或「收信 → 精确规则」勾选「覆盖现有根域 MX」。勾选只读取预览。此操作需长期 Cloudflare 授权，仅适用于未启用 Email Routing 的当前账户域名。
2. 核对新旧 MX、SPF 和已登记的地址。单条常规 SPF 会保留原授权条目，并加入 Cloudflare 需要的授权。含 `mx` 机制时，实际允许的发信主机会随 MX 改变。还应检查 SPF 包含的外部服务及其嵌套查询是否超限。若发现混合 MX、多条或复杂 SPF、MTA-STS 或 DKIM 冲突，按 [Cloudflare 迁移说明](https://developers.cloudflare.com/email-service/configuration/domains/#move-to-email-routing-from-another-provider) 手动核对。
3. 开启本次配置授权，输入完整域名，点击覆盖按钮，最后确认才会切换。预览 10 分钟内有效。程序先把原 MX 和 SPF 信息存入私有 R2 的 `mx-backup/<域名>/` 并回读，再复查记录。切换过程中存在短暂收信中断风险。仅调整当前域的收信 MX 和所需 SPF，Cloudflare 自动配置收信 DKIM。不会覆盖其他精确转发、子域 MX 或兜底规则。
4. 切换后立即为其他需要的地址配置收信，逐个用外部邮箱测试。至少等原 MX 的 TTL 到期再停用旧服务。若仅发信验证尚未完成，待 DNS 生效后在「一键配置」点「完成发信授权」，不要再次覆盖 MX。
5. 若启用失败且系统确认尚未开通、没有新 MX、相关 SPF 未被其他人修改，会尝试恢复并复查原配置。若状态不明确，在「手动排查」下载最近的 MX / SPF 备份，核对 Cloudflare 当前状态。已启用时先解锁，单独新建旧 MX，验证旧服务后移除 Cloudflare MX，等待其缓存过期再停用 Email Routing 并核对 SPF。不要把托管的 MX 直接改写成旧目标后再停用。停用时托管记录可能被一起删除。

## 自动配置失败时

- 到「域名与邮箱 → 配置收发」点击「检查 DNS」。弹窗与列表同步显示检查时间和公开解析数量。先查 Cloudflare 公共 DNS，未匹配或查询失败的项目再查 Google 公共 DNS。查询仅使用公开主机名和记录类型。仍未确认的项目会在授权范围内只读核对 Cloudflare 后台，不修改记录或创建密钥。
- 列表默认仅检查格式。打开「配置收发」后，有长期授权时将对照 [Resend 域名记录](https://resend.com/docs/api-reference/domains/get-domain) 核对 DKIM 公钥、退信 MX 目标及优先级、SPF 和适用的别名。无法取得当前值时会标明仅检查格式。绿色表示至少一处公共解析符合本次检查要求，蓝色「已配置」表示 Cloudflare 后台有匹配记录，公开解析尚未确认。橘色「与 Resend 不符」需处理旧值冲突，「未匹配」需核对名称和内容。红色「查询失败」请稍后重查。检查 DNS 不创建发信密钥或测试实际投递。发信 DNS 就绪但仍显示「未配置发信」时，在「一键配置」的黄色提示内点「完成发信授权」。若没有长期授权，可切换到「发信」，不勾选补写或覆盖 DNS，按提示提供临时授权，点「配置并验证发信」。收信路由显示上次检查结果。
- **收信**　[Cloudflare 控制台](https://dash.cloudflare.com/) 中确认该域是当前账户下的 Active 区域。检查 Email Routing 是否启用、根域 MX 与 SPF 是否符合提示。已有其他收信服务时，先确认迁移方案，不要删除原记录。查看 Routing rules，目标地址的动作应为 Send to a Worker，选择 `g60-mail`。核对原转发是否仍需保留。回网页选「收信 → 仅检查」复核，若无 API 令牌可直接在控制台核实。
- **发信**　在 [Resend Domains](https://resend.com/domains) 选择同一团队和域名，启用 Sending，按该域实际提示核对 DKIM、退信子域的 SPF 和 MX、适用的 CNAME，保留根域收信 MX。别名使用仅 DNS。若要求 `mail` 子域，先核对现有网站，切勿覆盖网页邮箱入口。等到 Verified 后重试。若提示同名密钥已存在，先核对用途，勿直接撤销在用密钥。
- **手工保存发信密钥**　在 [Resend API Keys](https://resend.com/api-keys) 创建仅限该域的 Sending access 密钥，到「手动排查」下方保存。系统可检查是否只允许发信，无法据此确定授权的具体域名。或在 Worker 设置里按页面显示的专属名称新建 Secret。Worker Secret 优先，不能从网页替换。更换后仍需在服务商撤销不用的旧密钥。
- **验收**　从自己控制的外部邮箱发一封信，查看网页收件箱、独立转发和 Email Routing 活动日志。随后回复，核对已发送、[Resend 投递状态](https://resend.com/emails)及对方收件箱和垃圾箱。仅 DNS 正常或出现「已发送」都不能证明已到件。

## 长期授权和撤销

1. 在 [Cloudflare Account API tokens](https://dash.cloudflare.com/?to=/:account/settings/api-tokens) 管理自定义令牌。区域资源只选当前账户下获准的区域。四项区域权限为 Zone 读取、Zone Settings 编辑、Email Routing Rules 编辑、DNS 编辑。自动核对转发目标另需当前账户的 [Email Routing Addresses Read](https://developers.cloudflare.com/api/email-routing/addresses/methods/list/)，可在同一令牌上添加只读策略，或单独设置 Worker Secret `MAIL_CF_ADDRESSES`，后者优先。不要授予目标地址编辑、Worker 编辑、账户管理或令牌管理权限。区域令牌仍可修改范围内其他 DNS 和区域设置。仅临时检查收信时可使用 Zone、Zone Settings 和 Email Routing Rules 三项只读权限。
2. 在 Workers & Pages → g60-mail → Settings → Variables and Secrets 新增类型为 **Secret** 的 `MAIL_CF_ADMIN`，填入令牌并部署。Resend 当前团队 Full access 密钥对应 `MAIL_RESEND_ADMIN`。该密钥拥有团队管理能力，所有获准登录的用户都可以触发配置。不要将令牌放入普通变量或代码。缺少长期凭据时，网页会提示临时输入，关闭配置窗口即清空。使用已保存的 Resend 管理密钥时，即使手工处理 DNS，也要先验证区域归属。
3. 撤销授权时在对应服务商撤销管理令牌并移除该 Worker Secret，已有路由和独立发信密钥不会随之删除。若只移除 Resend 管理授权，不能用保留的 Cloudflare 授权为临时 Resend 团队自动写 DNS。
4. `MAIL_SETUP` 是独立 Worker Secret，包含当前账户 ID、授权区域范围和 32 字节随机加密密钥。禁止覆盖或重建，否则已有 D1 密钥将不可解密。新域发信密钥使用 AES-GCM 加密保存，绑定域名。丢失加密密钥时需在 Resend 逐域重发并替换加密的发信密钥。

## 运维

### 更新已配置的 Cloudflare 环境

`scripts/update.js` 只更新已有 Worker 的代码。运行前请准备好名为 `g60-mail` 的 Worker、自定义域名、Access 应用、权限和下述绑定。脚本不会创建这些资源，也不会自动建立或迁移数据库、修改 DNS 或添加收信路由。

1. 核对 Worker 的自定义域名和 Access 保护范围。在项目根目录创建已被 Git 忽略的 `mail.local.json`，将示例替换为自己的纯主机名，省略协议、端口和路径。

   ```json
   { "hostname": "mail.example.com" }
   ```

   构建和更新脚本使用相同的主机名。没有此文件时默认使用 `mail.example.com`。修改后请重新构建，确保 Worker 校验的访问来源与实际入口一致。
2. 对照 `schema.sql` 检查 D1 表和索引，备份现有数据，记录当前 Worker 版本和绑定。可单独执行其中的 `CREATE INDEX IF NOT EXISTS messages_trash_page` 语句优化跨邮箱回收站排序。已在网页保存过转发设置的旧环境请按下节核对初始化标记。确认回退版本能识别已停用的发信密钥、已关闭的转发规则和投递记录。
3. 执行 `npm test` 和 `npm run build`。生产入口为 `src/worker.js`，网页源文件在 `public/`，上传模块为 `dist/worker.js`。仅向更新进程提供 `CLOUDFLARE_ACCOUNT_ID` 和 `CLOUDFLARE_API_TOKEN`，执行 `node scripts/update.js`。不要将凭据写入源码或 `mail.local.json`。
4. 核对运行版本、绑定和 Access 拦截结果。登录后检查收件箱、已发送邮件及草稿。需要验证实际投递时，使用自己控制的外部邮箱。

### 存储与恢复

旧环境升级前请确认已有 `resend_releases` 表。若缺少该表，执行 `schema.sql` 中对应的 `CREATE TABLE IF NOT EXISTS resend_releases` 语句并核对列。该表仅记录域名、已停用 Worker 发信密钥的 SHA-256 摘要和清理时间。使用释放功能后，旧版程序不认识停用记录，可能重新使用旧 Secret。先核对绑定并优先向前修复，不能通过回滚 Worker 撤销 Resend 的域名删除。

单个 Worker 同时处理 HTTP 与 Email Routing。D1 绑定 `DB` 保存邮箱、摘要、状态、发信幂等信息、暂停标记（`removed_mailboxes`）、上次路由检查、加密的发信密钥与临时配置锁。私有 R2 绑定 `STORAGE` 以 `inbox/<id>` 保存 EML，以 `sent/<id>` 保存发信 JSON。原始邮件和附件不能公开托管。Access 保护整个主机，Worker 校验签名、签发方、受众和用户邮箱。保留 workers.dev 与预览地址的关闭状态。

- 配置项 ACCESS_ISSUER、ACCESS_AUD 指向 Access 组织和此应用。OWNERS 是允许登录的邮箱 JSON 数组，修改时同时检查 Access 的 Allow 规则。FORWARDS 是收件地址到已验证转发目标的 JSON 映射。初始 RESEND_KEYS 是域名到受限密钥的 JSON 映射。后续每域独立 Secret 优先，使用大写域名，点变成单下划线，短横线变成双下划线。已有 EMAIL 绑定仅限验证地址，未配置 CF_MAIL_DOMAINS 的域不会使用它。停用密钥还需在 Resend 撤销。
- 首次保存转发设置时，Worker 会在私有 R2 创建 `settings/forwarding-v1.json`。其中每个邮箱的开关和目标优先于旧 `FORWARDS`，关闭时保留上次目标。保留该对象并排除自动清理。修改规则后不要删除对象或直接回退至只读旧 Secret 的版本，否则可能重新启用已关闭的转发。优先向前修复，恢复时先核对各邮箱最新开关及目标。
- 网页保存转发设置后还会在同一私有桶保留独立标记 `guards/forwarding-v1`，内容为 `1`。升级旧环境时，确认 `settings/forwarding-v1.json` 完整且与当前规则一致后，若没有标记，应补建它。首次使用旧配置且从未保存过规则的环境不需要手动创建标记。保留标记可防止设置丢失时误用旧目标。两者同时丢失会无法区分首次使用，需独立备份并排除自动清理。
- 同一收件地址、信封发件人、Message-ID、关键邮件头和 MIME 正文的来信会复用首次原件。缺少 Message-ID、无法识别头部边界或超过 10 MiB 时按独立投递处理，不能保证跨次去重。私有 R2 的 `forward-attempts/` 记录已占用的尝试及结果，不含正文或明文地址，暂停邮箱也使用。请保留这些记录，避免回滚到忽略它们的旧程序。仅在明确失败、原规则未变且收到相同重投时再次尝试，最多共三次。结果不明时先检查目标邮箱和服务商记录，不自动重发。
- 原件保存与转发分别执行，转发依赖可用的投递记录。若原件存储故障但转发成功，网页可能没有副本。若读取转发设置失败，Worker 停止本次转发以防误投，启用中的邮箱仍尝试保存原件。无法查询邮箱状态时不存原件，仅允许通过新版登记检查的已启用规则独立转发。若转发失败，网页会显示提醒，系统没有定时补发。出现异常先检查 Cloudflare Email Routing 活动日志、D1 状态和 R2 原件。代码回退前核对 Secret、D1 与 R2 绑定，不要回退到临时测试版本。

## 方案与依赖

调研了 [Cloud Mail](https://github.com/maillab/cloud-mail)、[AgentMail](https://github.com/mtpark-ai/AgentMail) 和 [Quickinbox](https://github.com/genofxdotcom/mail)。本项目独立实现中文单工作区，不提供公开注册。生产依赖 [postal-mime](https://github.com/postalsys/postal-mime)（MIT-0）和 [jose](https://github.com/panva/jose)（MIT），构建产物包含许可文本。构建和本地模拟使用 esbuild、Miniflare，版本由 package-lock.json 固定。

参阅 [Cloudflare 邮件服务说明](https://developers.cloudflare.com/email-service/)、[Access JWT 校验](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)、[Resend 域名配置](https://resend.com/docs/guides/dns/cloudflare) 和 [发信幂等键](https://resend.com/docs/dashboard/emails/idempotency-keys)。
