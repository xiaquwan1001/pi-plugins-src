# 会话进程退出后的接手缺口 —— 最小切入方案（调查，2026-12-10）

**推荐落点（一句）**：D —— 一个 systemd user timer 驱动的独立小脚本 `~/.pi/agent/bin/handoff-watch`，
读 pi-auto 的会话状态文件 + `/proc` 判活 + hub 的 `POST /v1/sessions{id}` / `POST /v1/handoff` 接手；
pi-auto 只加 1 行审计字段，hub 与 pi-agent-handoff **零改动**。

## 结论先行（为什么不选 A/B/C）

- **A（pi-auto 内）不能自足**：`session_shutdown` 之后没有任何本包代码会再运行（`extensions/pi-auto.ts:119-137`），
  「消费方」必须落在进程外 ⇒ A 只能作为 D 的一个**字段贡献**，不是落点。
- **B（pi-agent-handoff 内）覆盖太窄**：provider 在进程内、TUI 启动扫描只能救「交棒断了且人马上重开会话」这一种，
  对「人不再开」无解；且该包的 `last-handoff.json` 消费端只认 `fromPid === process.pid`（`src/last-handoff.ts:130-146`），
  跨进程不可复用。
- **C（hub 定时/事件扫）覆盖面最小且可靠性最差**：hub 只认自己 spawn 的会话；TUI 会话在它眼里只是
  `sessions-index.mjs` 里的文件（`live:false`），**没有「进程退出」事件**（`pi-session.mjs:211-214` 的 `exit` 只对 hub 子进程）。
  实测 `pi-hub.service` 正处在 auto-restart 死循环（859 次重启，端口被手工起的 v0.25.2 占用）——
  把无人值守接手的判据放进一个会崩、会重启、且不由 systemd 管的进程里，等于把缺口搬到另一个缺口。
- **D 自足**：本机已有 23 个 user timer + `automation --check` 体检生态；脚本与两个插件都不 import，
  只读公开状态文件/审计、只调 hub 的既有 HTTP 契约 ⇒ 任一插件升级都不会把它弄坏。

## 候选对比表

| | 改哪些文件 | 「该接手」判据来源 | 幂等/去抖 | 失败可见性 | 测试影响面 |
|---|---|---|---|---|---|
| A pi-auto | `extensions/pi-auto.ts:131`（+1 行）；可选 `src/kit/state.ts` 加 `exitReason` | 只有本进程知道的字段（keepAlive/phase/idleDueAt） | **无消费方**，谈不上 | `state/auto/audit.log` | 改动极小；`test/pi-auto.test.mjs` 对 session-end 字段有断言则需补 |
| B pi-agent-handoff | `src/confirm.ts`（`recordSwapOnStart` 已存在，需放宽 pid 门），`src/last-handoff.ts:130-146`，`extensions/*.ts` 启动扫描 | 仅「交接未消费」一种 | 复用 15 s/30 min 窗口（`last-handoff.ts:27-32`） | `state/agent-handoff/audit.log`（字段已是跨包契约） | 触碰跨包契约字面量，`gate.sh` w3 lane 对拍；风险中 |
| C hub | `src/server.mjs` 的 `reaper`（:1175，60 s）+ 新 `src/session-watch.mjs`；读 pi-auto 状态 = 跨仓耦合 | 同 D，但 hub 看不到 TUI 退出 | hub 内存 dedupe（`handoff.mjs:121`）重启即失效 | hub 日志 | 需新增 hub 单测；hub 崩了整体失效 |
| **D timer+脚本** | 3 新文件（脚本/unit/timer）+ pi-auto 1 行 | 磁盘状态 + `/proc` + 两份审计 + hub `live` 列表 | 全局 flock + `O_EXCL` claim + 30 min 冷却 | 自己的 audit + journal + `automation --check` | 不动任何插件测试；脚本自带 `--selftest`/`--dry` |

## 判据（可机检，逐条给证据面）

候选集：`~/.pi/agent/state/auto/session-<pid>.json`（活的 7 份实测全部 pid 仍存活；死件由 pi-auto 自己在下次
`session_start` 删掉 —— `extensions/pi-auto.ts:105`、`src/kit/state.ts:96-125` 的判据就是 `pidAlive(pid, procStart)`，
watcher 用**完全相同的判据**，不另立一套）。

全部为真才接手（G0 为候选，G1–G4 为门）：

- **G0 死进程**：`pidAlive(pid, procStart) === false`（`/proc/<pid>/stat` starttime 对不上；`paths.ts:17` 同 kit 口径）。
  崩溃/`SIGKILL` 无 `session-end` 行，只能靠这条；正常 `quit/close` 两者都成立。
- **G1 已授权续跑**：`keepAlive === true`。`keepAlive === false` 的收工会被 `removeState` 删文件（`pi-auto.ts:134`），
  残留的 false 只可能是「off 之后崩溃」，此时交给 G2 的**硬等待件**判定，绝不因 false 而接手。
- **G2 有未兑现的等待（任一）**：
  a) `idleDueAt !== null` 或 `phase ∈ {idle-wait, handoff, renew}`（已排的轻推/交棒没人投递）；
  b) `state/auto/timers/<pid>.json` 非空（该会话自己的计时器；实测样本含 `dueAt/note/cwd`）；
  c) `state/auto/bg/` 里有同 `cwd` 未收尾 job；
  d) **交棒断线**：`state/agent-handoff/audit.log` 里该 `sessionId` 有 `dispatch` 而无 `swapped`/`toSessionId`，
     且末条 `refuse.reason ∈ {timeout, pending-lost}`；
  e) `~/.pi/agent/mailbox/inbox/<pid>/` 非空（未投递信件；新 pid 收不到 ⇒ 必须在 kickoff 文案里点名，见风险）。
- **G3 该 cwd 没有活会话**：`mailbox/presence/*.json`（含 `pid/cwd/heartbeatAt`）里无同 cwd 活 pid；
  且 hub `GET /v1/sessions?live=1`（`server.mjs:1686`）无同 cwd 活会话。这条是防双开的主门。
- **G4 幂等/去抖**：全局 `flock`；`state/auto/takeover/<sha8(cwd)>-<fromSessionId>.claim` 用 `O_EXCL` 写
  `{at, pid, action, result}`，存在即跳过（TTL 6 h）；同 cwd 冷却 30 min（对齐 `last-handoff.ts:32` 的同会话窗）；
  同一会话最多 1 次。

**假阳/假阴（用本机历史量化）**

- 只判 `keepAlive` 完全不可用：`state/auto/audit.log` 共 1048 条 `session-end`，其中 `quit` 835 条、
  **753 条 `keepAlive:true`**（88%）⇒ 单条判据的假阳率 ≈ 90%，必须叠 G2。
- G2d 的假阳最低（语义就是「交接没人接」）：`state/agent-handoff/audit.log` 36 个会话、36 次 `dispatch`、
  15 次 `swapped`；`dispatch` 后无落地且末条 `timeout|pending-lost` 的 = **8 个会话**（另有 12 个是
  `not-tui`/`debounce` 的**有意**拒收）⇒ 真实缺口在过去两周出现 8 次，可枚举、可回放。
- 假阳：会话结算完、`keepAlive` 仍开着、`idleDueAt` 排着当天下一跳，然后人主动关终端。G2a 会命中 ——
  这是**策略选择**而非 bug（`auto on` 的字面承诺就是「我走了你继续」）；若觉得太吵，把 G2a 降级为
  「仅当 `PI_TAKEOVER_ARMED=1`」，保留 G2b/c/d 默认开。
- 假阴（可接受）：`keepAlive=false` 收工已删状态文件 ⇒ 「从没 off 过就崩溃」与「off 后崩溃」不可区分；
  两者都不该接手，属良性假阴。非 pi-auto 会话（未装插件、子进程、`PI_AUTO_AGENT_STATE` 另指）不在扫描范围 —— 明确写进脚本头部边界。

## 最小改动清单

| # | 绝对路径 | 动作 | 行数 |
|---|---|---|---|
| 1 | `/home/xuqianhui/.pi/agent/bin/handoff-watch` | 新增（python3，`--once/--dry/--selftest/--json`；G0–G4 + 动作分流 + 审计） | ~230 |
| 2 | `/home/xuqianhui/.config/systemd/user/pi-handoff-watch.service` | 新增（`Type=oneshot`，`ExecStart=%h/.pi/agent/bin/handoff-watch --once`，`Nice=19`） | 10 |
| 3 | `/home/xuqianhui/.config/systemd/user/pi-handoff-watch.timer` | 新增（`OnBootSec=3min` + `OnUnitActiveSec=90s`，`RandomizedDelaySec=15`，`Persistent=false`） | 9 |
| 4 | `/home/xuqianhui/pi-plugins/pi-auto/extensions/pi-auto.ts:131` | 改 1 行：`session-end` 审计补 `pid`、`sessionId`、`phase`、`idleDueAt` | +1/−1 |

动作分流（脚本内的 12 行分支，不是新组件）：

- `contextPercentMax >= handoffThreshold`（默认 35，`src/policy/handoff-policy.ts:9`）或 G2d 命中 ⇒
  `POST /v1/handoff {cwd, brief:<归档 brief 原文>, kind:"auto", stopOld:false}`（brief 在
  `state/agent-handoff/briefs/<ts>-<sessionId>.md`，Landed 判据见 `handoff.mjs:96-208`）。
- 其余 ⇒ **true resume**：`POST /v1/sessions {id:<sessionId>, cwd}`（`server.mjs:1757`，
  `pi-args.mjs` 传 `--session-id`）→ `POST /v1/sessions/<id>/prompt {message:"【pi:auto:takeover】…"}`
  （`server.mjs:1955`）。保留原始上下文，不需要合成 brief。

与「pi-auto 不做 loop」的兼容说法：pi-auto 的边界是**本进程内不续轮、不自拉起、无守护进程**（`README.md:3`、
`extensions/pi-auto.ts:4`、`src/units/session/settle.ts:142`、`afterSettled` 对 `completed` 直接 return `settle.ts:235`）。
watcher 是**进程外的运维单元**，权限与「人/任何启动器」同级；pi-auto 侧只多一行审计字段，不做任何决策、不 import
watcher ⇒ 边界不变。一句话对外表述：**「谁开新会话」仍归启动器（hub）；pi-auto 只负责把「我为什么结束」写清楚。**

## 验收 gate（可证伪，逐条给命令/判据）

1. **阴性对照（真收工不乱开）**：手造 `session-9999999.json`（`keepAlive:true, phase:"settled", idleDueAt:null`,
   无计时器/job/brief，pid 不存在）→ `handoff-watch --once` 退出 0，审计 `skip reason=no-pending-work`，
   `GET /v1/sessions?live=1` 前后条数不变。
2. **干跑**：`--dry` 输出 plan JSON（tier/action/brief 来源/目标 id），零 HTTP 写。
3. **真阳性（≤2 min）**：开一个真实会话（`~/y700-elden`，auto on），`auto_timer({after:"10m"})` 后 `kill -TERM <pid>`
   → 90 s 内 hub 出现同 `id` 的 live 会话（resume 路径，`id` 不变），审计 `takeover action=resume ok=1`；
   再确认旧 `session-<pid>.json` 被新会话 `session_start` 的 `pruneDeadSessionStates` 清掉（`state.ts:96`）。
4. **双开守卫**：同一 cwd 保持一个活 TUI 时重放 #3 ⇒ 必须 `skip reason=live-owner`。
5. **幂等**：连续跑 3 分钟（每 30 s）只产生 1 个会话、1 份 claim；第二/三次 `skip reason=claimed`。
6. **失败可见性**：`PI_HUB_URL` 指向死端口 ⇒ `result=hub-unreachable`、不建会话、1 小时内最多 3 次尝试。
7. **运维纪律**：`~/.pi/agent/bin/automation --check` 退出 0（新脚本落在受管目录 `~/.pi/agent/bin`，见其 `DOMAINS`）。

## 风险

- **双开会话（最大）**：G3 只按 `cwd` 去重；同项目不同子目录、或桌面 TUI 刚开还没写 presence 时会漏。
  第二道保险是 hub 的 owner 指针：`POST /v1/sessions{id}` 前 `#assertOwnerFree`（`pi-session.mjs:180`，
  判据 `ownerConflict`/`ownerAlive`，死主可接管），冲突回 409 `session_locked` ⇒ watcher 必须把 409 当
  **成功跳过**（`skip reason=session-locked`），不要重试。
- **握手重复**：hub 的 `(from, sha256(brief))` 幂等表只在内存（`handoff.mjs:121`），hub 重启即失效；且 watcher
  生成的 brief 若含时间戳就永不命中 ⇒ **不依赖 hub dedupe**，claim 文件是唯一权威。
- **`--resume` 语义**：resume 保留原会话（含膨胀上下文），一醒来就可能立刻撞交接线 → 交棒乒乓。
  用「过线走 brief 新会话」的分流压住；另一处差异：`--session-id` 会**续写同一份 jsonl**，而 `/v1/handoff` 建新文件，
  两者在 hub 的 `handoffs.json` 血缘里表现不同（resume 无 `parentId` 边）。
- **崩溃 vs 正常退出**：`SIGKILL`/OOM/宿主 abort 不跑 `session_shutdown`（`pi-auto.ts:119`），没有 `session-end` 行，
  `phase` 可能停在 `settle`/`start`；此时**只有 G2b/c/d 的硬等待件**才接手，宁可少接不多开。
- **文件锁/竞态**：三个写方同时在动这批文件 —— watcher 的 claim、pi-auto 的 `pruneDeadSessionStates`、hub 子进程的
  owner 指针（`pi-session-integrity/src/guard.mjs:432` 退出时释放）。claim 必须在读完状态后**立刻** `O_EXCL` 落盘；
  「文件已被删」一律当「别人处理了」，直接 skip（不报错）。
- **字段漂移**：`session-<pid>.json` 无 `schemaVersion`（`src/kit/state.ts:14-42`）。watcher 只依赖
  `{pid, cwd, sessionId, keepAlive, phase, idleDueAt, procStart}` 七个键，任一缺失即 skip 并审计
  `skip reason=schema-drift` —— 插件改字段只会让接手变迟钝，不会误开。
- **hub 不在 systemd 手里**（实测：`pi-hub.service` 859 次 auto-restart，6768 被手工实例占用）⇒ 端点/token 必须按
  `~/.config/pi-hub/listen.json` + `~/.config/pi-hub/token` 解析（与 `pi-agent-handoff/src/hub-provider.ts:121-147` 同口径），
  不要写死端口或假定 systemd 拉起的那一个是真身。

## 证据附录（文件:行 或命令输出）

- `pi-plugins/pi-auto/extensions/pi-auto.ts:119-137`：`session_shutdown` 只撤句柄 + 写 `session-end`；
  `:134` `if (!state.keepAlive) removeState(state.pid)`。
- `pi-plugins/pi-auto/src/units/session/settle.ts:142`（不做 loop）、`:235`（`completed` 直接 return）。
- `pi-plugins/pi-auto/src/kit/state.ts:96-125`（`pruneDeadSessionStates` 判据）、`pi-plugins/pi-auto/src/kit/paths.ts:17`（`pidAlive` re-export）。
- `pi-plugins/pi-agent-handoff/src/last-handoff.ts:130-146`（`consume()` 只认 `fromPid === process.pid`）、`src/confirm.ts`（`recordSwapOnStart`）、`src/wait.ts:19`（90 s 上界）。
- `pi-hub-suite/pi-hub/src/server.mjs:1757`（POST /v1/sessions，带 `id` 即 resume）、`:1955`（prompt）、`:1686`（`?live=1`）、`:1789-1796`（handoff 路由）、`:1175`（60 s reaper）。
- `pi-hub-suite/pi-hub/src/handoff.mjs:96-208`（submit 全流程 + 幂等表 `:121`）、`src/pi-session.mjs:40,180`（owner 冲突门）、`:211-214`（子进程 exit → 只对本 hub 会话生效）。
- 命令：`grep -ao '"kind":"session-end"[^}]*'` 统计 → 1048 条 / `quit` 835（`keepAlive:true` 753）。
- 命令：`agent-handoff/audit.log` 配对统计 → 36 会话 / 36 dispatch / 15 swapped / 8 `dispatch` 未落地且末条为 `timeout|pending-lost`。
- 命令：`systemctl --user status pi-hub` → `activating (auto-restart)`，`Scheduled restart job, restart counter is at 859`，端口 6768 被 v0.25.2 占用。
- 命令：`ls ~/.pi/agent/state/auto/session-*.json`（7 份，全部 pid 存活；`phase=settled` 5 份、`start` 1 份）—— 说明当前样本里**没有**死件在等接手（缺口是「发生过但没留痕」，见 8 次 timeout）。
