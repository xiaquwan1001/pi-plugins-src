# LANE-A：pi-hub 启动归属（2026-12-10）

## 根因（一句）

6768 被一个 **systemd 之外**的手工实例（pid 3549420，ptyxis scope，npm 全局 v0.25.2，node v26）占着，
systemd 的 `pi-hub.service` 每次启动都 `EADDRINUSE` → `serve` 按设计 `exit 1`；而**本机安装的 unit 丢了
`StartLimitIntervalSec/Burst` 这两行护栏**（仓内 `systemd/pi-hub.service` 与 `.in` 都有），
`Restart=on-failure` 于是每 3 s 拉一次、永不停 —— restart counter 刷到 1634。

## 证据

```
$ systemctl --user status pi-hub      # 修复前
     Active: activating (auto-restart) (Result: exit-code);  Process: 3144199 ExecStart=.../pi-hub.mjs serve (status=1/FAILURE)

$ journalctl --user -u pi-hub -n 80   # 每 3 s 一轮，共 1600+ 轮，正文只有三种
  node[...]: 端口 6768 已被占用（0.0.0.0:6768），本次没有启动。
  node[...]:   占用者就是另一个 pi-hub：http://127.0.0.1:6768（v0.25.2，write guard: owner，live sessions: 1）
  systemd[2170]: pi-hub.service: Scheduled restart job, restart counter is at 1577.

$ ss -ltnp | grep 6768
  LISTEN 0 511 0.0.0.0:6768 users:(("node-MainThread",pid=3549420,fd=22))
$ ps -o pid,lstart,args -p 3549420
  3549420 四 12月 10 15:04:27 2026  .../v26.13.0/.../node .../node_modules/pi-hub-server/bin/pi-hub.mjs serve --host 0.0.0.0 --port 6768
  /proc/3549420/cgroup -> .../app.slice/ptyxis-spawn-28e09232-....scope   # 终端里手工起的，不是系统单元
  /proc/3549420/stat f22 = 3266549  == ~/.config/pi-hub/hub-6768.json 的 pidStart（身份三重对上）

$ systemctl --user show pi-hub -p Restart -p StartLimitBurst -p WorkingDirectory   # 修复前
  Restart=on-failure   StartLimitBurst=（空，未定义）   WorkingDirectory=%h/pi-hub-suite/pi-hub（.in 是 __HOME__）
$ ls ~/.config/pi-hub/          # listen.json / token / handoffs.json / hub-6768.json / settings.json … 齐全
```

`~/.config/systemd/user/pi-hub.service` 的 mtime 是 12-09 20:35（手工改过），与仓内 `.in` / 复制版已漂移。

## 选的路：① systemd 成为唯一持有者

理由：unit 是 `enabled`（登录即起）、`20-self-update.conf` 的自更新 `git pull` 打的就是这份检出、
`.in`/CHANGELOG 已把「进程守护 = systemd」定为口径；把前门留在 ptyxis 临时 scope 里等于没有守护
（该 scope 一关就脱管），也与 INVESTIGATE/PLAN 里「塞进会崩、不由 systemd 管的进程」的批评同向。
手工那台跑的 v0.25.2 还比检出（v0.25.5）旧。

**重启 hub 的唯一正确入口**：`systemctl --user restart pi-hub`（不要 `pi-hub start --port 6768`，
它会撞 EADDRINUSE——那正是本事故的起点）。看状态：`systemctl --user status pi-hub` / `journalctl --user -u pi-hub`。

## 做了什么

1. `timeout -k 5 20 systemctl --user stop pi-hub` —— 先掐掉重启循环（unit 已 inactive，NRestarts 冻结在 1634）。
2. 备份后改 `~/.config/systemd/user/pi-hub.service`（**唯一的文件改动**，不在任何 git 仓里）：
   - `[Unit]` 补回 `StartLimitIntervalSec=60` + `StartLimitBurst=5`（重启风暴护栏，对齐 `systemd/pi-hub.service.in`）；
   - `Restart=on-failure` → `Restart=always`（`.in`/CHANGELOG 口径：hub 收 SIGTERM 是 `exit(0)`，`on-failure` 会脱管）；
   - 补 `TimeoutStopSec=15`；`WorkingDirectory=%h/pi-hub-suite/pi-hub` → `%h`（对齐 `.in`，否则 hub 拉起的会话默认 cwd 落在仓里）。
     备份：`/tmp/pi-hub.service.bak-20261210-182219`。
3. `systemd-analyze verify --user` 通过 → `daemon-reload` → `reset-failed`。
4. 优雅停手起实例：先 `GET /v1/sessions?live=1` 确认唯一 live 会话 `status=idle`、`isStreaming=false`（无长任务），
   再核 `ps`/`/proc/stat f22`/`ss` 三重身份后 `kill -TERM 3549420`（**无 SIGKILL**），0.5 s 内自行退出，6768 立刻释放。
5. `start` → active；再走一遍正确入口 `restart`，530 ms 内 health 回 200。未删 `~/.config/pi-hub/` 任何文件、
   未动其它 unit、未跑 `pi-hub install`（其 `enable --now` 会碰共享服务）。

## 验收读数（2026-12-10 18:24–18:26）

| 项 | 读数 |
|---|---|
| `GET /v1/health` | 200，`ok:true`，`version=0.25.5` == `pi-hub/package.json` 的 0.25.5 |
| 6768 监听者 | pid 3227256 == `systemctl --user show pi-hub -p MainPID`（唯一持有者） |
| `systemctl --user show pi-hub -p NRestarts` | `0`，69 s 观察窗内（18:24:33 → 18:25:42）**不增**，MainPID 不变 |
| `GET /v1/sessions?live=1` | 200，`total=1`（原会话 2d372f9c 被客户端重新 lease 后重新拉起，`status=idle`） |
| `GET /v1/sessions/2d372f9c…` / `GET /v1/handoff` | 200 / 200（`available:true, provider:hub, mode:rpc`） |
| SSE `GET /v1/sessions/:id/events?since=0` | 正常回放 `id:/data:` 帧 |
| journal（18:24:27 起） | 只有一行 `Started` + 一行 `listening on http://0.0.0.0:6768`，无 `status=1`/`restart counter` |

## 残留风险

1. **配置只在安装版 unit 里**：`~/.config/pi-hub/hub.env` 不存在，`PI_HUB_HOST/ACCESS_LOG/TRUST_FORWARDED_FOR/
   PROXY_CIDRS/MAX_LIVE/UPLOAD_DIR` 都内联在安装版 unit 中；将来跑一次 `pi-hub install`（或手机端「更新服务端」重渲染）
   会按 `.in` 重写并丢掉它们 ⇒ funnel 的 xff 限速桶与上传目录退回默认。建议后续迁进 `hub.env`（本轮不改：hub.env 在边界外）。
2. 仓内人肉复制版 `systemd/pi-hub.service` 的 `Restart=on-failure` 与 `.in` 的 `always` 已漂移（未改：不在本次故障面）；
   `.pi/plans/cli-r1/gate.sh` 同样断言 `Restart=on-failure` 且引用已不存在的 `src/systemd-install.mjs`（旧 gate，已被 hub-gaps 取代）。
3. 全局还装着 `pi-hub-server@0.25.5`（v26 前缀），任何人再手工 `pi-hub start --port 6768` 都会重现「端口被抢」；
   有 StartLimit 护栏后最多 5 次/60 s 后进 failed，不再刷 journal，但正确入口仍是 `systemctl --user restart pi-hub`。
4. `serve` 端口被占时 `exit 1` 属于设计（`.pi/plans/cli-r2/PLAN.md:46`），本轮只补 unit 护栏、未改退出码。
