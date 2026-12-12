---
name: pi-hub
description: 本机 pi-hub（自托管会话后端：手机/网页连同一批 pi 会话）的入口与判据。触发场景：用户问「hub 起没起/手机上能看到会话吗/怎么在外网接」。
---

# pi-hub（自托管会话后端）

一句话：hub 是一个 HTTP+SSE 服务，一个会话对应一个 `pi --mode rpc` 子进程；手机 App 与桌面 TUI 读写的是
**同一批**会话文件（pi 的会话库里那批，桌面与手机看到的是同一份）。本 skill **不承载部署细节**（那是 hub 仓库的 SSOT，照抄会漂），只留入口与判据。

## 入口

| 想干什么 | 命令 |
|---|---|
| 看本机 hub 状态（版本/活会话/监听/证书） | 本包的 `/hub`（只读，3 s 超时） |
| 起/停/重启/看配对码 | `pi-hub start` / `stop` / `restart` / `status`（CLI 侧面） |
| 装在哪儿 | `npm i -g pi-hub-server` → `pi-hub install` → `pi-hub start` |
| 手机连 | App 填 `http://<电脑IP>:6768/` + 6 位配对码；外网接法见 hub 的 `docs/FIRST-RUN.md` |

## 判据

- `/hub` 说「没应答」⇒ 先 `systemctl --user status pi-hub`；再看 `journalctl --user -u pi-hub -n 50`。
- 端口/绑定地址以 `/hub` 显示的 **`/v1/health.listen`（真实绑定值）** 为准：`listen.json` 可能是旧的
  （systemd 的 `PI_HUB_HOST` 会覆盖它）。
- 网页设置面要「重启后还在」⇒ 走 `~/.config/pi-hub/settings.json`，不要在会话里手工改。
- 明文 HTTP 只适合本机/内网：上公网先 `pi-hub install --tls-init`（Bearer 头在明文链路上是裸的）。

## 边界

- 插件侧不改 hub 的状态文件，也不代劳配对/重启：**读状态用 `/hub`，改状态用 hub CLI**。
- hub 与会话写权的归属由 `pi-session-integrity` 的 owner 指针判（`/v1/health.sessionLock`）；不要绕开它手工抢写。
