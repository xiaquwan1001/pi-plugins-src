# pi-wechat-gateway

**一条微信通道，多个 Pi 会话**，一个**独立 CLI 包**（没有 pi 扩展面：装它不需要 Pi，也不需要 pi-mailbox）。
出站：任何程序往 `outbox/` 落一个 JSON，网关是唯一发送者；入站：网关按引用/前缀路由到某个 slug，落进
**纯文件队列** `inbox-queue/`，由消费方（MCP `wechat_pull`，或任何读文件的程序）自己拉走。
网关**不依赖 pi-mailbox**：跨进程注入到交互会话是 pi-mailbox 的事，网关只管把消息按 slug 排好队。

**归属（2026-12-13 定）：本仓 = 唯一真源。** 代码、协议适配、测试门禁、双远端（GitHub + USTC）与 npm
发布都在本机 monorepo 的 `pi-wechat-gateway/` 目录（`<repo>/pi-wechat-gateway`）。别的仓（`pi-hub`、`pi-auto`、任何会话脚本）都是**消费者**：
只用本包发布的 CLI（`pi-wechat-gateway send …`）或 README 冻结的 `outbox/` 文件面，**不 import `src/`、
不复制 vendor 适配**。理由是它是机器级基础设施：一条通道、一个长轮询、一份凭据（`~/.pi/wechat`）、
一个 systemd 单元，换 iLink 协议或修 `ret=-2` 这类问题只该在一个仓发生一次。

**也是一个 pi 包（`pi install npm:pi-wechat-gateway`，0.8.1 起）**：包内 `skills/wechat-gateway` 是给模型的
用法与判据（三个 MCP 工具、`digest`/`now`/`urgent`、拉走即已读、心跳排障）。装成 pi 包只是把这套说明
交给模型；服务本体仍然是你自己 `npm i -g` + `pi-wechat-gateway install` 起的 systemd 单元（pi 不代管）。

## 安装

```bash
npm i -g pi-wechat-gateway        # Node >= 22.19；无构建步骤（源码就是 .ts，Node 运行时擦类型）
pi-wechat-gateway install         # 写 systemd user 单元 + ~/.local/bin 符号链接并 enable
```

装好之后按 **login → start → status** 三步走（`install` 结束时打印的就是这三步）：

```bash
pi-wechat-gateway login           # 1. 扫码配对（第一次必须做；成功后会自动 start）
pi-wechat-gateway start           # 2. login 已经拉起来了就跳过
pi-wechat-gateway status          # 3. 看到 heartbeatFresh=true 才算真的好
```

**另必做一步（漏了等于没装）**：`systemd --user` 默认只随登录会话存活，**退出登录就停**；网关是单通道，
停 = 所有 Pi 会话都收不到微信。要它常驻：

```bash
loginctl enable-linger $USER      # 开机即起 user manager，不随 logout 停
```

排障一行：`systemctl --user status pi-wechat-gateway` / `journalctl --user -u pi-wechat-gateway -n 50`。

**发布顺序**：MCP 子命令的协议骨架来自工作区内部包 `mcp-stdio-server`，状态文件的原子写来自
`pi-plugin-kit`（两者都在 `dependencies` 里用 caret 范围 `^x.y.z`，内部 API 不兼容变更或采用新导出时抬下限）。发布时必须**先发这两个包、再发本包**；直接
`npm publish` 本包会让安装态下 `pi-wechat-gateway mcp` 崩在 `Cannot find package 'mcp-stdio-server'`、
所有子命令崩在 `Cannot find package 'pi-plugin-kit'`。`dependencies` 用 caret 范围（`mcp-stdio-server ^0.2.5` / `pi-plugin-kit ^0.6.13`）；
只在内部 API 不兼容变更或采用新导出时抬下限，兼容补丁自动跟上。

不装 systemd 也行：`pi-wechat-gateway run` 前台跑（一个账号只能有一个长轮询）；`install` 在没有可用
systemd user 会话时**直接拒绝**（退出码 4）并给出这条退路，不会留下起不来的单元。

`install` 生成的是**按运行态渲染的单元**（`WorkingDirectory` = 本包根目录，`ExecStart` = 当前 `node` +
包内 `bin/pi-wechat-gateway.mjs run`），写完还会自检一次 ExecStart 指向的文件确实存在，不存在就删掉单元并
报错（退出码 78）。仓库里的 `systemd/pi-wechat-gateway.service` 只是**模板/示例**（占位符 `@NODE@` /
`@PKG_ROOT@` / `@BIN@`），里面没有本机路径。代理与 `no_proxy` 不写进单元，放你自己的
`~/.config/pi-wechat-gateway.env`（单元里是 `EnvironmentFile=-%h/.config/pi-wechat-gateway.env`，文件不存在
也不报错）。

**关于入口**：包里的 `bin` 是 `bin/pi-wechat-gateway.mjs`（薄包装器），它调 `pi-plugin-kit` 的 `registerTsStrip`
注册一个「擦类型」loader 再 `import ../src/main.ts`。之所以不能直接 `bin: src/main.ts`：Node 的类型剥离拒绝 node_modules 下的 `.ts`
（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），`npm i -g` 后 CLI 会直接崩（`test/npm-install.test.mjs`
把 `npm pack → npm install → status` 做成了门禁），systemd 单元也因此走同一个包装器。
`exports` 只给 `"."`（= `./src/main.ts`）。**2026-12-16 入口收窄**：CLI 内部 helper 不再从包根暴露 ——
systemd 单元纯函数在 `src/unit.ts`、崩溃兜底在 `src/crash.ts`、退出码在 `src/exit-codes.ts`
（CLI 与用例直接 import 内部模块）；`src/main.ts` 只留 CLI 执行入口与 C19 契约门读的 `renderUnit`/`parseExecStart`
两个锚点，`src/` 下其余文件不是公开 API。
pi-mailbox **不是**依赖：入站只写自己的队列，读写名册只影响 `status.online` 与 `wechat_send pid=`。

## 命令

```bash
pi-wechat-gateway status                     # 服务/心跳/凭据/入站队列深度/outbox/在线会话（JSON）
pi-wechat-gateway send <slug> [<text…>] [--file=<本机路径>] [--priority=digest|now|urgent] [--reply]
pi-wechat-gateway drain-once                 # 只跑一轮发送（排查发送失败用）
pi-wechat-gateway mcp                        # stdio MCP server（见下）
pi-wechat-gateway start|stop|restart [--wait=20]
pi-wechat-gateway login [--no-wait] | logout [--yes]
pi-wechat-gateway login-status | login-code <数字>
pi-wechat-gateway install | uninstall | run | help
```

**退出码**（全包统一口径）：`0` 成功 ／ `1` 操作失败（systemctl/配对进程本身报错，可能自愈）／
`2` 用法错（参数不对、非交互终端缺 `--yes`）／`3` 前置不满足（没凭据、单元没装 —— 跑一条命令就能解决）／
`4` 环境不可用（没有 systemd user 会话、systemd 操作失败）／`78` 配置错（vendor 协议层探针缺符号、
当前 node 没有内置 TypeScript 支持、生成的单元自检失败）。

## 入站投递：只有一条路

路由后落 `<stateDir>/inbox-queue/<slug>/<到达毫秒>-<seq>.json`，含 `slug`/`text`/`sentAt`/`arrivedAt`，
**不读 presence**。消费方自己拉（MCP `wechat_pull`，或任何读文件的程序）；拉走 = 原子 rename 到
`inbox-queue-read/<slug>/`，两个消费者抢同一条也只会有一个人拿到。

`status` 的 `inbound.queue.depth` 是还没被拉走的条数，`inbound.legacyPending` 只列历史遗留的
`pending/`（2026-12-07 删掉 mailbox 模式后不再写入）。

> **2026-12-07 变更**：`PI_WECHAT_DELIVER`（`mailbox`｜`queue`）已退役 —— 入站不再写 pi-mailbox 信箱、
> 也不再落 `pending/` 补投。设成 `queue` 完全无感（行为本来就一样），设成别的值只在 stderr 提示一句「已失效」。
> 需要把消息注入到某个正在跑的 TUI 会话，仍由 pi-mailbox 那条通道负责（`bin/mailbox-send`），与本包无关。

## MCP server（stdio）

`pi-wechat-gateway mcp` 起一个 stdio MCP server（协议照 `@earendil-works/pi-mcp` 客户端实现；换行分帧 /
错误码 / `initialize`·`tools/list`·`tools/call` 分发走工作区内部包 `mcp-stdio-server`，本包只留工具表与
`callTool`）：stdout 只有换行分隔的 JSON-RPC 2.0，诊断一律进 stderr。它与 daemon 是**同一 `stateDir` 的两个进程，只通过文件协作**
（发送 = 落 outbox；拉取 = rename 队列文件），互不 import 运行时状态。

| 工具 | 参数 | 作用 |
|---|---|---|
| `wechat_send` | `slug` 或 `pid`（二选一）+ `text` 或 `file`（至少一个），可选 `priority`/`reply` | 往 outbox 落一条，由 daemon 发出（`[slug]` 前缀）；`file` 是本机路径（绝对或 `~/…`），图片/视频/文件附件由网关上传 CDN 后发送，`text` 作 caption |
| `wechat_pull` | 可选 `slug`/`limit`（默认 20） | 拉 `inbox-queue` 里的入站消息并标记已读；前缀（含积压年龄）按拉取时刻算 |
| `wechat_status` | — | 与 CLI `status` 同一份 JSON 载荷（`inbound.queue` / `outbox` / `online`…） |

接进 pi 的配置片段（写进 `<agent dir>/mcp.json` 的 `mcpServers`，由 L0 接线）：

```json
"wechat": {
  "command": "pi-wechat-gateway",
  "args": ["mcp"],
  "env": { "PI_WECHAT_STATE": "~/.pi/wechat" },
  "description": "微信网关：wechat_send / wechat_pull / wechat_status"
}
```

注意：`wechat_pull` 只读 `inbox-queue`；队列空就是没人给你发过消息（或已经被别的消费者拉走）。

![cli](docs/demo.png)

*实机截图：`pi-wechat-gateway` 的子命令（登录/发消息/路由/服务管理都在这一个入口）。*

## 协议层（vendored，0.11.0 起）

协议层来自腾讯官方 `@tencent-weixin/openclaw-weixin` **2.4.10**（MIT）的**纯协议文件闭包**，已 vendor 到本包
`src/vendor/openclaw-weixin/`：20 个 `dist/src/**/*.js` 文件（保留上游相对目录结构）+ 3 个本地 shim
（`shims/account-id.js`、`shims/config-mutation.js`、`shims/temp-path.js`）+ `LICENSE` + `SOURCE.md`。
本包**不再声明/安装** `@tencent-weixin/openclaw-weixin`（旧依赖会经 peerDependency 拖入 `openclaw` /
`@openclaw/*` / `zod` 等数百 MB 的 OpenClaw 宿主包）；安装面只剩内部包与 `qrcode-terminal`。
来源版本、完整文件清单、相对上游的本地改动与升级步骤见 `src/vendor/openclaw-weixin/SOURCE.md`。

| 用到的本地 vendor 文件 | 说明 |
|---|---|
| `dist/src/api/api.js` + `api/types.js` | iLink 请求头（`iLink-App-Id: bot`、`iLink-App-ClientVersion` 由 vendor 版本 `2.4.10` 算出）、`getUpdates` / `notifyStart` / `notifyStop`、`parseWeixinApiJson`、`ret=-2` 语义 |
| `dist/src/messaging/send.js`（及其闭包 inbox/quote/markdown 等） | `sendMessageWeixin` 文本发送与返回体 `{ messageId, serverMessageId? }` |
| `dist/src/messaging/send-media.js` + `cdn/*` + `media/mime.js` | `sendWeixinMediaFile` 按 MIME 上传 CDN 并发图片/视频/文件附件（音频类按文件发） |
| `dist/src/auth/login-qr.js`（及其闭包 accounts/pairing） | `startWeixinLoginWithQr` / `waitForWeixinLogin` 扫码配对 |
| `dist/src/util/logger.js`、`storage/state-dir.js`、`random.js`、`redact.js` | 日志 / 状态目录 / ID / 脱敏 |

本地适配（不改变线上 wire 行为）：

- 3 个 `openclaw/plugin-sdk/*` 依赖由本地 shim 顶替：`normalizeAccountId` 等价实现；`mutateConfigFile` 为 no-op
  （闭包里只有登录后的 `triggerWeixinChannelReload` 调它，独立网关没有 OpenClaw 宿主配置）；`resolvePreferredOpenClawTmpDir`
  指向 `<stateDir>/openclaw-weixin/logs/`，不再写公共 `/tmp/openclaw`。
- `storage/state-dir.js` 改读 `PI_WECHAT_STATE`（默认 `~/.pi/wechat`），不再读 `~/.openclaw`；可选配置
  `channels["openclaw-weixin"].routeTag/botAgent` 只从显式 `OPENCLAW_CONFIG` 或 `<stateDir>/openclaw.json` 读，
  缺省为空（不发 `SKRouteTag`，`bot_agent` 用上游默认 `OpenClaw`）；登录账号索引读 `<stateDir>/openclaw-weixin/accounts.json`，
  缺文件返回 `[]`。
- **Node 前提**：Node >= 22.19（无构建步骤；`.ts` 擦类型 + vendor `.js` 直接运行）。

## 数据流

```
会话 A ──写──> ~/.pi/wechat/outbox/*.json
                        │  (网关唯一发送者：节流、免打扰、重试)
                        ▼
                   微信（[slug] 前缀）
                        │  用户回复：引用 or @slug
                        ▼
           路由：引用文本里的 [slug] > @slug > 最近一条 requiresReply > 兜底桶（默认 inbox）
                        │
                        ▼
     ~/.pi/wechat/inbox-queue/<slug>/<ts>-<seq>.json → wechat_pull / 任何读文件的程序
```

## 入站消息在会话里长什么样

前缀是 `【pi:wechat:in】`（`src/router.ts` 的 `INBOUND_TAG = notifyTag("wechat", "in")`；落点会话本身就是按 slug
路由出来的，正文里再带 slug 是噪音）；**积压补投的消息自报年龄**，不会伪装成「刚说的」：

| 情况 | 拉取时拼出的文本 |
|---|---|
| 正常（≤10 分钟） | `【pi:wechat:in】 跑一下测试` |
| 压了超过 10 分钟（没人拉 / 网关停机后补回） | `【pi:wechat:in-stale】 积压 3 小时（12-04 09:00 发出）→ 先确认是否仍要执行：跑一下测试` |

- 年龄优先用消息自带的 `create_time_ms`（网关重启后 `getUpdates` 补回的历史消息靠它认年龄），
  不可信（缺失/未来/超过 14 天）才退回「收到时刻」；
- 队列里存**原始正文 + 发送时刻**，拉取那一刻重算年龄：压一晚的消息一定带「积压」标记；
- 一条一个文件（文件名以到达毫秒开头，按名排序即投递顺序）。

这些阈值都能用环境变量改，全部开关在下面的[环境变量](#环境变量)表里。

## 环境变量

`<stateDir>` 默认为 `~/.pi/wechat`（由 `PI_WECHAT_STATE` 决定），`<agentDir>` 默认为 `<agent dir>/`。

| 变量 | 默认 | 关掉 / 改法 |
|---|---|---|
| `PI_WECHAT_STATE` | `~/.pi/wechat` | 换成任意路径即改落盘根（outbox / 队列 / 凭据 / 日志都跟它走）；换根等于新开一套，旧队列不会被读 |
| `PI_WECHAT_CREDENTIALS` | `<stateDir>/credentials.json`；该文件不存在且**无墓碑**时退回 `<agentDir>/wechat-assistant/credentials.json` | 指向别处的凭据文件；想彻底断掉旧插件那份凭据就 `pi-wechat-gateway logout`（写墓碑 `credentials.cleared`） |
| `PI_WECHAT_LEGACY_DIR` | `<agentDir>/wechat-assistant` | 只用于读旧插件凭据、平移旧游标、`logout` 时提示旧凭据位置；不迁移就别设 |
| `PI_CODING_AGENT_DIR` | `<agent dir>/` | 宿主（pi 或 pi-plugin-kit）的 agent 目录，本包只借它算 `<agentDir>`；一般不要单独为本包设 |
| `PI_WECHAT_BASE_URL` | 凭据里的 `baseUrl`，都没有则 `https://ilinkai.weixin.qq.com` | 换协议端点；删掉即回上面的顺序 |
| `PI_WECHAT_QUIET_FROM` | `23:40` | 免打扰窗口起点，`HH:MM`；与 `QUIET_TO` 设成同一时刻 = 窗口为空（关掉免打扰） |
| `PI_WECHAT_QUIET_TO` | `07:30` | 免打扰窗口终点，`HH:MM`（可跨零点）；同上 |
| `PI_WECHAT_THROTTLE_MS` | `1500` | 出站最小间隔；`0` = 不节流（空/非法值回落默认） |
| `PI_WECHAT_CDN_BASE_URL` | 凭据里的 `cdnBaseUrl`，都没有则 `https://novac2c.cdn.weixin.qq.com/c2c` | 附件上传/下载的 CDN 基址 |
| `PI_WECHAT_RATE_LIMIT_COOLDOWN_MS` | `1800000`（30 min） | 命中 `rate-limited`（`ret=-2` 且刚入站刷新过 token）后，无新入站时最长等多久再试；`0` = 不等待直接重试 |
| `PI_WECHAT_POLL_TIMEOUT_MS` | `35000` | 长轮询客户端超时；`0` = 不设客户端超时（只靠服务端断） |
| `PI_WECHAT_REPLY_TTL_MS` | `1800000`（30 min） | 「最近提问」路由有效期；`0` = 关掉该路由（回复只能靠引用或 `@slug`） |
| `PI_WECHAT_STALE_AFTER_MS` | `600000`（10 min） | 超过这个年龄的入站标「积压」；调大 = 更少标，设到很大即等同不标 |
| `PI_WECHAT_HUB_SLUG` | `inbox` | 兜底桶 slug（认不出引用/前缀的消息落这里） |
| `PI_WECHAT_MAX_ATTEMPTS` | 未设置（普通失败不限制；`context-stale` 默认 3 次；`rate-limited` 不计数） | 出站最大尝试次数，设正数后到顶移进 `failed/`（对普通失败与 `context-stale` 生效）；`0`/空/非法值回落默认 |
| `PI_WECHAT_SYSTEMD` | 未设置（= 启用） | `off` = 完全不碰 systemd，只能用 `pi-wechat-gateway run` 前台跑；测试/沙箱也必须设它 |
| `PI_MAILBOX_DIR` | `<agent dir>/mailbox` | 只影响 `status.online` 与 `wechat_send pid=` 读哪份 presence 名册，**不改投递行为**；想恢复默认就删掉 |
| `PI_AUTO_MAILBOX_DIR` | 未设置（旧名，读序在 `PI_MAILBOX_DIR` 之后） | pi-auto 旧版的变量名，保留只读；新配置别用它，删掉即回默认 |
| `PI_WECHAT_MAILBOX` | 未设置（只读别名，读序最低） | 本仓早期用过的名字，别处读方不认；不设即为默认 |
| `PI_WECHAT_DELIVER` | 未设置（**已退役**） | 删掉即可：入站只有 `<stateDir>/inbox-queue` 一条路；设 `queue` 静默，设成别的值只在 stderr 提示一句「已失效」 |

## 出站消息格式

```json
{ "id": "…", "slug": "my-project", "cwd": "<home>/my-project",
  "text": "构建失败，需要你确认是否回滚", "priority": "urgent", "requiresReply": true,
  "createdAt": "2026-12-04T10:00:00.000Z" }
```

- 可选 `"file": "/abs/path/to/report.zip"`：网关校验文件存在后走官方 `sendWeixinMediaFile`（图片/视频/文件按 MIME 上传 CDN，`text` 作 caption 并带 `[slug]` 前缀）；附件不参与 `digest` 文本合并，缺文件按普通 `send-failed` 留队重试。

- **默认静音（当天有入站才放行）**：`drainOutbox` 先看本地日历日是否收到过本人入站消息
  （`handleInbound` 且 `from` 匹配 `cfg.userId`，落盘在 `sync.json` 的 `lastInboundAt`）；
  当天没有入站就静默保留 outbox（不 claim、不发送、不记 `send-failed`），一旦当天有入站下一轮即可发。
  跨本地日历日（昨天入站）同样视为没有入站。
- `priority=urgent` 永远发（在放行前提下）；`now` / `digest` 在免打扰窗口（默认 **23:40–07:30**）只排队；
- 多条 `digest` 合并成一条发出（`\n---\n` 分隔）；
- `requiresReply=true` 会把该会话记为「最近提问」：用户不引用、不带前缀直接回，也回到它（TTL 30 min）；
- 普通发送失败默认不限制重试（`PI_WECHAT_MAX_ATTEMPTS` 设正数才落 `failed/`）；`context-stale` 默认最多
  尝试 3 次后落 `failed/`；`rate-limited`（频控/会话回复配额）不累计 attempts、不落 `failed`，整批停发到
  新入站刷新会话或冷却结束。同一轮撞到 `context-stale` / `rate-limited` 后都会停止尝试其余件（避免刷日志）。

## 日常运维（装好之后）

```bash
pi-wechat-gateway status                     # 服务/心跳/队列/凭据/在线会话/待投递（JSON）
pi-wechat-gateway start [--wait=20]          # 启动并等心跳变新鲜（旧心跳不算，见下）
pi-wechat-gateway stop
pi-wechat-gateway restart [--wait=20]
pi-wechat-gateway login [--no-wait]          # 扫码配对：停网关 → 二维码 + 链接 → 成功后自动拉起
pi-wechat-gateway logout [--yes]             # 停网关 + 删凭据与游标 + 写墓碑
pi-wechat-gateway send <slug> [<text…>] [--file=<本机路径>] [--priority=digest|now|urgent] [--reply]
pi-wechat-gateway drain-once                 # 只跑一轮发送（排查发送失败用）
pi-wechat-gateway login-status | login-code <数字>   # 配对过程中的状态/验证码
pi-wechat-gateway run                        # 前台跑（systemd ExecStart）
pi-wechat-gateway install | uninstall
```

`login` 的输出形如（二维码是终端块字符，`qrcode-terminal` 渲染，手机直接扫）：

```
▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄
█ ▄▄▄▄▄ █▄▄██████▄ █▄▀█▄  ▀▄█▀█ ▄▄▄▄▄ █
...
链接：https://liteapp.weixin.qq.com/q/…?qrcode=…&bot_type=3
手机微信若要求输入数字：pi-wechat-gateway login-code <数字>
```

语义与坑：

- **`start`/`restart` 的 `--wait` 认「启动之后的新心跳」**：重启瞬间磁盘上还躺着上个进程 30 秒前的心跳，
  只判「新鲜」会假绿（已踩）。
- **`login` 先停网关**（配对期间不能有两个长轮询），成功后自动 `start`；`--no-wait` 只出二维码就返回。
  Ctrl-C 只退出本命令，配对子进程会自己超时（480s）。
- **`logout` 写墓碑 `~/.pi/wechat/credentials.cleared`**：否则 `loadConfig` 会退回去读旧插件那份
  （可能已解绑），表现是「清了却还在轮询 / 一直 `-2`」。重配成功（`login-worker` 写新凭据）自动删墓碑。
- **`start`/`restart` 先 `systemctl --user reset-failed`**：短时间内反复重启会触发 systemd 启动限流，
  单元停在 `failed`，后续 `start` 只会打一行提示（网关静默停着，微信那边就是没反应）。
- 退出码：`0` 成功 / `1` 操作失败 / `2` 用法错 / `3` 前置不满足（没凭据、单元没装）/ `4` 环境不可用（没有
  systemd user 会话）/ `78` 配置错（vendor 探针缺符号等）。
- 单测里 **`PI_WECHAT_SYSTEMD=off`**：systemd user manager 是按用户的，不受 `HOME` 隔离，测试真调
  `systemctl` 会停掉生产网关（2026-12-04 被 `ops.test` 的 clear 用例实锤过一次）。

## 迁移注意（从别的微信桥接切过来时）

前置：**同一账号绝不能同时跑两个长轮询**（游标会互相踩，消息会丢）。所以顺序是「先停旧的，再起新的」。

1. 停掉原来那个桥：把它自己的 `session.lock` 清到不存在（例如 `ls <agentDir>/<旧插件目录>/session.lock`），
   并确认它的进程已经退出；
2. 如果那个桥是通过 pi 的 `packages` 装的，先从 `<agent dir>/settings.json` 的 `packages` 移除它
   （有的包会把上游依赖一起带进来，留着等于两个桥在抢同一个账号）；
3. `pi-wechat-gateway install && pi-wechat-gateway login`（首次要扫码）；
4. 验证：`status` 里 `heartbeatFresh=true`，自己发一条消息，`<stateDir>/gateway.log` 里应出现 `inbound`；
5. 回滚：`pi-wechat-gateway uninstall`，再把旧插件装回 `packages` 并启动它。

本包只**读**旧插件的布局（`<agentDir>/wechat-assistant/`，`PI_WECHAT_LEGACY_DIR` 可覆盖），用来读旧凭据、
平移旧游标、`logout` 时提示位置；它不接管、也不停旧插件的进程和锁。

**配对机制**：官方流程会读 stdin，所以配对跑在独立子进程里，stdin 接 `~/.pi/wechat/login.fifo`；
与 CLI 只通过 `login.{json,log,fifo}` 交换。成功后写 `~/.pi/wechat/credentials.json`（0600）并作废旧游标。

凭据优先级：`<stateDir>/credentials.json`（`PI_WECHAT_CREDENTIALS` 可改）→ 没有该文件且**没有墓碑
`credentials.cleared`** 时退回旧插件的 `<agentDir>/wechat-assistant/credentials.json`。
网关**只读**凭据：不要把凭据写进仓库、提交历史或长期记忆里。

## 已踩的坑（改代码前先看）

### 2026-12-21：`ret=-2 prepare failed` 也可能是频控——客户端归因拆成 context-stale / rate-limited

- 现场：09:49:10 刚收到入站（token 是新的），随后 10 条消息以 1.5s 节流全部 `sent`，第 11 条 09:49:28 起
  连续 `ret=-2 errmsg=prepare failed`。这不是凭据失效，也不是 `context_token` 过期，而是**发送频控/会话回复配额**。
- 旧归因把 `ret=-2` 一律标成 `context-stale`（hint「给 bot 发条微信」），且 3 次尝试后把件丢进 `failed/`——
  对频控是误导 + 丢消息。
- 现在 `classifySendError(error, { lastInboundAt, now })`：距上次入站 ≤2h 的 `ret=-2` 归 `rate-limited`
  （落 `rate-limited.json`，`status.context.rateLimited`，hint 说明频控不是凭据/token）；否则归 `context-stale`。
  `rate-limited` 不累计 attempts、不丢件，整批停发到新入站刷新或 30min 冷却（`PI_WECHAT_RATE_LIMIT_COOLDOWN_MS`）。
- `status.context.tokenAgeSec` 改用 `sync.json` 的 `contextTokenAt`（入站刷新时刻），不再读每轮被
  `saveState` 重写的 `context-tokens.json` mtime（旧读数恒接近 0）。
- 归因函数与两种标记的用例在 `test/context-stale.test.mjs`。

### 2026-12-13：静默太久 ⇒ `ret=-2 prepare failed`，失活的是 **context_token** 不是凭据

- 现象：开机自动会话干完后往 outbox 落件，网关每次 `send-failed … ret=-2 errmsg=prepare failed`；
  而 `status` 里 `credentials.ok=true`、`heartbeatFresh=true`、`pollFailStreak=0`（长轮询一直好着）。
- 根因：iLink 的 `sendmessage` 需要**会话级 `context_token`**（只能从入站消息拿到，存
  `<stateDir>/context-tokens.json`）。上次入站是 6 天前，token 过期 ⇒ 所有出站被拒；
  实测收到一条入站后同样的发送立刻 `sent`。所以 `credentials.ok` 绿并不代表发得出去。
- 现在怎么看出问题（`status` 新增读数）：

  ```json
  "context": {
    "tokenAgeSec": 540000,
    "stale": { "at": "…", "slug": "boot-pi-auto", "hint": "context_token 过期…" },
    "rateLimited": null
  }
  ```

  `tokenAgeSec` = 最近一次入站刷新 `context_token` 的年龄（`sync.json` 的 `contextTokenAt`；旧状态才退回
  文件 mtime）；`stale` 非空 = 最近一次失败归因为 `context-stale`；`rateLimited` 非空 = 频控/会话回复配额。
  `gateway.log` 的 `send-failed` 也带 `reason` + `hint`。
- **修复动作只有一个：给 bot 发一条微信**（刷新 token）。默认静音下当天没有入站时不会出站重试；
  当天有入站后 outbox 里的件继续重试（`attempts` 计数，`context-stale` 默认 3 次后进 `failed/`），
  下次发送成功会清掉 `context-stale.json`。
- 归因函数 `classifySendError()`：只有 `ret=-2` / `prepare failed` 才算 `context-stale`，
  其它失败一律 `send-failed`（不把网络抖动说成 token 过期）。用例 `test/context-stale.test.mjs`。

### 2026-12-05：积压消息被当「刚收到」投给同目录新会话

- 现象：会话重启/新开一个同 cwd 的会话后，几小时前甚至前一天的微信指令直接进上下文，
  模型照旧执行（「跑一下测试」是昨天的），人看不出这条是旧的。
- 根因三处叠加：入站只带 `【微信·<slug>】` 没有时间；pending 按 `<slug>.json` 存，离线期间的
  第二条会顶掉第一条（旧消息甚至可能不是用户最后说的那句）；残留信箱文件过期也照投。
- 修复：`create_time_ms` → 年龄 → 超 10 分钟标「积压 + 发送时刻 + 先确认」；pending 改一条一文件、
  存原始正文、补投时重算年龄；信箱消息带 `expiresAt` 由 pi-mailbox 拦住过期件。
  （2026-12-07 删掉 mailbox 模式后，这一条的落点只剩队列：年龄在 `wechat_pull` 拉取那一刻算。）

### 2026-12-05：`Number("") === 0` → 三个环境变量默认值全变成 0

- 现象：`loadConfig()` 在**没设任何变量**时给出 `throttleMs=0`、`pollTimeoutMs=0`、`requireReplyTtlMs=0`。
- 影响：出站节流失效；长轮询没有客户端超时（连接挂了只能靠服务端）；最要命的是
  `requireReplyTtlMs=0` 让 `pendingFresh` 恒为 null —— **不引用、不带 `@slug` 的回复永远落兜底桶**，
  看起来就像「回了没反应」。
- 根因：`Number(process.env[name] ?? "")` 对空串给 0，`0` 又是合法值，于是把「没设」当「设成 0」。
- 修复：空串/未设 → 用默认值；显式 `0` 仍然生效（当时靠 `PI_WECHAT_INBOX_TTL_MS=0` 举例，该变量随 mailbox 模式一起删了）。
  回归门禁 `test/config.test.mjs`（现 8 条，含默认值 / 覆盖 / 空串与非法值三组）。

### 2026-12-04：命令行入口是符号链接 → 「是否被直接执行」判断必须 realpath

- 现象：`~/.local/bin/pi-wechat-gateway status` 什么都不输出、退出码 0。
- 根因：`path.resolve(argv[1])` 得到的是 `~/.local/bin/pi-wechat-gateway`，与 `import.meta.url` 不等，
  于是 `invokedDirectly` 为假、`main()` 根本没跑。
- 修复：`fs.realpathSync(path.resolve(argv[1]))` 再比较；import 自检仍然不执行（`main-import` 门禁在）。

### 2026-12-04：`node -e "await import('./src/main.ts')"` 起了一次真网关，空转长轮询 37 分钟

- **现象**：写 `main.ts` 后用 import 自检「模块能不能加载」，命令不返回，直到 37 分钟后被超时杀掉。
- **根因**：`main.ts` 顶层直接 `main()`，没有「是否被直接执行」守卫；import 等于执行，于是用真实凭据
  拉起了 `getUpdates` 长轮询。
- **影响核查**（三条都要看，缺一条就不能下结论）：
  `sync.json` 的 `buf` 为空（游标没推进）、`gateway.log` 无 `inbound`、`sent/` 为空，且无残留进程
  ⇒ 没有消费任何消息，也没有发出任何消息。
- **修复**：`process.argv[1]` 解析后与 `fileURLToPath(import.meta.url)` 相等才执行；并加
  `test/main-import.test.mjs` 作为回归门禁（import 必须秒退、不得写心跳/状态）。
- **规矩**：任何**有副作用入口**（长轮询、定时器、写状态、连设备）的文件，自检只能
  `node --check`/`tsc --noEmit` 或带 `--dry-run`，**不要用 import 自检**；确实要 import，先加执行守卫。

## 还没做（明确边界）

- ~~扫码登录子命令~~ 已有（`login` / `login-status` / `login-code`）；
- 图片/文件**入站**（入站只取文本/语音转写，媒体项仍只占位 `[图片]`/`[文件]`；出站附件已支持）；
- 兜底桶会话（无主消息落到 `PI_WECHAT_HUB_SLUG`，默认 `inbox`；给它建一个专属会话要自己加）；
- 多账号（一个账号足够覆盖「单通道多会话」的需求）。
