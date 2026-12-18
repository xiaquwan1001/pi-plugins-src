# A3 — 生产运行态取证（第 7 轮审计，只读）

快照时间：2026-12-09T04:25Z（本地 12:25）。所有读数为该时刻；会话在跑，数字会缓慢增长（audit.log 50h 内
5213→5240 行）。命令全部套 `timeout -k`，未删/未改任何状态、未 commit、未 reload。

## 数字表

| # | 指标 | 读数 | 命令 |
|---|---|---|---|
| 1 | pi-auto audit.log 规模/跨度 | 5240 行 / 792 KiB / 50.0h（Dec 07 02:09Z→Dec 09 04:25Z） | `wc -l ~/.pi/agent/state/auto/audit.log; stat -c%s …` |
| 2 | audit 事件 kind 去重 | 36 种实测（源码声明 56，其中 ~20 是 WakeMessage/状态名非审计） | node 解析 JSONL 统计 `kind` |
| 3 | skip 细分 | `off` 197、`startup-rearm-skip` 290 | node: `ev.filter(kind==skip)` 分组 `reason` |
| 4 | 后台命令闭合 | bg-start 216 / bg-done 203 / bg-cancel 5 / **bg-lost 0** ⇒ 8 个 id 无后续事件 | node: start 的 id 减 done∪cancel∪lost |
| 5 | bg 目录状态 | 目录 121（孤儿 117、**无 rc 7**、1 天+仍留 1 个） | node: 遍历 `bg/*/` 查 `rc`、对照索引引用 |
| 6 | 死 bg 索引 | 4 个 `bg/<pid>.json` 全是死 pid；其中 3 个 no-rc job 被永久钉住 | node: 读索引 pid → `kill -0` |
| 7 | 交棒派发/确认 | renew-requested 16 / renew-handoff 16 / **renew-handoff-done 0** / **renew-handoff-unconfirmed 0** | node 统计四类 kind |
| 8 | agent-handoff 自身审计 | audit.log **仅 2 行**（全是 `/tmp/hdtest3` 手工测试）；briefs 里 3 次生产交接（02:46/03:33/03:50Z）零审计行 | `wc -l ~/.pi/agent/state/agent-handoff/audit.log` |
| 9 | mailbox | inbox 309 目录 / **0 件** / 303 死 pid / 最老 0.93d / 卡 >10min 0 / `requeued.log` 不存在 | `find ~/.pi/agent/mailbox/inbox -type f \| wc -l` |
| 10 | wechat 网关 | active 6h（PID 2320）/ 队列 0 / 心跳 04:10Z 新鲜 / 7d 仅 1 次 Failed(Dec4 start-limit) / 每日启动固定 3× `poll-failed` | `systemctl --user status pi-wechat-gateway`; `journalctl --user -u … --since -7days` |
| 11 | systemd 相关单元 | failed 0；`pi-auto.service` = **not-found**（历史 Dec5 timeout / Dec6 exit-code 两次 Failed 仍在 journal） | `systemctl --user list-units --state=failed`; `show pi-auto.service` |
| 12 | session 状态件 | 6 个 `session-*.json`，6 个 pid 全活；`state-prune` 曾一次清掉 **948** 个死状态件 | node: 读 pid + `kill -0`；`grep state-prune audit.log` |

关键闭合核验（无丢失）：`timer-set 74 = timer-fired 42 + timer-cancel 18 + timer-superseded 14`，
`timers-corrupt 0`、`wake-failed 0`、`handoff-pending-lost 0`、`timers/` 0 文件（无残留件）。
`idle-armed` 分档 300000ms×397 / 900000×94 / 2700000×38，attempt 0/1/2 与之一一对应，无越界。

---

## Findings（按性价比排序）

### P1-1 交棒「确认」心跳 50h 内 0 次落盘：16 派发 / 0 done / 0 unconfirmed
- 锚点：`pi-auto/src/units/session/settle.ts:107-118`（`watchHandoff` 的 `every(150ms)` 回调），对照 audit.log 实测。
- 证据：`grep -c '"kind":"renew-handoff"'`=16，`renew-handoff-done`=0，`renew-handoff-unconfirmed`=0；
  16 次派发中 12 次在 120s 内出现同 cwd `session-start`（换手确实发生了），却没有任何 done 记录；另 4 次
  120s 内无 `session-start`，之后都是 `session-end reason=quit`（+165s/+607s/+619s/+1858s；其中 Median 一次
  先 `idle-armed`(+851s) 再 quit，属重试回退生效），即派发了、没换手、也没写 unconfirmed。
- 修法：把 `watchHandoff` 的 interval 句柄存到 `rt`，在 `session_start`/`dispose` 前主动 flush 一次判定；
  或改由「新会话 `session_start` 时回读 `last-handoff.json` 的 fromPid」写 `renew-handoff-done`（不依赖旧进程存活）。
- 值得做/风险：值得做（这是「交棒静默停住」唯一可自动观测的通道）；风险低，纯加审计。

### P1-2 后台命令 3 例永久「running」+ `bg-lost` 50h 从未发出
- 锚点：`pi-auto/src/units/bg/store.ts:69-80`（`pruneDeadBgJobs` 删条目**不落审计、不 wake**）；
  `pi-auto/src/units/bg/index.ts:66-83`（只有活进程轮询才发 `bg-lost`）。
- 证据：bg-start 216 / bg-done 203 / bg-cancel 5 ⇒ 8 个 id 无任何后续事件；其中
  `bg-mxe0n7vx-209a`(dir 1.12d)、`bg-mxeszkly-bc02`(0.57d)、`bg-mxeutz43-700f`(0.53d) 永远无 rc，被死索引钉住；
  `bg-lost` 事件 0 次。
- 修法：`pruneDeadBgJobs` 每删一条 `dead` 条目就 `audit({kind:"bg-lost", id, pid})` 并在本会话 wake 一次
  （与 index.ts 轮询路径同文案复用）；这是 20 行内改动。
- 值得做/风险：值得做（否则「命令被 kill」和「命令还在跑」在磁盘上不可区分）；风险低。

### P2-1 死会话的 `bg/<pid>.json` 永不回收，反向钉住 job 目录
- 锚点：`pi-auto/src/units/bg/store.ts:73-108`（`pruneDeadBgJobs` 只处理 `process.pid`；
  `referencedJobIds` 把所有 `*.json` 当「有人认领」）。
- 证据：4 个索引文件 pid=124025/1630587/638300/987068 全死；`bg-mxe0n7vx-209a` 目录 1.12 天仍存在
  （`DEAD_JOB_DIR_AGE_MS=1d` 本应清掉），只因被 `987068.json` 引用。
- 修法：`referencedJobIds()` 里对 `*.json` 先 `kill -0(pid)`，死索引直接 `rm` 并算作 `prune().jobs` 计数；
  `pruneDeadBgJobs` 加一个 `{allSessions:true}` 变体给 `session_start` 调用。
- 值得做/风险：值得做（慢泄漏：4 文件 + 3 目录/当前，稳态随崩溃会话线性增长）；风险低。

### P2-2 agent-handoff 自身 audit.log 与 pi-auto 口径无法对齐（生产事件 0 行）
- 锚点：`pi-agent-handoff/extensions/pi-agent-handoff.ts:227`（唯一写点，只在 `/handoff-new` 命令里）；
  `pi-agent-handoff/src/audit-log.ts:38`。
- 证据：audit.log 仅 2 行，均为 `cwd=/tmp/hdtest3`、同一毫秒的 dispatch+refuse(debounce)（手工测试）；
  `briefs/` 里 2026-12-09T02:46/03:33/03:50Z 三次交接有 brief 落盘，但 audit.log 无对应行；
  pi-auto 侧同期有 16 条 renew-handoff。两侧事件名与写点不对称（auto: renew-*；handoff: dispatch/refuse/swapped）。
- 修法：在 `agent_settled` 派发 `/handoff-new` 处（`extensions/pi-agent-handoff.ts:356`）也补一条
  `{event:"dispatch",via:"tool"}`；并在 `session_start` 回读 `last-handoff.json` 补 `swapped`。
- 值得做/风险：值得做（否则两日志永远对不上账）；**未验证**：那 3 次交接里至少 2 个派发会话是在
  patch（`e925021` 10:13 CST）之前加载的旧实例，缺行可能部分属「旧代码在跑」，需 reload 后复测再定性。

### P2-3 wechat 网关每次启动固定 3 连 `poll-failed`（启动竞态）
- 锚点：`~/.pi/wechat/gateway.log`（`{"kind":"poll-failed","error":"TypeError: fetch failed"}` ×3 + `notify-start-failed` ×1）。
- 证据：Dec 06/07/08 每天 22:00:1xZ（=06:00 本地开机）各 3 条，之后恢复正常轮询（心跳 04:10Z pollOk）。
- 修法：`notify-start`/首轮 `poll` 包一次指数退避（3×~1s→5s），或启动时等 `network-online`；
  把连续失败次数进 `heartbeat.json` 供 `wechat_status` 读。
- 值得做/风险：低优先（每天 3 次、自愈）；仅噪音/可观测性问题。

### P2-4 已废弃的 `pi-auto.service` 失败痕迹仍留在 journal（7 天内 2 条 Failed）
- 锚点：`journalctl --user --since -7days | grep 'pi-auto.service'`；`systemctl show pi-auto.service` = LoadState not-found。
- 证据：Dec 05 09:33 `Result 'timeout'`、Dec 06 15:47 `status=1/FAILURE`；单元文件已不存在，`daemonOk:false`、
  `daemon-probe` 仅 4 条且全 `ok:false/installed:false`。
- 修法：`~/.pi/agent/state/auto/config.json` 里删掉 `daemonOk/daemonRemindedAt` 或加 `"daemonRetired":true`；
  文档注明 daemon 通道已废，避免每轮审计拿这两条 Failed 当现行故障。
- 值得做/风险：报表卫生，P3 级收益；无运行时风险。

### P3-1 mailbox inbox 长期维持 ~300 个空 pid 目录
- 锚点：`pi-mailbox/src/gc.ts:22`（`DEAD_INBOX_AGE_MS=1d`）；`src/paths.mjs:ensureDirs`（每会话建目录）。
- 证据：inbox 309 目录 / 0 文件 / 303 死 pid，全部 <1 天（223 个 12–24h、81 个 1–6h），单分钟峰值 6 个
  → 由 subagent/会话 fanout 产生；gc 按 1 天阈值清理，稳态即 ~300 个空目录。
- 修法：`collectInboxGarbage` 里对「空目录 + 死 pid + 后于 1 个心跳周期(<5min)」的目录直接删
  （空目录无现场可留）；或把 `DEAD_INBOX_AGE_MS` 降到 2h。
- 值得做/风险：可选（非无界增长，只是 inode 噪音）；改动小。

### P3-2 会话 churn 大且硬杀不落 `session-end`（start 1148 vs end 738，差 410）
- 锚点：audit.log `session-start`/`session-end`；单 cwd `pi-hub-suite/pi-hub` 373 次 start / 50h ≈ 7.5 次/小时。
- 证据：end 的 reason 分布 quit 593 / new 70 / resume 32 / reload 24 / fork 19；start fresh 1033 / resumed 115。
- 修法：这是 pi-hub 侧 RPC 会话生命周期，不是本仓 bug；若要可观测，在 pi-hub 进程退出路径补一条
  `session-end reason=hub-restart`，否则「410 次无 end」永远只能理解为「还在跑或被杀」。
- 值得做/风险：只作读数背景，不建议本轮改。

### P3-3 `daemon-probe` 通道形同虚设（4 条全 ok:false，最近一条 installed:false）
- 锚点：`pi-auto/audit.log` 的 `daemon-probe`；`pi-auto/config.json:daemonOk`。
- 证据：4 条全 `ok:false`，最后一条（2026-12-07T06:33Z）`installed:false`；50h 内无新探针。
- 修法：与 P2-4 合并处理——要么删探针审计，要么把 `ok:true` 当作可用条件产出 `daemon-ok` 事件；当前
  「探针只报坏、从不报好」容易让人误判 daemon 只是暂时坏。
- 值得做/风险：低；纯语义清晰化。

### P3-4 若干审计出口实测 0 次（非缺陷，登记为覆盖缺口）
- 锚点：源码声明但 50h 未观测到：`renew-cancelled`、`renew-cancelled-rearmed`、`nudge-cancelled`、
  `nudge-exhausted`、`night-remind`、`boot-brief error`、`timer-prune`、`timers-corrupt`、`wake-failed`、
  `handoff-pending-lost`、`on-wake-idle`。
- 证据：node 对比 `src/`+`extensions/` 的 `kind:"…"` 字面量与 audit.log 实测 kind 集（56 声明 / 36 实测）。
- 结论：这些为「本应罕见」的路径，0 次是**好**；但它们同样没有测试反向证明「触发时会落盘」。
- 值得做/风险：建议在 gate 里加一个「构造一次 nudge-cancelled / wake-failed，断言 audit 行出现」的用例；
  否则这些 name 与 P1-1 一样，可能是「写了但从不执行」的假心跳。

---

## 明确无异常（有数字）
- 计时器：`74 = 42 fired + 18 cancel + 14 superseded`，`timers/` 0 残留，`timers-corrupt 0`。
- session 状态件：6 文件 6 活 pid，0 死件（`state-prune` 已一次清 948）。
- mailbox：0 在途件、0 `.delivering` 卡件、0 `.stale`、`requeued.log` 未生成（=从未发生 >10min 卡件）。
- wechat：队列（inbox-queue/pending/working/outbox/failed）全 0；`sent` 1 件（Dec 04）；无积压。
- systemd：`list-units --state=failed` = 0 条；docs-health.timer 最近成功 09:01 CST、Result=success。
