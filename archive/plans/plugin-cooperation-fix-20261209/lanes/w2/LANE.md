# w2 — P1-3：`/handoff-new` 的两处等待加有界上界

**改动**：新 `src/wait.ts`（`withTimeout` + `WaitTimeoutError{label,ms}` + `waitTimeoutMs()`：`PI_AGENT_HANDOFF_WAIT_MS`，未设置/空串/非法/≤0 ⇒ 90 000，先 trim 再 parse 以避开 `Number("") === 0`）；`extensions/pi-agent-handoff.ts` 把 `ctx.waitForIdle()` 与 `ctx.newSession({...})` 各包一层，超时 ⇒ `rollback()` **然后** `refuse("timeout", <label + 毫秒>)` + `return`（不 throw、单条 error notify）；`previousHandoff` 快照前移到等待之前，超时才回滚得到同一次 attempt。成功 / `switch-cancelled` / `error` 语义不变；`session_handoff` 与 pi-subagents 探测未动。另：`src/audit-log.ts` reason 清单补 `timeout`、`test/harness.mjs` 的 `clearSwitchEnv` 清该 env、CHANGELOG `## Unreleased`。

**测试**（`test/wait-timeout.test.mjs`，3 例）：`waitForIdle` 永不 settle ⇒ 返回 + 审计 `refuse/reason:"timeout"`（含 label 与 25 ms）+ 单条 error notify + `last-handoff.json` 回滚 ⇒ tool 重试不被去抖挡；`newSession` 永不 settle 同型 + 裸 `/handoff-new` 能重放（含 goal）；上界默认 90 000。用 `Promise.race(2 s)` 把「挂住」变成可断言失败。

**门（全绿）**：`npm test -w pi-agent-handoff` 79/79（原 76）· `node pi-mailbox/bin/contract-check.mjs` pass=20 fail=0 · `npx tsc -p tsconfig.json --noEmit` rc=0 · `gate.sh --lane w2` **pass=7 fail=0 skip=0**。

**阴性控制（做坏⇒红⇒已还原）**：删 `waitForIdle` 包装 ⇒ `actual: 'STILL_WAITING'`；`newSession` 包装恒等化 ⇒ 该例红(2005 ms)；`waitTimeoutMs` 的 `>0`→`>=0` ⇒ 默认值例红(`actual: 0`)；删 `refuse("timeout",` 行 ⇒ gate 该条 FAIL。gate 修正（supervisor 授权 A）：`'refuse\\("timeout"'` 单引号里 `\\` 原样进 ERE =「字面反斜杠 + 未闭合分组」⇒ 对任何源码恒 FAIL；改 `grep -qF 'refuse("timeout",'`，并把注释里的 `refuse("timeout")` 写成 `refuse(reason="timeout")`，保证唯一命中是真调用。

**残留**：超时只是「我方不再等」，宿主那次 select/swap 仍可能事后 settle（迟到 `withSession` 会照旧 notify），无法取消；90 s 是拍定值（远大于正常收尾，未对着 `promptTimeoutMs` 推导），env 可覆盖。
