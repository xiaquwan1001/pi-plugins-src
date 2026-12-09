# w1 — pi-auto P1-1 / P1-2 / P1-4 / P1-5

改了什么：确认窗 3s→15s（注释写明须 > promptTimeoutMs 5000，轮询机制不动）；aborted 撤回交棒后 keepAlive=true
则 touch(idle-wait)+armIdle+审计 `renew-cancelled-rearmed`（off 只清不排）；bg 轮询 rc 缺失时查 pidAlive，死则
wake（含 command+日志尾）+审计 `bg-lost`+移出索引；新增 `pruneDeadSessionStates()` 并在 session_start 的
bg.prune() 后调用、非 0 才审计 `state-prune`。共 +4 用例（85/85）。

4 个锚点：
- `src/units/session/settle.ts:35` `DEFAULT_SWAP_CONFIRM_MS = 15_000`
- `src/units/session/settle.ts:239-243` aborted 支 `armIdle` + `renew-cancelled-rearmed`
- `src/units/bg/index.ts:63` `pidAlive(job.pid)` + `:83` `bg-lost`
- `src/kit/state.ts:70` `pruneDeadSessionStates`；`extensions/pi-auto.ts:109` `state-prune`
阴性控制（改坏→红→还原→绿，node --test --test-name-pattern）：
- P1-1 15_000→3_000 ⇒ pass0/fail1；P1-2 删 rearm 块 ⇒ 0/1；P1-4 `pidAlive`→`true` ⇒ 0/1；
  P1-5 判活恒 continue ⇒ 0/1；全部还原后 4/4 pass。
- `npm test -w pi-auto`：tests 85 pass 85 fail 0。
- `gate.sh --lane w1`：SUMMARY pass=8 fail=0 skip=0，退出码 **0**。

遗留：P1-4 只按 pid 判活（BgJob 无 procStart，pid 复用可能漏判，注释已写、方向保守）；不新增 contract 导出
（`pruneDeadSessionStates` 经 `export * from kit/state.ts` 自动带出）；未做定时 GC（按 PLAN）。
