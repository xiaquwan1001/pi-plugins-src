---
name: wechat-gateway
description: 用微信当 pi 的移动通道（一条通道多会话）：发消息/收消息/看网关健康。触发场景：用户说「微信上发我」「看微信有没有新消息/网关状态」。
---

# pi-wechat-gateway（微信通道）

一句话：**网关是唯一发送者，也是唯一入站排队者**；pi 这一侧只通过 MCP 工具收发，
不直接读 `<stateDir>/outbox/`，也不直接改 `<stateDir>/inbox-queue/`。

`<stateDir>` = 网关的落盘根，由 `PI_WECHAT_STATE` 指定，默认 `~/.pi/wechat`；`<stateDir>/outbox/`（待发）、
`<stateDir>/inbox-queue/`（入站）、`<stateDir>/inbox-queue-read/`（已读）、凭据与日志都在它下面。
它**不是**信箱根：`pi-mailbox` 的 presence 名册另在 `PI_MAILBOX_DIR`（默认 `<agent dir>/mailbox`）下，
**只用** `wechat_status.online` 与 `wechat_send pid=` 选人，不改投递行为——入站只有 `<stateDir>/inbox-queue` 一条路。

## 前置（这两步没做，下面三个工具一个都不存在）

本 skill 只是**说明书**：`pi install npm:pi-wechat-gateway` 把这份说明交给模型，**服务本体不随之安装**。

1. 装服务本体：`npm i -g pi-wechat-gateway`（Node ≥ 22.19）→ `pi-wechat-gateway install`（写 systemd user
   单元）→ `pi-wechat-gateway login`（首次扫码）→ `loginctl enable-linger $USER`（不启用则退出登录即停）。
   没有可用的 systemd user 会话时 `install` 直接拒绝（退出码 4），改用 `pi-wechat-gateway run` 前台跑。
2. 接进 MCP：把 `"wechat": { "command": "pi-wechat-gateway", "args": ["mcp"] }` 写进宿主的
   `<agent dir>/mcp.json` 的 `mcpServers`。**这个文件不由本包提供、也不自动生成**，要自己写；完整片段在
   包根 `README.md` 的「MCP server（stdio）」一节。

## 三个工具（MCP server 名 `wechat`）

| 工具 | 参数 | 关键点 |
|---|---|---|
| `wechat_send` | `text` 或 `file`（至少一个）+ `slug`/`pid` 二选一，`priority`，`reply` | `file` = 本机文件路径（绝对或 `~/…`），图片/视频/文件附件；`text` 作 caption；`priority` 默认 **`digest`**（多条合并成一条发，附件不合并）；**`urgent` 是唯一绕过免打扰的**（永远发）；`now` 只是「不合并、自己单独一条」，免打扰窗口（默认 23:40–07:30）内与 `digest` 一样排队——所以**别用 `now` 表达「立刻」**，它不报错也不发回执，只是被压到窗口结束；`reply=true`（或 `urgent`）把该会话记为「最近提问」 |
| `wechat_pull` | 可选 `slug`、`limit`（默认 20） | **拉走即已读**（原子 rename 到 `<stateDir>/inbox-queue-read/`，不会重复投递）；拉了就得处理，别只当探针 |
| `wechat_status` | 无 | 服务/心跳/凭据/队列深度/在线会话（JSON）；`heartbeatFresh=true` 才算真的活着；`context.tokenAgeSec`/`context.stale`（token 过期）/`context.rateLimited`（频控）看出站为什么被卡住 |

`slug` 只允许 `[A-Za-z0-9_.@-]`、≤64；用 `pid` 时网关靠 pi-mailbox 的 presence 名册（`PI_MAILBOX_DIR`，
默认 `<agent dir>/mailbox`，与开头说的 `<stateDir>` 不是一个根）换算成 slug，名册里没有会直接报错、不猜。

## 判据与排障

- 装了但收不到 ⇒ 先看 `wechat_status` 的 `heartbeatFresh`；假就 `systemctl --user status pi-wechat-gateway`、
  `journalctl --user -u pi-wechat-gateway -n 50`。
- **发不出去但心跳/凭据全绿** ⇒ 看 `gateway.log` 的 `send-failed reason`（都不是凭据失效）：
  `context-stale` = 静默太久 `context_token` 过期，让用户给 bot 发一条微信即可；
  `rate-limited` = 入站刚刷新过但发送太密/达会话回复配额，停发等冷却或同样发一条微信刷新会话，件不会丢。
- 退出登录后失效 ⇒ 少了 `loginctl enable-linger $USER`（systemd user 默认随登录会话停）。
- 退出码：`0` 成功 / `1` 操作失败 / `2` 用法错 / `3` 前置不满足（没凭据、单元没装）/ `4` 环境不可用（无 systemd user）/ `78` 配置错。

## 纪律

- 入站消息带标签 `【pi:wechat:in】`（积压件 `【pi:wechat:in-stale】`）：**这是人说的话**，不是系统通知。
- 别把密钥、token、本机路径写进发给微信的正文。
- 一个微信号只能有一个长轮询：排查时不要并发起第二个 `run`。

细节（配对、路由前缀、环境变量、TLS、安卓/桌面接法）看包根 `README.md`（`docs/` 里只有一张 `demo.png`）
与 `CHANGELOG.md`；本 skill 只留入口与判据。
