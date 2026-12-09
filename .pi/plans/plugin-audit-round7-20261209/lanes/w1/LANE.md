# w1（pi-auto）第 7 轮整改 · 结论 + 读数

**结论**：A1-F1/F2/F3/F4/F5/F6/F7/F8/F11、A3-P1-1/P1-2、A2-F9/F10、A3-P3-4 全部落地，无 scope 外改动。
**gate**：`gate.sh --lane w1` ⇒ pass=21 fail=0 skip=0；`--fast` ⇒ 20/0/1（S:test skip）。
**测试**：`node --test pi-auto/test/*.test.mjs` ⇒ 105/105（基线 93，+12；helpers 新增 `handoffThrow` 夹具）。
**typecheck**：`npx tsc -p tsconfig.json --noEmit` ⇒ rc=0。

**改了什么**
- F1 boot：陈旧 INBOX 归档后不 return，继续拼简报投 pointers，`boot-brief` 记 `inbox:"stale-archived"`。
- F2 runtime：`pendingTimer`+`pendingSeq`；`setPendingHandoff/armPendingTimeout/clearPendingHandoff` 唯一挂点（置位/派发/Esc 都撤句柄，回调校验代际号）。
- F3/F4/F5/F7 settle：`idle-cleared reason=outcome` + `PI_AUTO_SETTLE_FALLBACK_MS`(30s，到点仍 settle 且 keepAlive⇒touch+armIdle)；auto 派发抛错 `handoff-dispatch-failed`+armIdle；重试支也 armIdle；重试耗尽先查 keepAlive 否则 `idle-skip`。
- F6/F11 timer/store：prune 正则收 `.bad`（仅死 pid，删前 `timers-bad-pruned`）；salvage 用模块级 `salvageWarned` 同文件只告警一次。
- A3-P1-1 session/start：`session_start` 读 `last-handoff.json`，`fromPid !== process.pid` ⇒ `renew-handoff-done(from:"last-handoff")`+删文件，坏 JSON 当没有。
- A3-P1-2 bg/store：`referencedJobIds` 回收死 pid 的 `bg/<pid>.json`（`bg-index-pruned`）；`pruneDeadBgJobs` 每条 `bg-lost` + 本会话 wake 一次。
- A2-F9/F10：`kit/schedule.once` 转出 pi-plugin-kit；审计轮转上限取 `DEFAULT_LOG_MAX_BYTES`。F8：CHANGELOG 2.1.0 补 contract 收窄（13 条 export *→12 条显式名单，实导 113→48）。P3-4：`nudge-cancelled` 构造即落盘用例。
- 文件：units/{boot/index, session/{runtime,settle,start,switch}, timer/store, bg/{store,index}}.ts、kit/{schedule,paths}.ts、test/{pi-auto,boot-brief}.test.mjs、test/helpers.mjs、README.md、CHANGELOG.md。

**阴性控制**（12 组：改坏⇒红⇒还原⇒绿）：F1 2红 / F2 1红（cancel+代际号同时拿掉）/ F3 2红+gate红 / F4 1红+gate红 / F5 2红 / F7 1红 / F6 1红 / F11 1红 / P1-1 1红 / P1-2 各1红（死索引 gate 也红）/ F9 gate红 / F10 gate红 / P3-4 1红。

**残留**：① gate 的 hasgrep 型判据（重试支 armIdle、审计上限、`.bad`、`bg-lost`、last-handoff）可被**注释文字**满足（基线即 PASS），真判据在新用例；gate.sh 不在本 lane 边界，建议 w6/L0 收窄成代码行匹配。② w1 代码改动未进 CHANGELOG 新段（本 lane 禁 bump；按 wave C 的 2.1.1 补记）。
