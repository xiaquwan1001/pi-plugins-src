# PLAN — 插件配合审计的 P1 修复批（2026-12-09）

依据：`.pi/plans/plugin-cooperation-audit-20261209/REPORT.md` §1（7 条 P1，全部有代码锚点与 L0 复核）。
**只修 7 条 P1**；P2/P3 不动（避免把取证批变成大重构）。不改 `CORE_API_VERSION`、不 bump version（记各包 CHANGELOG `## Unreleased`）、不发 npm、不新增 systemd 单元。

## 已定决策（lane 不要重新讨论）

- **P1-1**（pi-auto `settle.ts`）：换手确认窗默认 **3 s → 15 s**（`PI_AUTO_HANDOFF_CONFIRM_MS` 仍可覆盖）。
  理由：确认是「轮询状态文件里的 sessionId」，换手一落盘 150 ms 内就能看到；15 s 只是失败判定的上界，
  唯一硬约束是必须大于 pi-subagents 的 `promptTimeoutMs`（本机 5 s）。**不改事件驱动**（省掉 runtime 字段与
  `session_start` 耦合，收益相同）。
- **P1-2**（pi-auto `settle.ts`）：`renew-cancelled`（aborted）支清 pending 后，若 `keepAlive` 仍为 true
  就 `rt.touch({phase:"idle-wait"})` + `rt.armIdle(cur)`，并审计 `renew-cancelled-rearmed`；`keepAlive=false` 不排。
- **P1-4**（pi-auto `bg/index.ts`）：轮询里 `rc === undefined && !pidAlive(job.pid)` ⇒ 按「命令消失」结单：
  从索引移除、`wake` 一条说明（含日志尾）、审计 `bg-lost`。只在「rc 缺失」时判，不碰正常完成路径；
  pid 复用风险在注释里写明（BgJob 没有 procStart，单靠 pid 只能尽力）。
- **P1-5**（pi-auto）：`kit/state.ts` 新增 `pruneDeadSessionStates()`：扫 `autoRoot()` 的 `session-<pid>.json`，
  跳过本进程；文件里 `procStart` 与当前该 pid 的 starttime 不符（或 pid 不存在）⇒ 删。在
  `extensions/pi-auto.ts` 的 `session_start` 里 `bg.prune()` 之后调用并审计 `state-prune`。**不做定时 GC**。
- **P1-3**（pi-agent-handoff）：`waitForIdle()` 与 `newSession()` 各加 `withTimeout(promise, ms)`
  （`PI_AGENT_HANDOFF_WAIT_MS` 默认 90 000）。超时 ⇒ `rollback()` + `refuse("timeout")` + notify，
  然后正常 return（不 throw）。**顺序**：rollback 必须先于 refuse（refuse 只落审计/通知）。
- **P1-6**（pi-mailbox `src/delivery.ts` + `index.ts`）：`send` 的返回若是 thenable，**先不删件**——
  resolve 后再删 + 记 `delivered`；reject 时 `requeueClaimed()` + `logLine("error")` + 返回 false。
  `.delivering` 认领已保证不会重复投递；`drainInbox` 同步签名不变（异步结果只更新计数/日志）。
- **P1-7**（pi-session-integrity `src/guard.mjs`）：加 `inTurn`（`agent_start` 置 true，`agent_settled`/
  `session_shutdown` 清 false），`claimNow` 的 `mode` 改成 `amOwner || writingAsFollower || inTurn ? "session" : "follower"`；
  且 `refreshOwner` 返 null 时若 `inTurn` 则置 `writingAsFollower = true`（丢主但仍在写 ⇒ 至少不谎报 follower）。

## Lane 表

| lane | 边界（只改这些文件） | 任务 | gate |
|---|---|---|---|
| w1 | `pi-auto/src/units/session/settle.ts`、`pi-auto/src/units/bg/index.ts`、`pi-auto/src/kit/state.ts`、`pi-auto/extensions/pi-auto.ts`、`pi-auto/test/**`、`pi-auto/CHANGELOG.md` | P1-1 / P1-2 / P1-4 / P1-5 + 各 1 条回归 | `--lane w1` |
| w2 | `pi-agent-handoff/extensions/pi-agent-handoff.ts`、`pi-agent-handoff/src/**`、`pi-agent-handoff/test/**`、`pi-agent-handoff/CHANGELOG.md` | P1-3 + 超时用例 | `--lane w2` |
| w3 | `pi-mailbox/index.ts`、`pi-mailbox/src/delivery.ts`、`pi-mailbox/test/**`、`pi-mailbox/CHANGELOG.md` | P1-6 + reject 用例 | `--lane w3` |
| w4 | `pi-session-integrity/src/guard.mjs`、`pi-session-integrity/test/**`、`pi-session-integrity/CHANGELOG.md` | P1-7 + 降级用例 | `--lane w4` |

## 纪律

- 只改自己 lane 的文件；不 `git add/commit`、不 `npm install`、不跑根 `npm test`、不 `/reload`。
- 每包只跑 `npm test -w <pkg>`（write-guard 不在本批）与 lane gate；新增用例必须有**阴性控制**（改坏必红），
  写进 lane notes。
- 不改公开导出名；需要新导出时确保 `tsc --noEmit` 仍绿（根 tsconfig）。
- 落盘 `.pi/plans/plugin-cooperation-fix-20261209/lanes/<lane>/LANE.md`（≤20 行）。

## 验收（L0）

1. `bash .pi/plans/plugin-cooperation-fix-20261209/gate.sh --lane all` rc=0（SKIP 为 0）。
2. 全包测试：auto / handoff / mailbox / session-integrity 全绿；`node pi-mailbox/bin/contract-check.mjs` pass=20 fail=0；`npx tsc -p tsconfig.json --noEmit` rc=0。
3. 行为验收（可复核）：P1-4 的死锁探针 `/tmp/autoaudit/repro-deadlock2.mjs` 改造后 10 轮内能重新 armIdle；
   P1-6 的 reject 用例件仍在 `inbox/`。
4. 报告 `.pi/plans/plugin-cooperation-fix-20261209/REPORT.md`（改了什么 / 门 / 残留）。

## L0 更正（2026-12-09，w1 落地后实测）

- 验收第 3 条的「P1-4 死锁探针」原始脚本（`/tmp/autoaudit/repro-deadlock2.mjs`）**不能用来判 P1-4**：
  `test/helpers.mjs` 的环境隔离让扩展看不到 `PI_AUTO_BG_POLL_MS`（实测轮询间隔恒为默认 5000ms），
  脚本只等 500ms ⇒ 轮询根本没跑，结论不可用。
- 正确探针：`.pi/plans/plugin-cooperation-fix-20261209/repro-bg-lost.mjs`（等 6.5s 让默认 5s 轮询跑一拍）。
  修复后实测：`bg-lost` 出现、`wake` 投出「后台命令消失」、随后 settle 的 `idleDueAt` 非 null（修复前为 null）。
