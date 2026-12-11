---
name: wechat-gateway
description: 用微信当 pi 的移动通道（一条通道多会话）：发消息/收消息/看网关健康。触发场景：用户说「微信上发我」「看微信有没有新消息/网关状态」。
---

# pi-wechat-gateway（微信通道）

一句话：**网关是唯一发送者，也是唯一入站排队者**；pi 这一侧只通过 MCP 工具收发，
不直接读 `outbox/`，也不直接改 `inbox-queue/`。

## 三个工具（MCP server 名 `wechat`，见 `mcp.json`）

| 工具 | 参数 | 关键点 |
|---|---|---|
| `wechat_send` | `text` + `slug`/`pid` 二选一，`priority`，`reply` | `priority` 默认 **`digest`**（免打扰窗口内排队），要立刻发用 `now`，`urgent` 永远发；`reply=true`（或 `urgent`）把该会话记为「最近提问」 |
| `wechat_pull` | 可选 `slug`、`limit`（默认 20） | **拉走即已读**（原子 rename 到 `inbox-queue-read/`，不会重复投递）；拉了就得处理，别只当探针 |
| `wechat_status` | 无 | 服务/心跳/凭据/队列深度/在线会话（JSON）；`heartbeatFresh=true` 才算真的活着 |

`slug` 只允许 `[A-Za-z0-9_.@-]`、≤64；用 `pid` 时网关靠 pi-mailbox 的 presence 名册换算成 slug，名册里没有会直接报错、不猜。

## 判据与排障

- 装了但收不到 ⇒ 先看 `wechat_status` 的 `heartbeatFresh`；假就 `systemctl --user status pi-wechat-gateway`、
  `journalctl --user -u pi-wechat-gateway -n 50`。
- 退出登录后失效 ⇒ 少了 `loginctl enable-linger $USER`（systemd user 默认随登录会话停）。
- 退出码：`0` 成功 / `1` 操作失败 / `2` 用法错 / `3` 前置不满足（没凭据、单元没装）/ `4` 环境不可用（无 systemd user）/ `78` 配置错。

## 纪律

- 入站消息带标签 `【pi:wechat:in】`（积压件 `【pi:wechat:in-stale】`）：**这是人说的话**，不是系统通知。
- 别把密钥、token、本机路径写进发给微信的正文。
- 一个微信号只能有一个长轮询：排查时不要并发起第二个 `run`。

细节（配对、路由前缀、TLS、安卓/桌面接法）看包根 `README.md` 与 `docs/`；本 skill 只留入口与判据。
