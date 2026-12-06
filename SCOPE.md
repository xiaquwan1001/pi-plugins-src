# pi-auto：功能清单 × 需求口径（5 项能力 / 明确不做）

> 口径来源：2026-12-05 用户描述的目标能力集。本文只做「现状 ↔ 目标」对照，不代替 README 的用法说明。
> 代码锚点给的是**函数名/文件名**（2026-12-05 起不写死行号：每轮重构都会让行号锚点失效，
> 这份文档曾经写着「v0.8.2、1769 行」，实际已经是 0.11.0、2200+ 行）。

## 0. 组件与契约（三层，无环）

| 层 | 实体 | 职责 | 代码 |
|---|---|---|---|
| 进程层 | `pi-auto-daemon`（systemd user `pi-auto.service`，`PI_AUTO_TICK=60`） | 启动踢一次网关/代理，之后每 60s 跑 `pi-auto sync` | `pi-auto-daemon`、`systemd/pi-auto.service` |
| 进程层 | `pi-auto` CLI | 人用入口：`sync/list/status/run/msg/done/on/plan/schedule/logs/service` | `pi-auto`（顶层 `main` 里的命令分发） |
| 会话层 | `extensions/pi-auto.ts` | 会话内工具 + 生命周期钩子；**只读写 `state/auto/` 文件**，不 import bash 代码 | 钩子/工具层；文件契约与纯函数在 `src/state.ts`（2026-12-05 拆分） |

文件契约（唯一的跨层通道，两个方向都靠文件）：

```
plan.json           用户选中的项目 / today.prompt / schedules      （CLI+daemon+插件共写，<plan>.lockdir 互斥）
session-<pid>.json  开关 keepAlive、轮次、phase、交接线状态        （插件写，CLI/daemon 读）
retired/<slug>.json 本会话当天收工 + 工单指纹 jobFingerprint        （插件/CLI 写，daemon 读）
timers/<pid>.json   本进程排着的计时器（跟进程走，不跟会话走）      （插件读写）
bg/<id>/out.log     后台命令输出 + rc                              （插件读写）
audit.log           一行一条 JSON 审计
~/.pi/agent/mailbox/  投递通道：写 inbox/<pid>/，注入由 pi-mailbox 完成（本仓不实现）
```

## 1. 现状功能清单

### 1.1 服务（daemon，每 60s 一个 tick）

`cmd_sync`（`pi-auto` 里的 `cmd_sync`）按顺序做：

1. `pi_plan_migrate`（`projects.conf` → `plan.json`）→ `pi_plan_tick`（跨天清 `today.prompt`、清过期 `until` 临时条目、hash 同步、过期临时项目条目清理）。
2. `fire_schedules`：`schedules` 到点 → 打开目录（`until=今天` + `oneoff`，跨天自动关）→ 清 `retired` → 用该条的 prompt 拉起 → `once` 删条目 / `recurring` 记 `lastFiredDay`。
3. 对每个 `enabled` 目录（`pi_projects_list`）：live? → 只补投今日补充；有用户手开 pi → 跳过（用户优先）；有托管 pi → 跳过；`retired` 今天且指纹未变 → 跳过；网关不健康 → 下一 tick 重试；今天已拉起 6 次 → 跳过并告警；否则 `tmux new-session pi-auto-<slug>` + 新 session id。
4. `pi_cleanup`：删死进程的 `session-*.json`（留 1 天）、7 天前的 `retired/`。

- 「没有 agent 实例」判据 = tmux 会话存在且 pane 未死（`pi_pane_state`/`pi_live_session`），并兼容旧名 `boot-<slug>`。
- 拉起后进程自己退出（崩溃/断流/quit）→ 下一 tick 再拉起；agent `auto_switch off` → 写 `retired`，当天不再拉起（跨天恢复；`projects[].prompt` / `today.prompt` 变了 ⇒ 指纹变 ⇒ 作废 retired）。
- **没有夜间时段门禁、不观察桌面登录**，服务只服从 `plan.json` + 「用户优先」。

### 1.2 会话插件：5 个工具 + 1 个命令 + 5 个钩子

| 名称 | 能力 | 锚点 |
|---|---|---|
| `auto_switch` on/off/status | 允许 idle 轻推 / 收工（写 retired+指纹）/ 看开关·轮次·预约 | `auto_switch` |
| `auto_schedule` add/list/cancel/off/on | 写 `schedules`：`once`（触发即消费）/ `recurring`（每天固定时刻，无 interval 语义）；`when` 自解析（`明天 07:40`/`明早七点`/`+90m`/`每天 07:40`） | `state.ts:430`（解析）、`extensions/pi-auto.ts:772`（工具） |
| `auto_today` set/show/clear | 写 `today.prompt`，作用域默认 = 会话 cwd；跨项目/广播/覆盖别人要二次确认（`checkTodayWrite`） | `extensions/pi-auto.ts:919` |
| `auto_timer` set/list/cancel | 相对时长到点唤醒（上限 7 天）；落 `timers/<pid>.json`；到点 `enqueueMailbox` | `extensions/pi-auto.ts:1053` |
| `auto_bg` run/list/tail/cancel | `detached` 进程 + rc 文件 + 5s 轮询 ⇒ 命令真结束时唤醒（带 rc/日志尾） | `extensions/pi-auto.ts:1172` |
| `/auto on\|off\|status` | 用户 TUI 侧开关 | `extensions/pi-auto.ts:1300` |

钩子（`pi.on`）与行为：

- `agent_before_settle`：本轮 idle。keepAlive=off → 手开会话分支：只到线 `ui.notify` 一句（不注入、不触发新一轮），然后 return。keepAlive=on → `retired` 就自动关；`outcome != completed` 不推；交接线优先（mailbox 提醒）；**有 pending 计时器/后台命令 → 不排 idle（`timer-wait`）**；否则排一次 idle watchdog（默认 5m，当天最多 3 次）——**一律不 `continue`**。
- `agent_settled`（`1703`）：`PI_AUTO_HANDOFF=auto` 时派 `/handoff-new <mechanical brief>`；否则 `outcome=error` → `scheduleNudge`（15s→30s→1m→2m→5m 退避，之后固定 5m，默认最多 3 次；`NUDGE_DELAYS:53`、`scheduleNudge:986`）；`outcome=aborted` **不推**（人按 Esc / 宿主 abort = 停，audit `nudge-skip`），`PI_AUTO_NUDGE_ON_ABORT=1` 才恢复旧行为。
- `turn_end`（`1725`）：completed 重置退避计数。
- `session_start`（`1730`）：恢复磁盘计时器（跨 `/new`、`/resume`、崩溃重启），清孤儿文件。
- `session_shutdown`（`1743`）：清 handles；`reason != new` 才丢计时器；keepAlive=off 且是托管会话 → 写 retired。

参与范围：子代理/async runner（`PI_SUBAGENT_CHILD/DEPTH/PARENT_SESSION`、`PI_ASYNC_NATIVE_RUNNER`）直接不参与（`85-90`）；托管判据 `PI_AUTO_SESSION_ID|PI_BOOT_SESSION_ID|PI_RUN_DIR|PI_GUARD_DIR`（`isBootSession:94`）。

### 1.3 交接线（已实现）

- 读数：`ctx.getContextUsage()`（宿主 API，与 footer/`context_usage` 同源），拿不到就什么都不做。
- 阈值：默认 35%（`PI_AUTO_HANDOFF_AT`），模式 `off|remind|auto`（`PI_AUTO_HANDOFF`）。
- 无人值守：经 mailbox 发交接提醒（stage 1 提醒；stage 2 升级成「本会话只做交接」）；回落到「阈值 −5」自动重新武装；10 分钟冷却防乒乓（默认值已修正，见 §4 尾）。
- 手开会话：只 `ui.notify`，同一条线只提一次。
- 交接动作本身由 `pi-agent-handoff`（`session_handoff` / `/handoff-new`）完成，本仓只发提醒/草稿。

## 2. 5 项目标能力对照（2026-12-05 v0.9.0 已全部落地）

| # | 目标 | 落地 | 入口 / 判据 |
|---|---|---|---|
| 1 | 会话 idle 若干分钟后 nudge | ✅ | `agent_before_settle` 不再 `continue`，只排 idle watchdog；到点经 pi-mailbox 推一条。`PI_AUTO_IDLE_NUDGE`（默认 5m）、`PI_AUTO_IDLE_NUDGE_MAX`（默认 3，间隔 ×3 退避） |
| 2 | 计时器开放给用户 TUI 和 agent CLI | ✅ | agent：`auto_timer`；TUI：`/timer 25m 备注`、`/timer list`、`/timer cancel <id|all>`；CLI：`pi-auto timer set/list/cancel [-C 目录]`。三边同一份 `timers/<pid>.json`（人侧只往 `timers/req/<pid>/` 丢请求，插件合并） |
| 3 | agent 预约次日自动化 | ✅ | `auto_schedule`（once 触发即删 / recurring 每天定点）+ daemon 每 60s 扫 `schedules` |
| 4 | 读上下文阈值、适当时机提醒交接 | ✅ | 交接线（35%、stage 升级、冷却、重新武装）；提醒经 pi-mailbox，不再 `continue` |
| 5 | 夜间提醒 agent 收盘 | ✅ | daemon `pi_night_remind`：`PI_AUTO_NIGHT_REMIND`（默认 23:30）→ 给未 retired 且有活会话的目录发一条 mailbox 提醒；每目录每天一次；**不写 retired、不杀会话、不落盘** |

## 3. 明确不做 / 职责隔离（2026-12-05 v0.9.0 复核）

| 边界 | 要求 | 现状 |
|---|---|---|
| **不做 loop** | 不要「消息一结束就唤醒」的无节制续轮；只要 单次计时 + idle 超时 nudge + 交接提醒 | ✅ v0.9.0 已改：settle 不再 `continue`；idle 轻推 5m 起、×3 退避、当天最多 3 次（用尽即闭嘴） |
| 上下文阈值不内部实现 | 阈值/百分比属于原子工具（宿主 `ctx.getContextUsage()` / `context_usage`），pi-auto 只消费数字 | ✅ 合规（只调宿主 API，未自算 token、未读 pi-context-readout 内部） |
| nudge 投递通道不内部实现 | 投递由 `pi-mailbox` 完成，本仓只写 `inbox/<pid>/*.json` | ✅ 合规（`enqueueMailbox:213` 只落文件，不 `sendUserMessage`） |
| 不强制上下文交接 | 只提醒/给草稿；`session_handoff` 由 agent/用户决定 | ✅ 合规（唯一例外是 opt-in `PI_AUTO_HANDOFF=auto`，默认 `remind`） |
| 不强制夜间落盘 | 与 pi 原生会话存储冲突，只提醒 | ✅ 合规（本就没实现，退役了夜间硬截断） |
| 不做 interval 调度 | 只有 `once` 与每天固定时刻 `recurring` | ✅ 合规（README 退役清单已写明） |

## 4. 落地记录（2026-12-05，v0.9.0）

1. **去掉无界续轮**：`agent_before_settle` 在 `completed` 且无 pending timer/job 时不再 `continue: true`，改为排 idle watchdog；`auto_switch` 语义收窄为「允许被 idle 轻推唤醒」。
2. **idle nudge**：`PI_AUTO_IDLE_NUDGE`（默认 5m）+ `PI_AUTO_IDLE_NUDGE_MAX`（默认 3，间隔 ×3 退避），当天有界、`retired`/手开会话不推；到点仍只写 `~/.pi/agent/mailbox/inbox/<pid>/`。
3. **用户侧 timer**：`/timer`（TUI）与 `pi-auto timer`（CLI）落地，靠 `timers/req/<pid>/` 请求文件与插件通信（无锁、不抢写权威列表）；插件 3s 轮询合并（`PI_AUTO_TIMER_POLL_MS`）。
4. **夜间提醒**：daemon 侧 `pi_night_remind`（`PI_AUTO_NIGHT_REMIND=23:30`），纯提醒：不写 retired、不杀会话、不做落盘，marker 每目录每天一次。
5. **与守护进程的联动不变**：插件只写文件（`retired`/`timers`/`session-*`），daemon 只读文件 + 拉起缺失目录；没有第二个守护进程/第二个 timer。

顺带修掉的真 bug：`PI_AUTO_HANDOFF_COOLDOWN_MS` 未设置时 `Number("") === 0` ⇒ 默认冷却实际是 0（现在回落到 10 分钟，并有回归测试）。

## 5. 落地记录（2026-12-06，v0.11.5：精简 + 已知问题）

| 问题 | 处理 | 判据 |
|---|---|---|
| 双拉起竞态（TOCTOU） | `lib.sh:pi_launch_lock_acquire/release`（flock 固定 fd 9）+ `ensure_one` 双检；tmux 用 `9>&-` 不继承 | `test/lib.test.sh` 三格（互斥/重拿/不串目录） |
| tick 卡死无感知 | unit `WatchdogSec=300` + daemon `systemd-notify WATCHDOG=1` | `grep WatchdogSec` 门禁 |
| 缺 jq 无限重启 | unit `StartLimitBurst=5/300s` | 同上 |
| 一个服务三个 timer | 日志轮转并进 daemon（`pi_trim_logs_daily`）；删 trim-logs/limbus-morning 四个旧模板 | `systemd/` 只剩 `pi-auto.service`；gate 断言两个死件不回来 |
| 宿主耦合写死 | `PI_AUTO_GATEWAY_UNIT` / `PI_AUTO_DAEMON_UNIT` / `PI_AUTO_MAILBOX_SEND` 可覆盖 | `@GATEWAY_UNIT@` 占位 + `daemonUnit` 单测 |
| 加载源文档失真 | README 改成「看 settings.json packages 指向哪」，本机 = 本仓直跑 | 无（行为本就如此，只修文档） |

