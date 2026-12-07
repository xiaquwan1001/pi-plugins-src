# pi-auto：会话内的无人值守助手（1.0 精简版）

**不做 loop、不拉起会话、不用 tmux、没有守护进程。** 会话由你自己开（终端 / 任何启动器），
这个包只驱动**它所在的那个会话**：idle 到点轻推、上下文到线提醒交接、会话内计时器、
后台命令完成唤醒、夜间收盘提醒。

会话之间的投递通道只有 [`pi-mailbox`](../pi-mailbox/)（文件信箱）；本包只写信箱，不自己发消息。

```
extensions/
  pi-auto-session.ts   开关(auto_switch//auto) + idle/错误轻推 + 交接线 + 夜间提醒
  pi-auto-jobs.ts      auto_timer(/timer) + auto_bg
src/
  core/                路径/状态文件/审计、config、pi-mailbox 写方
  session/             会话侧判据与文案（idle、handoff、switch、night、text）
  jobs/                计时器与后台命令（契约 + 工具 + 运行期句柄）
```

## 能力

| 工具 / 命令 | 作用 |
|---|---|
| `auto_switch on\|off\|handoff\|status`、`/auto on\|off\|status` | 本会话开关；`off` = 收工（撤待响计时器 + 扣下未投递消息）；`handoff` = 写 brief 交棒给新会话 |
| `auto_timer set\|list\|cancel`、`/timer 25m 备注` | 会话内计时器：到点经 pi-mailbox 叫醒；同一 cwd 默认只留一个（`stack:true` 才并存） |
| `auto_bg run\|list\|tail\|cancel` | 后台命令（跑批/编译/长测试）：进程真的结束（rc 落盘）时带日志尾叫醒 |
| 夜间提醒（默认 23:30） | 只给**活着的本会话**发一条「该收盘了」；`PI_AUTO_NIGHT_REMIND=off` 关 |
| 交接线（默认 35%） | 上下文到线经 mailbox 提醒交接（`PI_AUTO_HANDOFF=remind\|auto\|off`）；派发动作归 `pi-agent-handoff` |

## 常用环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PI_AUTO_DEFAULT_ON` | `1` | 新会话默认允许 idle 轻推（`0` = 默认关，用 `/auto on` 打开） |
| `PI_AUTO_IDLE_NUDGE` / `_MAX` | `5m` / `3` | idle 轻推起点与当天次数上限（间隔 ×3 退避） |
| `PI_AUTO_NUDGE_MAX` / `PI_AUTO_NUDGE_ON_ABORT` | `3` / `0` | 上游错误结束后的重推次数；`aborted`（人按 Esc）默认不推 |
| `PI_AUTO_HANDOFF_AT` / `PI_AUTO_HANDOFF` | `35` / `remind` | 交接线阈值与模式（`auto` 需要 `pi-agent-handoff` 已装） |
| `PI_AUTO_NIGHT_REMIND` | `23:30` | 夜间提醒时刻；`off` 关 |
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | 状态根（`session-<pid>.json`、`timers/`、`bg/`、`audit.log`） |

## 跨天 / 会话没开时的「到点提醒」

本包不再负责跨进程唤醒。要「每天 07:40 给某项目发一句话」，用 systemd timer + 现成的
`mailbox-send`（投不进就丢弃，不会堆积）：

```ini
# ~/.config/systemd/user/pi-auto-morning.service
[Service]
Type=oneshot
ExecStart=%h/.pi/agent/bin/mailbox-send -C %h/myproj "晨间任务：按 AGENTS.md 继续推进；收工用 auto_switch off"

# ~/.config/systemd/user/pi-auto-morning.timer
[Timer]
OnCalendar=*-*-* 07:40:00
Persistent=true
[Install]
WantedBy=timers.target
```

一次性任务把 `OnCalendar` 写成具体时刻（`2026-12-08 07:40:00`），别用 `Persistent=true` 补跑。
完整示例与排障见 `docs/schedules.md`。

## 装载

`~/.pi/agent/settings.json` 的 `packages` 指向本目录即可（`pi.extensions` 两条会自动加载）：

```json
"packages": [
  "../../pi-plugins/pi-auto",
  "../../pi-plugins/pi-mailbox"
]
```

## 验证

```bash
npm test          # node --test：33 个用例（开关/idle/交接/计时器/后台命令/信箱/夜间）
npm run check     # 两个扩展入口的 import 冒烟
npm run validate  # test + check + npm pack --dry-run
```

## 与 0.x 的差异（迁移必读）

0.x 的服务侧（`pi-auto` CLI、`pi-auto-daemon`、`systemd/pi-auto.service`、`lib.sh`、
`agent-wrapper.sh`、`ansi-strip`、`scripts/` 与所有 compat shim）已全部删除：

- **不再自动拉起/保活会话**，也不再有 `plan.json` 的 `projects`/`today`/`schedules`；
- **收工只关本会话**，没有 `retired/` 与「服务今天不再拉起这个目录」；
- `auto_schedule` / `auto_today` 工具删除（前者见上面的 systemd timer，后者直接写进会话即可）；
- `~/.local/bin/{pi-auto,pi-ctl,pi-run,pi-orch,pi-ops}` 这些入口不再存在。
