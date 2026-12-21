# Changelog

## 0.12.0 — 2026-12-21（出站附件 + `ret=-2` 频控/过期分因）

- **`ret=-2 prepare failed` 归因拆开**：`classifySendError(error, { lastInboundAt, now })` 在距上次本人入站
  ≤2h 时归 `rate-limited`（频控/会话回复配额，2026-12-21 现场：入站 18s 后连发 10 条、第 11 条起被拒），
  否则归 `context-stale`（静默 6.8h–6 天）；两者都不是账号凭据失效。`rate-limited` 落 `rate-limited.json`
  （`status.context.rateLimited`），不累计 attempts、不进 `failed/`，整批停发到新入站刷新或
  `PI_WECHAT_RATE_LIMIT_COOLDOWN_MS`（默认 30min）冷却；`context-stale` 仍 3 次后落 `failed/`。
- **`status.context.tokenAgeSec` 读数修正**：改用 `sync.json` 的 `contextTokenAt`（最近入站刷新时刻），
  不再读每轮被 `saveState` 重写的 `context-tokens.json` mtime（旧读数恒接近 0）。
- **出站附件（图片/视频/文件）**：MCP `wechat_send` 新增可选 `file`（本机绝对路径或 `~/…`；`text` 可省作
  caption），CLI `send` 新增 `--file=<路径>`；outbox item 新增 `file` 字段，网关校验后走 vendored
  `sendWeixinMediaFile`（按 MIME 走图片/视频/文件上传 CDN 后发送）。新增配置 `cdnBaseUrl`
  （`PI_WECHAT_CDN_BASE_URL`，默认上游 `https://novac2c.cdn.weixin.qq.com/c2c`）。附件不参与 digest 文本合并；
  digest 纯文本仍合并。vendor 闭包 14 → 20 文件（补 `messaging/send-media.js`、`cdn/*` 4 文件、`media/mime.js`），
  vendor 启动探针新增 `sendWeixinMediaFile`（5 个符号）。
- 测试：`context-stale.test.mjs` 归因/频控标记/不丢件/冷却与新入站解锁；`gateway.test.mjs` 附件发送/无正文 caption/
  digest 不合并/缺文件留队；`mcp.test.mjs` `file` 参数与非法路径；`vendor-probe.test.mjs` 5 符号；`config.test.mjs` 新默认值。
- 文档：README / SKILL / SOURCE.md 同步附件用法、新环境变量、协议层 20 文件与踩坑记录。

## 0.11.1 — 2026-12-21（发布面：依赖下限抬到 kit ^0.6.13 / mcp-stdio-server ^0.2.5）

- `dependencies` 下限抬升：`pi-plugin-kit ^0.6.11 → ^0.6.13`（`bin/pi-wechat-gateway.mjs` 使用 `registerTsStrip` / `isTypeScriptUnsupported`）、`mcp-stdio-server ^0.2.3 → ^0.2.5`（`src/mcp.ts` 使用 `textResult`）。
- `test/npm-install.test.mjs` 补判别式断言：本地 workspace 依赖版本必须满足声明 semver 范围；声明下限必须 ≥ 所消费 API 首次版本（kit 0.6.13 / mcp 0.2.5）；注释写清该用例不证明「已发布版本按声明范围可安装」（该面由 `bash scripts/check-release-face.sh --content` 与发布顺序保证）。
- 版本 `0.11.0 → 0.11.1`：无新增可见行为；用例 101 未变。

## 0.11.0 — 2026-12-19（剥离 `@tencent-weixin/openclaw-weixin` 依赖：vendor 14 文件闭包 + 3 个本地 shim）

- **安装面变化**：`dependencies` 删除 `@tencent-weixin/openclaw-weixin: 2.4.10`。此前它作为 peerDependency 拖入
  `openclaw` / `@openclaw/*` / `zod`（本机实测 `node_modules/openclaw` 432M、`@openclaw` 92M、`zod` 8.2M）；
  删除后网关安装/打包不再需要它们。`qrcode-terminal 0.12.0` 与内部依赖保留。
- **vendored 协议层**：把上游 `@tencent-weixin/openclaw-weixin@2.4.10`（MIT）的 14 个 `dist/src/**/*.js` 纯协议文件
  （从 `api/api.js`、`messaging/send.js`、`auth/login-qr.js` 三个入口按相对 import 复算的闭包，约 118.8 KB）
  拷入 `src/vendor/openclaw-weixin/`，保留相对目录结构；附 `LICENSE` 与 `SOURCE.md`（来源版本、文件清单、本地改动、
  升级步骤）。元数据 `package.json` 自持 `ilink_appid: "bot"` 与 `version: "2.4.10"`，线上 wire 行为不变
  （`iLink-App-Id` / `iLink-App-ClientVersion` / `base_info.channel_version` / `parseWeixinApiJson` / `ret=-2`）。
- **3 个本地 shim**（`src/vendor/openclaw-weixin/shims/`）：
  - `account-id.js`：等价 `normalizeAccountId` / `normalizeOptionalAccountId`；
  - `config-mutation.js`：`mutateConfigFile` no-op（闭包里仅登录后的 `triggerWeixinChannelReload` 调用，无宿主配置可改）；
  - `temp-path.js`：`resolvePreferredOpenClawTmpDir` 指向 `<stateDir>/openclaw-weixin/logs/`，不再往 `/tmp/openclaw` 追加。
- **`~/.openclaw` 读取/写入剥离**：`storage/state-dir.js` 改为 `PI_WECHAT_STATE`（默认 `~/.pi/wechat`），不再默认
  读 `~/.openclaw`；登录账号索引读 `<stateDir>/openclaw-weixin/accounts.json`（缺文件返回 `[]`），可选
  `routeTag` / `botAgent` 只从显式 `OPENCLAW_CONFIG` 或 `<stateDir>/openclaw.json` 读，缺省为空值。
- **引用与探针**：`src/gateway.ts`、`src/login-worker.ts` 改相对 import 本地 vendor；`src/vendor-probe.ts` 改探本地
  vendor（`VENDOR_PACKAGE = "src/vendor/openclaw-weixin"`、`PINNED_VENDOR_VERSION = "2.4.10"`、`VENDOR_SURFACE` 本地路径），
  错误提示改为指向 `SOURCE.md` 升级步骤；`src/vendor-shims.d.ts` 去掉旧外部 ambient module 声明（本地 vendor `.js`
  由 tsconfig `allowJs` 推断），`qrcode-terminal` 声明保留。
- **契约/测试**：`tests/contracts/contract-check.mjs` C9 改为断言外部依赖不存在 + vendor 元数据 `version=2.4.10` /
  `ilink_appid=bot`；C10 保留 `getUpdates`/`sendMessageWeixin` 检查并真正 import 本地 vendor 校验 4 个符号；
  `test/fixtures/vendor-stub-hook.mjs` 与 `test/vendor-probe.test.mjs` 改本地 vendor 路径并补 wire 头/`buildBaseInfo`/
  `parseWeixinApiJson` 断言；`test/npm-install.test.mjs` 断言 tarball 带 vendor 文件+LICENSE、安装树不含
  `openclaw`/`@openclaw`/`@tencent-weixin`。用例数保持 101。
- 文档：`README.md` 协议层章节改成 vendor 事实（来源/版本/文件面/3 个 shim/Node 前提/安装面变化）；
  同步 `registry.tsv`、根 `README.md`、`pi-plugins-ecosystem/catalog.json`。

## 0.10.8 — 2026-12-19（默认静音 + context-stale 重试收敛 + homeDir 走 kit）

- **出站默认静音**：`drainOutbox` 只有当本地日历日收到过本人入站消息（`handleInbound` 且 `from` 匹配
  `cfg.userId`）才允许 claim/发送 outbox；否则静默保留队列（不 claim、不发送、不记 `send-failed`），
  当天一旦有入站下一轮即可发。`lastInboundAt` 持久化在既有 `sync.json`（旧文件缺字段兼容；换绑丢游标时
  一并作废）；`drain-once` 改走 `resolveState` 读取该状态。
- **`context-stale` 重试收敛**：默认最多尝试 3 次后移入 `failed/`（`PI_WECHAT_MAX_ATTEMPTS` 正数覆盖）；
  同一轮撞到 `context-stale` 后停止继续尝试 outbox 里其余件（已认领的 digest 原样放回队列），
  避免每轮大量 `send-failed` 日志。普通失败默认不限重试的既有语义不变。
- 测试：`gateway.test.mjs` 补默认静音/当日入站放行/跨日静音/非本人入站不解锁 4 例；
  `context-stale.test.mjs` 补有界尝试与同轮不刷日志 2 例；`state.test.mjs` 补 `lastInboundAt`
  持久化/旧文件兼容/换绑作废；README 环境变量表补 `PI_WECHAT_MAX_ATTEMPTS` 并说明默认静音。

## 0.10.7 — 2026-12-19（注释与旧路径引用清理）

- 清理 `src/config.ts` / `src/main.ts` / `src/mcp.ts` 注释与旧路径引用；无代码/行为变化；用例 94 未变。

## 0.10.6 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 94 未变。

## 0.10.5 — 2026-12-18（描述/README 刷新）

- kit pin 0.6.7 / registry pin 0.1.3（无代码/行为变化）；用例 94 未变。

## 0.10.4 — 2026-12-18（capability-converge3 收口）

- repin kit 0.6.6 / registry 0.1.2（无代码/行为变化）；用例 94 未变。

## 0.10.3 — 2026-12-18（capability-converge2）

- `src/status.ts` 与 `src/main.ts` 的本地 `readJson` 删除，统一走 `pi-plugin-kit` `readJson`（status 侧保持失败返回 null、main 侧保持 `?? {}`）。
- 依赖 pin 同步：`pi-plugin-kit` 0.6.3→0.6.5、`pi-session-registry` 0.1.0→0.1.1。
- 用例 94（未变）。

## 0.10.2 — 2026-12-18

- 审计 JSONL 追加改走 `pi-plugin-kit` 的 `appendAuditLine`（`maxBytes: Number.MAX_SAFE_INTEGER` 保持既有「不轮转」、`{ts, kind, ...fields}` 字段顺序与失败静默）；`pi-plugin-kit` pin 0.6.1 → 0.6.3。
- 用例 93 → 94（新增 `realDeps.log → appendAuditLine` 用例）。

## 0.10.1 — 2026-12-18（名册读面转出 registry）

- 在线名册判据收敛到 `pi-session-registry/lib`：`src/presence.ts` 改为薄包装调用 registry，`src/config.ts` 的 `mailboxRoot` 转出 `registryRoot()`（旧导出名保留）；新增依赖 `pi-session-registry` 0.1.0；`pi-plugin-kit` pin 不变（0.6.1）。
- 用例 93（未变）。

## 0.10.0 — 2026-12-18

- **默认不限重试次数**：出站最大尝试 3 → 不限制（`PI_WECHAT_MAX_ATTEMPTS` 设正数才把消息移进 `failed/`）；
  启动期（尚未成功轮询过）轮询重试上限改由 `PI_WECHAT_STARTUP_POLL_RETRIES`（默认不限制）控制。用例 93（未变）。

## 0.9.0 — 2026-12-16（包根具名导出收窄，破坏性）

- 包根只保留 `renderUnit` / `parseExecStart`（contract-check C19 锚点）与插件/CLI 入口；其余 CLI 内部 helper
  移到 `src/unit.ts` / `src/crash.ts` / `src/exit-codes.ts`（或退为模块内），测试改内部导入；
  同时退掉 `gwPaths`/`path` 两个零消费方 re-export。行为不变。

## 0.8.7 — 2026-12-13

- 发布本版把 0.8.6 之后改的 README 带上 npm（文档与源码一致，代码无行为变化）。
- 依赖 `pi-plugin-kit` 0.6.1。

## 0.8.6 — 2026-12-13

- **出站失败归因（`context_token` 过期不再是黑箱）**：`ret=-2 prepare failed` 实际是**会话级 context_token**
  过期（只能从入站消息刷新），而不是账号凭据失效——实测 `status` 里凭据/心跳全绿时所有出站都被拒。
  - `classifySendError()`：只把 `ret=-2` / `prepare failed` 认成 `context-stale`，其它失败仍是 `send-failed`；
  - 失败落盘 `<stateDir>/context-stale.json`（带 slug/error/hint），发送成功自动清掉；
    `gateway.log` 的 `send-failed` 带 `reason` + `hint`，heartbeat 带 `contextStale`；
  - `status`（与 MCP `wechat_status`）新增 `context: { tokenAgeSec, stale }`：年龄 = `context-tokens.json`
    的 mtime，`stale` 非空 = 最近一次发送就是被 `ret=-2` 拒的。
  - outbox 件照旧保留重试（`attempts` 计数，3 次才进 `failed/`），收到一条入站后自动恢复。
- 文档：README 顶部加「归属 = 本仓唯一真源」，新增这条踩坑记录；SKILL 排障加 `context.stale` 判据；
  hub 侧 README 写明「只经 CLI / outbox 消费」。用例 88 → 93（`test/context-stale.test.mjs` 5 条，含阴性控制）。

## 0.8.5 — 2026-12-12

- 依赖 pin：`pi-plugin-kit` 0.5.0 → 0.6.0、`mcp-stdio-server` 0.2.2 → 0.2.3。
- `src/slug.ts` 改成 gateway 自有语义（删掉「与 pi-auto 同一份算法」的旧注释与动态对拍用例 —— pi-auto 2.0
  已无 `slugFor`，那条对拍长期恒 skip）；`src/state-file.ts` 的原子写委托 kit `writeJsonAtomic`。
- 文档：入站标签口径对齐、`now`/`urgent` 语义修正、SKILL 补前置、版本号与已发布包对齐。

## 未发布（文档）

- README 去本机化：`mcp.json` 片段的 `PI_WECHAT_STATE` 示例改成 `~/.pi/wechat`；「首次落地 / 切流」
  一次性迁移史从 README 移出（README 现在只留中性的「迁移注意」），「硬规则 2」这种本机 rules 编号不再出现；
  散在正文里的环境变量收成一张「变量｜默认｜关掉方式」表（含 `PI_WECHAT_STATE`/`_CREDENTIALS`/`_LEGACY_DIR`/
  `_BASE_URL`/`_QUIET_FROM`/`_QUIET_TO`/`_SYSTEMD`/`_HUB_SLUG`、读名册的 `PI_MAILBOX_DIR` 系列、`PI_CODING_AGENT_DIR`）。
- 迁移史（原 README 记录）：2026-12-04 从旧微信插件一次性切流 —— 旧插件侧 stop 并清 `session.lock` →
  从 `<agent dir>/settings.json` 的 `packages` 移除 `npm:pi-wechat-assistant-plus` → `install` + `login`（首次扫码）→
  用 `status.heartbeatFresh` 与 `gateway.log` 的 `inbound` 验收 → 回滚就 `uninstall` 再把旧插件装回。
  当时踩到的一个坑：iLink 的 `sendmessage` 需要会话 `context_token`，旧插件那份凭据停在 2026-11-12，
  于是它后期一直回 `ret=-2 prepare failed`，失败被吞进 outbox 没人发现；重新配对即恢复。

## 0.8.4 — 2026-12-11

- `mailboxRoot()` 的 `~` 展开与默认家目录改走 `pi-plugin-kit` 的 `expandHome`（`HOME` trim 后优先、`~user` 原样返回），
  删掉本地那份手抄的 `expandHomeTilde`。行为变化只在「`HOME` 与 `os.homedir()` 不一致」时：现在两边算同一个家目录。
  仍**不**跟 `PI_CODING_AGENT_DIR`（契约 D1）；用例 88 不变（+4 条断言钉 `HOME` 口径）。

## 0.8.3 — 2026-12-11

- 依赖 repin：`pi-plugin-kit` 0.4.0 → 0.5.0（代码无变化；避免 npm 树里两份 kit 并存）。

## 0.8.2 — 2026-12-11

- 内容与 0.8.1 **完全相同**（`pi-package` keyword + `skills/wechat-gateway`）：`0.8.1` 发出来时 npm 回了
  `202`（异步处理），版本元数据先可见、tarball 约 10 分钟后才 200，当时判定为半发布态 → 抬 patch 重发。
  两个版本都完整，装哪个都一样；`latest` 会落在 0.8.2。
- 教训：npm 的异步发布只有 `PUT 202` 一条线索（`Your package is being processed`），**别在第 1 分钟就判
  tarball 缺失**；granular token 无 unpublish 权限，抬 patch 是唯一退路，成本是版本号跳一格。

## 0.8.1 — 2026-12-11

**作为 pi 包可被发现（npm keyword `pi-package` + 包内 skill）**

- `package.json` 加 `keywords: ["pi-package", …]` 与 `pi.skills: ["./skills"]`（`files` 同步加 `skills`）：
  pi.dev 的包列表只收录带该 keyword 的 npm 包；之前本包在列表里没有页面（404）。
- 新增 `skills/wechat-gateway/SKILL.md`：三个 MCP 工具的参数与默认值（`priority` 默认 `digest`、
  `wechat_pull` 拉走即已读）、心跳/linger 排障、退出码口径。**只写入口与判据**，部署细节仍指回 README/docs。
- 行为零变化：没有 extension 面，装成 pi 包只意味着「模型多一套用法说明」，服务仍由 systemd 自管。

## 0.8.0 — 2026-12-10

**消息来源标签（notify tag）：`【pi:<source>】` / `【pi:<source>:<kind>】`**

插件注入的消息（唤醒/提醒/投递/交接 kickoff/通道入站）一律以该标签开头，用来**机械区分**
「用户自己敲的话」（无标签）与「哪个插件、因哪件事注入的话」。语法与判据在 `pi-plugin-kit`
（`notifyTag` / `parseNotifyTag` / `tagMessage` / `NOTIFY_TAG_RE`）；`kind:"in"` 是约定：
带标签但内容是人的话（微信等通道转进来的用户输入）。

- 入站前缀 `【微信】` → `【pi:wechat:in】`（人的话，经微信通道进来）；积压件是
  `【pi:wechat:in-stale】 积压 …`。队列里仍存原始正文，标签在 `wechat_pull` 拉取时加。

## 0.7.0 — 2026-12-09

**Changed（默认值不兼容变更）**

- **`hubSlug` 默认值 `"hub"` → `"inbox"`**（`src/config.ts` 的 `PI_WECHAT_HUB_SLUG` 默认、`src/router.ts` 的兜底字面量）：
  无主消息的兜底路由桶此前直接叫另一个项目的名字，本机项目名因此漏进产品语义。`hubSlug` 只是**桶名**
  （路由结果 `slug` → `stateDir/inbox-queue/<slug>/`），不参与任何判据 ⇒ 换默认值不影响路由逻辑。
  **影响面**：没显式设 `PI_WECHAT_HUB_SLUG` 的部署，兜底桶目录名会从 `hub` 变成 `inbox`（已有的
  `inbox-queue/hub/` 不会被自动搬过去）；显式设了的部署零影响。
- 文档：数据流与历史条目里对兜底桶的称呼改中性（不再写「落 hub」）；删掉「等 P2b 建一个专属会话」这类
  内部计划相位号。用例数不变（默认值断言与兜底用例同步改）。
- **旧插件凭据/状态的目录口径收进一处（`legacyPluginDir()`）**：改成 `<agentDir>/wechat-assistant`
  （`agentDir()` = `PI_CODING_AGENT_DIR` 或 `<agent dir>/`），`PI_WECHAT_LEGACY_DIR` 仍优先。此前三处各自
  用 `os.homedir()` / `process.env.HOME` 拼同一段路径，且都不认 `PI_CODING_AGENT_DIR`。行为在默认布局下不变。

## 0.6.3 — 2026-12-09

- 测试夹具与 CHANGELOG 去掉本机私有项目名（slug 路由的样例改成中性目录名，断言同步；用例数不变）。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（此前指向私有开发仓，npm 页面上的链接对读者是 404）。
- 依赖 pin：`pi-plugin-kit` 0.2.1、`mcp-stdio-server` 0.2.1。

## 0.6.2 — 2026-12-09

- `mcp-stdio-server` 依赖 0.1.0 → 0.2.0（`notifications/cancelled` 取消能力只在 0.2.0 里）。
- **启动阶段 poll 退避可观测（审计 A3-P2-3）**：开机时网络还没就绪，iLink `/updates` 会连吃几条
  `TypeError: fetch failed`（实测每天启动各 3 条，之后自愈）。现在「还没成功轮询过」时的失败按 **1s/2s/4s**
  退避（`STARTUP_POLL_RETRIES`/`STARTUP_POLL_BASE_MS`）并记 `poll-retry {attempt, backoffMs}`（与 `poll-failed` 同层），
  3 次之后交回通用退避。连续失败次数进 `heartbeat.json` 的 **`pollFailStreak`**：成功一次归零；
  成功过之后再失败时另写一份 `state:"poll-failing"` 心跳（`pollOkAt` 仍留上次成功时刻，
  所以 `heartbeatFresh` 会随失败变旧，不会被这份心跳骗绿；还没成功过一次时不写心跳）。
  用例 +2：前两次 fetch failed 第三次成功（退避 1s→2s、不记 `notify-start-failed` 终态）、成功后再失败的心跳字段。

## 0.6.1 — 2026-12-09

- `dependencies["pi-plugin-kit"]` 0.1.0 → **0.2.0**（本机同批发布）：kit 0.2.0 新增 `mergeBatch()`，精确 pin 旧版会在同一 install 里并存两份 kit；本包只用到旧叶子函数，行为不变。

## 0.6.0 — 2026-12-08

- **状态文件写委托 `pi-plugin-kit`（新增依赖，精确 pin `0.1.0`）**：`src/state-file.ts` 不再自写 tmp+rename，
  改调 `writeJsonAtomic(file, value, { mode: 0o600 })`。权限口径不变——目录 `0700`、文件 `0600`；建目录那一行
  仍留本地（已发布的 kit 0.1.0 只接文件 `mode`，靠它建目录会得到 0755）。唯一行为差异是失败时抛的错误只带
  目标路径、不带 errno（kit 的失败口径是「不抛，返回 `false`」）。于是同类原子写的第 4 份副本消失。
  发布顺序：`pi-plugin-kit` 与 `mcp-stdio-server` 都要**先于本包**发布（否则安装态报
  `Cannot find package 'pi-plugin-kit'`）。npm 上的 0.5.0 不带这个依赖 ⇒ 抬到 0.6.0 才能重发。

### 用例

- `test/state-mode.test.mjs` 补三组断言：状态目录（含递归中间层）`stat.mode & 0o777 === 0o700`、
  状态文件 `0o600`、两进程并发写同一目标后目标文件仍是完整 JSON 且目录里不留 `.tmp`。
- `test/npm-install.test.mjs`（真 `npm pack` → 安装 → 跑 `.bin`）在**未声明** `pi-plugin-kit` 时红、
  声明后绿——这就是新依赖的阴性控制。

## 0.5.0 — 2026-12-08

（本批内容此前一直挂在 `## Unreleased` 下，0.5.0 实发后补上版本号归到这里。）

- **发布面（2026-12-08 发布前收口，不 bump 版本）**：`repository`/`bugs`/`homepage` 指向 monorepo `xiaquwan1001/pi-plugins`（`directory` = 本目录）；`files` 白名单复核——`test/`、`.pi/` 内部计划、本机绝对路径、截图外泄项都不在 tarball 内；仓库根新增 `scripts/prepublish-scan.mjs`，按真实 `npm pack --dry-run --json` 清单扫隐私模式（本包 0 违规）。
### 行为变化

- `tools/call` 的 `arguments` 不是对象时回 `-32602`（原来按 `{}` 处理）；分发改为并行、stdin 结束后等完
  在途请求再退出（骨架行为）。
- **发布顺序**：先发 `mcp-stdio-server`、再发本包（否则安装态 `mcp` 子命令起不来，其余子命令不受影响）。

### 内部

- **MCP stdio 骨架抽到 `mcp-stdio-server`（审计 §2.6 / PLAN D5.2）**：`src/mcp.ts` 不再自己写换行分帧、
  JSON-RPC 错误码表和 `initialize`/`ping`/`tools/list`/`tools/call` 分发，只留工具表 `MCP_TOOLS`、`callTool`
  与 serverInfo；协议版本常量仍在本文件（C18 靠正则读它与已装 pi-mcp 对拍）。新增依赖
  `mcp-stdio-server: 0.1.0`（工作区内部包）。`handleRequest()` 变 async（只影响调用方 await），断言未改。

- **删除 `mailbox` 投递模式（入站收敛到唯一一条队列）**：`src/mailbox.ts` 整文件删除（`deliverInbox` /
  `writePending` / `drainPending` / `findPidForSlug`），`src/deliver.ts` 只剩 `inbox-queue` 一条落点，
  `drainDelivered` 与 `pending/` 补投路径一并移除。理由：线上自 2026-12-06 起一直跑
  `PI_WECHAT_DELIVER=queue`（`wechat_pull` 拉取），mailbox 分支只剩 presence 依赖与一条没人验证的补投路径；
  跨进程注入交互会话本来只有 pi-mailbox 一条通道，网关不必自己再实现一半。
  - 环境变量 `PI_WECHAT_DELIVER` 退役：设成 `queue` 静默无感（行为一致），设成别的值只在 stderr 提示一次
    「已失效」；systemd 模板里那行同步删掉（已装单元里的旧行留着也无害）。
  - `GatewayConfig` 去掉 `delivery` / `mailboxDir` / `inboxTtlMs`；`presenceDir` 保留（只给 `status.online`
    与 `wechat_send pid=` 查名册，不参与投递）。`src/presence.ts` 承接 `listPresence`。
  - `status` 载荷：`delivery:{mode,queue}` → `inbound:{queue, legacyPending}`（`legacyPending` 只列历史遗留，
    2026-12-07 起不再写入）。
  - 测试 84 条全过：mailbox 模式用例删除或改写成队列语义（连发多条不覆盖、引用路由不看在线、status 不再报 mode）。

- **systemd 单元模板化（审计 §1.1）**：`systemd/pi-wechat-gateway.service` 不再带本机路径/代理（`7890`、
  `pi-plugins`、no_proxy 域名），改成占位符 `@NODE@` / `@PKG_ROOT@` / `@BIN@` 的模板；`install` 读模板、用
  `process.execPath` + 包根渲染成 `~/.config/systemd/user/pi-wechat-gateway.service`，`ExecStart` 指向
  `bin/pi-wechat-gateway.mjs`，写完再自检盘上那行 `ExecStart` 的目标真实存在（缺则删单元 + `disable` + exit 78）。
- **首装引导 + linger（审计 §1.1）**：`install` 成功打印 login → start → status 三步与
  `loginctl enable-linger $USER`（不 enable linger 时注销后服务会被 systemd 停掉），README 安装节同步；
  systemd 不可用时 exit 4 + 人话（给出 `pi-wechat-gateway run` 退路，不写半成品单元）。
- **退出码统一（审计 §2.10）**：命名常量 `EXIT_OK/FAILURE/USAGE/PRECONDITION/ENV/CONFIG`，口径 0/1/2/3/4/78；
  无凭据缺配对、单元未装 → 3（前置），systemd 不可用 → 4，vendor 探针缺符号 → 78（配置）。
  单元 `RestartPreventExitStatus` 随之从 `3 4` 改成 `3 78`（配置错重启不会自愈，别空转）。
- **元数据（审计 §2.8）**：补 `exports`（`.` → `src/main.ts`），`repository` 改 monorepo +
  `directory: "pi-wechat-gateway"`，`homepage`/`bugs` 同步。
- 测试 87 → 91：单元渲染（无本机路径、`ExecStart` 目标存在、阴性控制）、首装引导顺序、install 无 systemd 的退出码。

## 0.4.1 — 2026-12-06

- **状态/队列文件改为 0600、目录 0700**：新增 `src/state-file.ts`（`ensureStateDir()` / `writeStateJson()`，
  tmp+rename），替换 11 处裸 `writeFileSync`。状态与队列 JSON 含完整聊天正文，此前走 `0666 & ~umask`
  （常见 0644）＝同机其它用户可读。与 pi-mailbox 的跨进程契约（文件名形状与 `text`/`from`/`ts`/`expiresAt`）
  未动，用例显式锁住；已有老目录/老文件不会就地 chmod（只对新建生效）。
- **崩溃兜底 + systemd 自愈**：`uncaughtException` / `unhandledRejection` 记一行 JSON 到 stderr（进 journal）
  后 `exit(1)`，不吞也不忽略；unit 由 `Restart=on-failure` + `StartLimitBurst=3` 改为 `Restart=always` +
  `StartLimitBurst=10`——单通道网关停了就是全仓收不到微信，忙时连崩 4 次不该被钉在 `failed`。
- **配置类失败不空转重启（复核修正）**：unit 加 `RestartPreventExitStatus=3 4`。无凭据/没配对（exit 3）、
  vendor 探针缺符号（exit 4）重启也不会自愈，此前在 `always` 下会空转约 11 次 × 10s 才进 `failed`，
  这 110 秒全仓收不到消息、journal 只重复同一句原因；现在直接 `failed` 等人跑 `login` / `npm install`。
  `test/crash.test.mjs` 另加一条一致性用例：`run` 缺凭据必须真的 exit 3，unit 认的数字不会与实际脱钩。
- 测试 73 → 87 条：`test/state-mode.test.mjs`（7）、`test/crash.test.mjs`（5 → 7），各有阴性对照。
  只改仓内 unit，未 daemon-reload / 未重装到线上服务，生效需人跑 `pi-wechat-gateway install`。

## 0.4.0 — 2026-12-06

- **投递适配器（解耦 pi-mailbox）**：新增 `src/deliver.ts`，入站落点由 `PI_WECHAT_DELIVER` 决定。
  `mailbox`（默认，线上 systemd 服务不变：在线进 `inbox/<pid>/`、离线落 `pending/`）；
  `queue` 落 `<stateDir>/inbox-queue/<slug>/<到达毫秒>-<seq>.json`（`slug`/`text`/`sentAt`/`arrivedAt`），
  **不读 presence**，消费方拉走 = 原子 rename 到 `inbox-queue-read/<slug>/`。认不出的值一律当 `mailbox`。
- `status` 增加 `delivery: { mode, queue: { depth, slugs[] } }`；`status` 载荷抽到 `src/status.ts`，
  CLI 与 MCP 共用同一份，不再各说一套。
- **stdio MCP server**：`pi-wechat-gateway mcp`，工具 `wechat_send` / `wechat_pull` / `wechat_status`。
  协议照 `@earendil-works/pi-mcp@1.8.0` 客户端实现：换行分隔 JSON-RPC 2.0、`initialize` 回客户端
  `SUPPORTED_PROTOCOL_VERSIONS` 里的版本、`tools/list` 带 `inputSchema`、`tools/call` 回 `{content:[...]}`、
  `ping` 回 `{}`；零新增依赖。与 daemon 只通过 `stateDir` 里的文件协作（发送落 outbox，拉取 rename 队列）。
- **独立 CLI 包 / 打包可安装性**：`bin` 从 `src/main.ts` 改为 `bin/pi-wechat-gateway.mjs`（薄包装器：
  `register()` + `stripTypeScriptTypes()` 擦类型后 import 源码）。原因实测：Node 拒绝剥离 node_modules 下的
  `.ts`（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），原 bin 在 `npm i -g` 后必崩；仓库内
  `node src/main.ts run`（systemd unit）与 `~/.local/bin` 软链路径不受影响。包装器 shebang 用
  `--disable-warning=ExperimentalWarning` 定向压掉那一条警告（不用全局屏蔽）。`files` 补 `bin`/`docs`，
  `keywords` 补 `mcp`/`cli`；`check` 脚本加包装器语法检查。
- **运行环境要求**：包装器依赖 `node:module` 的 `stripTypeScriptTypes`，需要带 TypeScript 支持的 Node 构建
  （官方二进制 / fnm / pi 自带的都行；部分发行版打包的 node 没编入 TypeScript 支持，跑起来报 `ERR_NO_TYPESCRIPT`）。
  遇到这种 Node 时包装器直接打出可执行文件与版本并 `exit 78`，不再抛无头异常。systemd unit 增加
  `PI_WECHAT_DELIVER=queue`（入站进队列，由 `wechat_pull` 拉取）。
- README：npm 安装（含入口说明）、命令/退出码、`PI_WECHAT_DELIVER` 两种模式对照、MCP 工具表与
  `mcp.json` 接线片段。
- 测试 53 → 73 条：新增 `test/deliver.test.mjs`（7）、`test/mcp.test.mjs`（10，含用 pi 客户端自己的
  `McpClient` + `StdioTransport` 打通握手）、`test/npm-install.test.mjs`（2：真实
  `npm pack → npm install → .bin/… status`＋MCP 握手；以及「systemd unit 仍指 src/main.ts」的零变更门禁），
  `config`/`ops` 各补默认模式与 status 的断言。

## 0.3.2 — 2026-12-06

- **发送返回体形状校验**：`realDeps.sendText` 调完第三方 `sendMessageWeixin` 后要求返回
  `{ messageId: string }`（上游契约），结构变了当 `send-failed` 抛出，而不是把 `undefined` 当成功。
  校验抽成纯函数 `assertSendResult`，新增 5 条断言。
- 新增 `.github/workflows/ci.yml`（install + `npm run validate`）；CI 固定 `TZ=Asia/Shanghai`（用例断言本地时间格式，UTC runner 上 5 条红）。

## 0.3.1 — 2026-12-05

- **响亮失败**：`run` / `drain-once` 在第三方微信 SDK 的接口与锁定版本不匹配时**拒绝启动**——
  stderr 列出缺的符号（`getUpdates` / `sendMessageWeixin` / `notifyStart` / `notifyStop`）与回锁定版本的命令，
  退出码 **4**（此前是一边 `poll-failed` 退避一边静默收不到消息）。依赖由 `^2.4.10` 收紧为精确 `2.4.10`，
  `npm run validate` 加一条 import 冒烟。

## 0.3.0 — 2026-12-05

- **slug 口径与 pi-auto 统一**：`src/slug.ts` 从 `path.basename()` 改为「相对 $HOME 的路径，
  非 `[A-Za-z0-9_-]` 压成 `-`」（与 pi-auto `extensions/pi-auto.ts:slugFor` 同一份算法）。
  影响：`$HOME` 下第一层目录的 slug 不变（`~/<dir>` → `<dir>`），
  多层/`$HOME` 外的目录从「只取最后一段」变成完整相对路径（`/tmp/a/b`：`b` → `tmp-a-b`）。
  为什么要改：pi-auto 用这个 slug 命名 tmux 会话与 `retired/<slug>.json`，用户看到的也是它；
  两边不一致会让网关把消息投到错的会话（或找不到会话）。
- 跨包对拍测试重写：直接 import pi-auto 的实现逐字比对，拿不到时**显式 skip**。
  此前对拍对象是已退役的 `boot-agents/extensions/nightly.ts`，`import` 失败被 `catch {}` 吞掉
  ⇒ 测试名写着「同口径」但从未真正比对（2026-12-05 插件质量审计）。
- 测试夹具改用 `$HOME` 下目录（slug 语义如此），45 条全绿。

## 0.2.1

- 换绑/多账号：游标归属判定、`credentials clear` 墓碑、换 bot 后丢弃旧 context token。

## 0.2.0

- 一条微信通道多会话：引用 `>[slug]` > `@slug` > 最近提问 > hub 路由；出站 outbox（节流/免打扰/
  失败重试）、入站 pi-mailbox 投递（前缀 `【微信】`、积压自报年龄、`expiresAt`）；单实例 systemd 服务。
