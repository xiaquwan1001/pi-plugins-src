# L1-seam FINDINGS — pi-agent-handoff × pi-auto × pi-mailbox 交接全链路（只读取证）

审计对象：`e925021`（HEAD）· 工作树干净（`git status --porcelain` → 4 条 untracked，全是 `.pi/plans/*`）
取证时间：2026-12-09 · 机器：本机（node v24.22.0）

## 0. 复跑过的命令（baseline，全部 rc=0）

| 命令 | 输出 |
|---|---|
| `cd pi-agent-handoff && node --test 'test/*.test.mjs'` | `ℹ tests 76 / pass 76 / fail 0` |
| `cd pi-auto && node --test 'test/*.test.mjs'` | `ℹ tests 81 / pass 81 / fail 0` |
| `cd pi-mailbox && node --test 'test/handoff-seam.test.mjs' 'test/session-replacement.test.mjs'` | `ℹ tests 15 / pass 15 / fail 0` |
| `node pi-mailbox/bin/contract-check.mjs` | `SUMMARY pass=20 fail=0`（C1–C19，任务书写 17，实际已到 19） |
| `node --input-type=module -e "…detectSubagentsSupport()…"` | `{found:true, version:"0.90.0", supportsSessionSwitch:true, configuredPolicy:"take"}`；`switchBridgeHint() → undefined` |

---

## 1. 完整状态机（逐跳：触发者 / 持久化点 / 失败返回值）

### 1A. `auto_switch({action:"handoff"})`（pi-auto 显式交棒，主线）

| # | 跳 | 触发者 | 代码 | 持久化点 | 失败返回值/分支 |
|---|---|---|---|---|---|
| 1 | 起意 | agent 调工具 | `pi-auto/src/units/session/switch.ts:93` | `touch()` 写 `<autoRoot>/session-<pid>.json`（`runtime.ts:139`） | 无 `done` → `fail(...)`（`:96`）；`!handoffCommandAvailable()` → `fail(...)`（`:98`） |
| 2 | 清场 + 挂号 | 同上 | `switch.ts:109` `rt.clearPendingForOff(cwd)` → `runtime.ts:158` → `ports.dropWaiting`(`timer/index.ts:92`) + `waker.clear` | `timers/<pid>.json` 被重写（撤掉本 cwd 计时器）；`<pid>.json` 写 `phase:"renew"`（`:110`） | `pendingHandoff` 只在内存（`switch.ts:111`）**不落盘** |
| 3 | 审计 | `audit({kind:"renew-requested"})` `switch.ts:113` | `<autoRoot>/audit.log` | — |
| 4 | 本轮收尾 | pi 的 `agent_before_settle` → `beforeSettle` `settle.ts:131` | `if (rt.pendingHandoff) { rt.clearIdle(); return; }` `settle.ts:164-168` | `<pid>.json` 里 `idleDueAt:null` | **不再排 idle**（这正是死状态的起点） |
| 5 | 派发 | `agent_settled` → `afterSettled` `settle.ts:228` | `rt.pi.sendUserMessage('/handoff-new <brief>', {deliverAs:"followUp", expandPromptTemplates:true})` `settle.ts:240` | 审计 `renew-handoff` `:242` | 抛错 → `renew-handoff-failed` + `setKeepAlive(false)`（仅 renew 支）`:253-255` |
| 6 | **落地确认（新）** | `watchHandoff` `settle.ts:52-92`，150ms 步长、3s 窗口 | `readState(process.pid)?.sessionId !== before` | 审计 `renew-handoff-done`(`:61`) / `renew-handoff-unconfirmed`(`:66`) | 未确认 → `rt.wake(重试)`（`:79-87`）→ 仍失败 → `rt.touch(phase:"idle-wait") + rt.armIdle`（`:88-90`） |
| 7 | 命令执行 | pi 宿主：`prompt()` 里 `_isEmittingAgentSettled` ⇒ 推入 `_deferredSettledActions`（`node_modules/…/dist/core/agent-session.js:1719-1720`、`:767-776`），settled 发完后逐条 await | `/handoff-new` handler `pi-agent-handoff.ts:277` | 审计 `dispatch`(`:302`)、`refuse(reason)`(`:290-293`)、`swapped`(`:367`) | 7 条出口见 §1C |
| 8 | 闸门 | 上面 handler，顺序：`no-brief`(:295) → `brief-too-large`(:303) → `debounce`(:311) → `same-session`(:317) → `not-tui`(:322) | `last-handoff.json`（读 `clock()`/`sameSessionAt()`，`src/last-handoff.ts:74-108`） | `<STATE_DIR>/last-handoff.json` `{at,fromPid,sessionId,cwd}` | 全部 `refuse()` → 只 `ui.notify`+audit，**不 throw** |
| 9 | 等闲 | `await ctx.waitForIdle()` `:325` | 无 | 无 | **无超时**（见 F-04） |
| 10 | 记章 | `pending = undefined` `:335`；`lastHandoff.stamp(now, sessionId, cwd)` `:336` | `last-handoff.json` | — |
| 11 | `session_before_switch` | pi 宿主 `emitBeforeSwitch("new")`（`dist/core/agent-session-runtime.js:159`，`targetSessionFile` 未传） | 处理器：pi-subagents `src/extension/index.ts:505` → `session-switch.ts:80-121`；pi-session-integrity `src/guard.mjs:385-387` **直接 return** | pi-subagents 自己 state | `{cancel:true}` ⇒ `newSession` 返回 `{cancelled:true}` ⇒ handler `rollback()` + `refuse("switch-cancelled")`（`:357-365`） |
| 12 | teardown 旧会话 | `teardownCurrent("new")`（runtime.js:112-119）：`session.abort()` → `session_shutdown` → `session.dispose()` | pi-auto `extensions/pi-auto.ts:121-137`、pi-mailbox `index.ts:209` | `timer.dispose(reason)`：**只有 reason==="quit" 才清盘**（`timer/index.ts:125-130`）；`keepAlive===false` 才 `removeState`（`pi-auto.ts:133`） | 旧实例 `waker.dispose()`（`wake.ts:160`）把队列丢光；pi-mailbox `teardown()` 删 `presence/<pid>.json` |
| 13 | 新会话 `session_start(reason="new")` | `createRuntime({sessionStartEvent:{reason:"new"}})`（runtime.js:165-171） | pi-auto `pi-auto.ts:93-119`：`rehydrate` → `touch`（写新 `sessionId`）→ `timer.prune/reconcile` → `bg.prune/refresh` → `rearmAfterStart`（reason "new" ∈ `REARM_REASONS`，`start.ts:28`） | `<pid>.json` 的 `sessionId` 换成新的（**这就是第 6 跳的现场证据**）、`rehydrateState` 保留 keepAlive/idleNudges/lastHandoffAt、清 rounds/idleDueAt（`kit/state.ts:80-105`） | — |
| 14 | 交接 kickoff | `finishSessionReplacement(withSession)`（runtime.js:121-129）→ `replacementCtx.sendUserMessage(kickoff,{deliverAs:"steer"})` `pi-agent-handoff.ts:354` | 审计 `swapped` + `replacementSessionId`（`:367`） | 新会话历史 | `replacementCtx.sessionManager?` 缺失 → 审计里 `null`，不挡换手（`:353`） |
| 15 | 旧会话残留处置 | — | 计时器：`auto_switch handoff` 已在第 2 跳撤掉本 cwd 的；后台命令：`bg` 随进程活；**前台命令与子代理绑定随旧会话结束**（`src/brief.ts:20-26` LOOP_HINT 文案） | — | pi-mailbox：`session_start` 里 `dropStaleHandoffs(inboxDir, "new")`（`index.ts:196`）在 `drain()` 之前 —— 但**pi-auto 2.0 已不是信箱写方**（见 F-10） |

### 1B. `PI_AUTO_HANDOFF=auto`（到线自动交接）
`beforeSettle` 命中交接线（`settle.ts:203-213`）→ `rt.pendingHandoff={kind:"auto", text: mechanicalBrief(...)}` + 审计 `handoff-auto-pending` → 之后与 1A 的第 4–15 跳完全相同（`afterSettled` 用 `kind:"auto"` 分支选审计名 `handoff-auto`）。

### 1C. `/handoff-new` 的七条出口（`pi-agent-handoff.ts`）

| 出口 | 行 | 无人值守时可见性 |
|---|---|---|
| `no-brief` | 295 | 只 `ui.notify` + `audit.log`，**无返回值给调用者** |
| `brief-too-large` | 303-310 | 同上（注意 `dispatch` 已先写，见 F-13） |
| `debounce` | 311-314 | 同上 |
| `same-session` | 317-320 | 同上 |
| `not-tui` | 322-325 | 同上（rpc/pi-web 也会落这里） |
| `switch-cancelled` | 357-365 | 同上；`rollback()` 恢复 brief/预算/去抖 |
| `error` | 369-377 | `log` + `notify` + **`throw`** → 被宿主 `_tryExecuteExtensionCommand` 吞成 `emitError`（`agent-session.js` `_tryExecuteExtensionCommand`：`catch(err){…emitError…}; return true`）⇒ pi-auto 的 `try/catch` 永远看不到 |

---

## 2. 卡住点枚举（每处：有无超时 / 超时走哪支 / 可达性 / 死窗）

| 卡点 | 有无超时 | 超时后 | 可达条件 | 留死窗？ |
|---|---|---|---|---|
| `ui.select`（pi-subagents 换会话选择） | **有**（仅当 pi-subagents 支持且配了 `promptTimeoutMs>0`）`session-switch.ts:102-113` | `deadline.abort()` → `timeoutAnswer`（本机=`take`） | 仅当有 outstanding 后台子代理/未投结果/待答问题 `session-switch.ts:96-99` | 否 —— 但**窗口 5s > pi-auto 的 3s 确认窗**（F-01） |
| `ctx.waitForIdle()` `:325` | **无** | — | 会话不 idle（有队列/另一轮） | 是（F-04）：整条 deferred 链 await，`_resolveIdleWaitIfIdle()` 不被调用 |
| `await ctx.newSession()` `:348` | **无** | — | 同上的 select 挂起 | 是（F-04） |
| `awaiting async subagents`（pi-auto 侧） | 无此等待 —— pi-auto 2.0 **不等**子代理（`REPORT` 的 P1-3 时代语义已变） | — | — | — |
| `flock` / 文件锁 | **不存在**（`grep -rn "flock\|lockfile\|acquireLock" pi-auto/src pi-agent-handoff pi-mailbox/src` → 0 命中） | — | 互斥只有「15s 时间戳 + 模块内 `usedThisRun`」 | 见 F-17 |
| 15s 去抖（`debounce`） | 有时间但**在 pi-auto 支上盖得太晚**（`:336` 在 `:325` 之后） | — | — | 见 F-09 |
| 30min 同会话窗（`last-handoff.ts:32`） | 时间判据 | 过期即放行 | 同一 sessionId + 同 cwd | `replay` 豁免无时间上界（F-08） |
| 3s read-back 确认（`settle.ts:31`） | 有 | 重试 1 次 → `armIdle` | 见 §5 的 4 条真实样本 | 是：**3s 太短**（F-01）；另有「状态已改但换手没发生」的 aborted 支（F-02） |
| `maxSubagentDepth`/子代理绑定 | 本机 `maxSubagentDepth:3`；与交接无关 | — | — | — |

---

## 3. Findings

| id | 严重度 | 主张 | 证据（file:line + 命令/输出） | 置信度 | 建议动作 |
|---|---|---|---|---|---|
| **F-01** | **P1** | pi-auto 的换手确认窗（3 s）短于本机 pi-subagents 的 `sessionSwitch.promptTimeoutMs`（5 s）。有后台子代理时合法交接会在 3 s 被判「没换手」，写一条**假的** `renew-handoff-unconfirmed`，并向正在被 teardown 的旧实例投一条必然丢失的重试唤醒 —— e925021 新加的审计反而会误导归因 | `pi-auto/src/units/session/settle.ts:31` `DEFAULT_SWAP_CONFIRM_MS = 3_000`；`cat ~/.pi/agent/extensions/subagent/config.json` → `"sessionSwitch": {"promptTimeoutMs": 5000, "timeoutAnswer": "take"}`；`~/work/pi-subagents-7db673d4/src/extension/session-switch.ts:102-113`（真实 `setTimeout(deadline.abort, promptTimeoutMs)`，超时才回答 `take`）；`src/extension/index.ts:505` 挂 `session_before_switch`；宿主在 `newSession` 里**先** `emitBeforeSwitch` 再 teardown（`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session-runtime.js:159-171`）⇒ `sessionId` 落盘时刻 ≥ 5 s | 高（阈值/时序均可指回源码；未跑实机 `promptTimeoutMs` 场景，见未验证 V-1） | 别用墙钟：改成事件驱动 —— 在 pi-auto 的 `session_start` 里给 `watchHandoff` 记的 `before` 做一次比对（同一份 `runtime` 闭包内一个 `pendingSwapConfirm` 字段），或者窗口取 `max(3000, promptTimeoutMs + 2000)`；最小改动是把 `DEFAULT_SWAP_CONFIRM_MS` 提到 8000 并在注释里写清为什么必须 > 第三方 select 超时 |
| **F-02** | **P1** | 「派发≠换手」只修了「派发了」那一半。`auto_switch handoff` 挂上 `pendingHandoff` 后若本轮 **aborted**（Esc / 宿主 abort），`renew-cancelled` 支清除 pending 后**直接 return**：既不 armIdle 也不 wake，而 `clearPendingForOff` 已经撤掉了计时器、`beforeSettle:166` 已 `clearIdle()`。会话留在 `keepAlive=true / phase=renew / 无任何排程` 的死状态 —— 与 e925021 要修的事故形态完全一致。pi-auto 2.0 也已删掉 2026-12-06 那套 daemon 侧 stall 兜底 | `settle.ts:230-234`（`if (rt.pendingHandoff && event.aborted) { audit(renew-cancelled); pendingHandoff=undefined; return; }`）；`settle.ts:164-168`；`switch.ts:109`；`timeout -k 60 300 grep -rn "renew_stall\|STALL_MIN\|stall" pi-auto/` → **0 命中**（`lib.sh` 已随 `5548dd7` 删除，`REPORT.md` 的 P1-2 无实现对） | 高（代码路径确定；无真实 Esc 样本） | 在 `renew-cancelled` 支里补一条与 unconfirmed 支相同的兜底：`rt.armIdle(rt.touch(ctx,{phase:"idle-wait"}))`（幂等、当天有界），并审计 `renew-cancelled-rearmed` |
| **F-03** | **P1** | pi-agent-handoff 的「无人值守前置门」`unattended()` 有一半（boot 分支）挂在**已无生产者的 env 变量**上，并在注释/CHANGELOG 里引用一个**已被删除的跨包符号** `pi-auto/src/contract/paths.ts:isBootSession`。`auto_switch handoff`（最典型的无人值守入口）既不设 `PI_AUTO_HANDOFF` 也不设 boot 标记 ⇒ `unattended()===false`，2026-12-06 的 P1-3 在这条路径上等于没生效 | `pi-agent-handoff/src/config.ts:76-89`（注释与 `BOOT_ENV`）；`pi-auto/CHANGELOG.md:105-109`「删掉 `boot` 会话标记（`PI_AUTO_SESSION_ID` 等自 1.0 起没有设置者）…死码清理…`isBootSession`」；`pi-auto/README.md:155`「`PI_AUTO_SESSION_ID` 等已无意义」；`grep -rn isBootSession --include=*.ts --include=*.mjs .` → 只有 `pi-agent-handoff/{src/config.ts,extensions/pi-agent-handoff.ts,test/handoff.test.mjs}`；`ls pi-auto/src/contract*` → 只有 `contract.ts`（无 `paths.ts`），`contract.ts:6` 转出的是 `./kit/paths.ts`，其中无 `isBootSession` | 高 | 二选一：(a) 删掉 boot 分支，把门收敛成 `inAutoMode() \|\| <pi-auto 真的会写的标记>`；(b) 让 pi-auto 在 `switch.ts` 的 handoff 支里写一个真标记（例如 `phase:"renew"` 也是信号），并在 `contract-check` 加一条 C20「pi-agent-handoff 引用的 pi-auto 符号必须存在」。**注释里的路径必须改成 `pi-auto/src/kit/paths.ts` 且该符号已不存在，别继续引用** |
| **F-04** | **P1** | `/handoff-new` 对 `waitForIdle()` 与 `newSession()` 都**没有超时**。唯一的上界是第三方配置：npm 的 `pi-subagents@0.90.0` release 根本不认 `sessionSwitch`（`pi-subagents-support.ts:1-20` 自己写的），那种机器上 select 永不超时 ⇒ `emitBeforeSwitch` 永不返回 ⇒ 宿主在 `_deferredSettledActions` 里 `await` 卡死，`_resolveIdleWaitIfIdle()` 不被调用 | `pi-agent-handoff/extensions/pi-agent-handoff.ts:325,348`（无 `Promise.race`）；`grep -n "setTimeout\|Promise.race\|timeout" pi-agent-handoff/extensions/pi-agent-handoff.ts` → 仅注释/文案命中（35-36,132,139,152,162），**无一行代码**；`pi-agent-handoff.ts:33-40` 文件头自认「no timeout … would block forever」，而 `REPORT.md` 的 P1-3 明确改成「只打印建议、不再打补丁」 | 高（代码事实）；中（实机影响需 V-2） | 给 `waitForIdle` 与 `newSession` 各加一个有界 race（例如 90 s），超时走 `refuse("timeout")` + `rollback()`，让 pi-auto 的 unconfirmed 支能拿到确定结论而不是「永远等」 |
| **F-05** | **P2** | 「派发≠换手」是**25% 的真实失败率**（16 次 `renew-handoff` 里 4 次没有任何同 cwd 的 `session-end`）。L0 只找到 2 条，我另找到 2 条（都在 `/home/xuqianhui/Median`）。e925021 之后这 4 条都会在 +3 s 被接管（`renew-handoff-unconfirmed` → 重试 1 次 → `armIdle`），但**根因仍未归因**（`state/agent-handoff/audit.log` 当时不存在，现存只有 2 行 `/tmp/hdtest3` 的 dispatch+refuse(debounce)） | `cd ~/.pi/agent/state/auto && python3 …`（脚本见未验证 V-3）→ `renew-handoff total=16  no_same_cwd_session-end_within_10s=4`，四行：`2026-12-08T14:47:26.286Z /lobcorp-remake-rs`、`2026-12-08T23:53:53.478Z /Median`、`2026-12-09T00:42:14.835Z /Median`、`2026-12-09T01:22:42.838Z /lobcorp-remake-rs`；`grep -E '2026-12-08T23:5[0-9]' audit.log` → `23:53:53 renew-handoff` 之后只有 `2026-12-09T00:04:12 session-end reason=quit`（零事件，与 L0 两例同形）；`cat ~/.pi/agent/state/agent-handoff/audit.log` → 仅 `dispatch/refuse(debounce)` @`2026-12-09T02:11:42 /tmp/hdtest3` | 高 | 把这 4 条写进 `L0-baseline/incidents.md`（2→4）；另外：既然 4/16 失败，`watchHandoff` 的重试**必须在审计里带上 agent-handoff 的 refuse reason**，否则下一批还是只能猜 |
| **F-06** | **P2** | 「两个包各有一套真相」：pi-agent-handoff 知道**为什么**（`audit.log` 的 `reason`），pi-auto 只知道**有没有**（`sessionId` 比一比），两者没有共享键也没有契约门。pi-auto 甚至把对方的路径**硬编码**在文案里，绕过了双方各自的 env 解析（`PI_CODING_AGENT_DIR`） | `pi-auto/src/units/session/settle.ts:66-92`（只用 `readState(pid).sessionId`）；`grep -rn "agent-handoff" pi-auto/src` → 只有 `settle.ts:70,81` 两处**字符串**（`~/.pi/agent/state/agent-handoff/audit.log`）与注释；相对地 `pi-agent-handoff/extensions/pi-agent-handoff.ts:67-71` 的 `STATE_DIR = path.join(PI_CODING_AGENT_DIR \|\| agentDirFromEnv(), "state","agent-handoff")` 尊重 env；`node pi-mailbox/bin/contract-check.mjs` 的 C1–C19 里**没有任何一条**读这两个 audit 文件的字段 | 高 | 最小动作：`HandoffAuditEvent` 加 `pid`；pi-auto 的 unconfirmed 文案改成经一处 `handoffAuditPath()`（也读 `PI_CODING_AGENT_DIR`）；`contract-check` 加一条「两包审计的公共键（`ts`,`pid`,`cwd`,`sessionId`）存在」 |
| **F-07** | **P2** | 两个派发者可以在**同一轮**同时武装，必然产生一次「no-brief / debounce」拒收（**不会**双换手：去抖与 `pending` 清空把它挡住了，但审计里会有一条令人费解的 refuse，且最终用谁家的 brief 不确定） | `pi-agent-handoff.ts:383-387`（`pending` 存在时自己派裸 `/handoff-new`）；`pi-auto/src/units/session/settle.ts:235-251`（派 `/handoff-new <mechanicalBrief>`）。宿主按注册顺序把两者都推进 `_deferredSettledActions`（`dist/core/agent-session.js:1719-1720` + `:767-776`）；`settings.json` 的 `packages` 里 pi-agent-handoff 在 pi-auto 之前 ⇒ 先跑裸派发。可达条件：同一轮里 agent 调了 `session_handoff` 工具**且** `PI_AUTO_HANDOFF=auto` 且上下文 ≥ 阈值（`settle.ts:203-213`） | 中（顺序推断自 packages 数组；无样本） | 在 pi-auto 的 `afterSettled` 派发前加一道「对方已经挂 pending」的判据不可行（跨包），改为：`/handoff-new` 的 `replay` 判定加上 `attempt.from === <本次 brief 的来源>`，或在 `refuse` 里把 `replay` 一起落到 reason（现在已有 `replay` 字段，读它即可归因） |
| **F-08** | **P2** | `replay` 豁免**没有时间上界**：`pending` 无 TTL，切换被取消时 `rollback()` 会把它恢复（`:339-343`），此后再有人敲**无参数**的 `/handoff-new` 都被当 replay，同时豁免 15 s 去抖与 30 min 同会话窗 —— 可以用一份任意老的 brief 再换一次会话 | `pi-agent-handoff.ts:284`（`replay = Boolean(attempt) && !typed`）、`:338-344`（rollback 恢复 `pending = attempt`）、`:311,317`（两处 `!replay` 判断）；测试只覆盖「tool 刚记下 brief」这一种（`test/handoff.test.mjs:898`） | 高（代码确定）；可达性中（需要人敲裸命令） | 给 `Pending` 加 `at`，`replay` 再加一个 `Date.now()-attempt.at < 60_000` 的上界；顺带把这条写成一个用例 |
| **F-09** | **P3** | pi-auto 支把去抖章盖在 `waitForIdle()` **之后**（`:336` vs `:325`），tool 支盖在之前（`:254`）。pi-auto 支在「等闲」期间没有任何去抖保护，第二个派发者若能挤进这段就能再换一次。同时这也是「唯一的锁是一枚 15 s 时间戳」的证据 | `pi-agent-handoff.ts:325` / `:336` / `:254`；`grep -rn "flock\|lockfile\|acquireLock" pi-auto/src pi-agent-handoff pi-mailbox/src` → 0 命中 | 中 | 把 `lastHandoff.stamp(Date.now(), …)` 提到 `waitForIdle()` **之前**（与 tool 支对齐），取消时由 `rollback()` 还原（已有机制） |
| **F-10** | **P2** | pi-mailbox 的「换会话扣旧交接件」（`dropStaleHandoffs` + `isHandoffFromBeforeReplacement`）**只对 pi-auto 1.x 生效**：`from:"pi-auto"` 的信箱件在 2.0 已不存在（C7 机检就是这么断言的）。而 2.0 交接链真正需要防的「上一会话的 handoff 唤醒漏进新会话」走的是**进程内 waker**，它靠 `session_shutdown` 里的 `waker.dispose()` 兜住 —— 这条**没有任何门覆盖**，且与 F-01 叠加时会**丢消息**（旧实例 unref 的 interval 在 waker 被 dispose 之后才 `wake()`，`send` 抛 stale → `audit wake-failed`） | `node pi-mailbox/bin/contract-check.mjs` → `PASS C7 pi-auto 不再是信箱写方 23 个源码文件无信箱写方`；`pi-auto/README.md:150-153`「`from:"pi-auto"` 的 inbox 文件不会再出现…读侧代码保留兼容」；`pi-mailbox/index.ts:196` `dropStaleHandoffs(...)`；`pi-mailbox/src/gc.ts:216-219`（只认 `from==="pi-auto" && kind==="handoff"`）；`pi-auto/extensions/pi-auto.ts:121-125`（`waker.dispose()`）；`pi-auto/src/kit/wake.ts:145-158`（`send` 抛错 → `wake-failed` 审计） | 高（代码）；中（时序后果） | 不要删（1.x 会话可能共存），但要**在文档/契约里标注「legacy-only」**，并给 2.0 一侧加一条真门：一条 `session_start(reason=new)` 后 `waker.pending()` 必须为空的用例（现在没有） |
| **F-11** | **P3** | 审计字段 `via:"tool"` 是**死值**：类型与文档都说能区分「tool 自己派发的那次」，生产代码只写 `"command"`，tool 路径靠 `replay:true` 才能认出 | `pi-agent-handoff/src/audit-log.ts:12-13`（文档）、`extensions/pi-agent-handoff.ts:289`（唯一生产调用点，硬编码 `via:"command"`）；`grep -rn 'via: "tool"' pi-agent-handoff/` → 只命中 `test/audit-log.test.mjs:108,114` | 高 | 删掉 `"tool"` 这个枚举值，或让 `:289` 写 `via: replay ? "tool" : "command"` |
| **F-12** | **P3** | `dispatch` 审计事件写在尺寸/模式闸**之前**（`:302` vs `:303,:322`），所以「有 dispatch 行」**不能**当作「我们试过换手」的证据：一份超限/非 TUI 的 brief 也会留下 dispatch。事后按 `grep dispatch` 统计派发次数会偏高 | `pi-agent-handoff.ts:301-303`（`log({event:"dispatch"})` 之后才是 `if (briefBytes > MAX_BRIEF_BYTES)`） | 高 | 把 `dispatch` 移到 `waitForIdle()` 之后、`newSession` 之前（那才叫「派发」）；现在的事件其实是「收到 brief」 |
| **F-13** | **P3** | 代码注释把 `switch-cancelled` 的肇事者写成「pi-subagents 的守卫、pi-session-integrity 的冲突闸都能挡」。后者在 `newSession` 路径上**永远挡不了**：它的 handler 在 `event.targetSessionFile` 为空时直接 return，而宿主调 `emitBeforeSwitch("new")` **不传** target | `pi-agent-handoff.ts:359`；`pi-session-integrity/src/guard.mjs:386`（`if (!core.enabled() \|\| !event.targetSessionFile \|\| …) return;`）；`dist/core/agent-session-runtime.js:159`（`emitBeforeSwitch("new")` 无第二参） | 高 | 改注释；顺带把 `refuse("switch-cancelled")` 的文案指到 pi-subagents 的 `promptTimeoutMs`（真正的唯一变量） |
| **F-14** | **P3** | 旧实例的 `watchHandoff` interval **没有在 `session_shutdown` 里撤**（它是 `settle.ts` 的局部变量，不在 `SessionRuntime` 上）。换手成功但确认窗误判（F-01）时，它会 `rt.touch(...)` → `saveState()` 把**旧** `sessionId` 写回共享的 `<pid>.json`，并在已 dispose 的实例上 `armIdle` 一次 ⇒ 状态文件被回退 + 可能的重复 idle | `settle.ts:52-91`（`const timer = setInterval(...)`，`unref()` 但不登记）；`pi-auto/extensions/pi-auto.ts:121-125`（shutdown 只清 idle/nudge）；`runtime.ts:139-155`（`touch` 无条件 `sessionId = ctx.sessionManager.getSessionId()` 并 `saveState()`） | 中（纯代码路径推演，无夹具；见 V-1/V-4） | 把 interval 句柄挂到 `SessionRuntime`（例如 `swapWatch: timer`），`session_shutdown` 里 `clearInterval` |
| **F-15** | **P3** | 只读探测的「旧版」判据不可判定：npm release 与钉住的源码 worktree **都是 `0.90.0`**，所以 `switchBridgeHint()` 里「predates #3383 … pin 7db673d4」的文案无法靠版本号区分，只能靠扫描源码文件。在本机三个建议分支全部不可达（`configuredPolicy==="take"` ⇒ 返回 `undefined`），这是**设计正确**（健康时闭嘴），但那条文案在真需要时是误导 | `node --input-type=module -e "…detectSubagentsSupport()…"` → `{found:true, version:"0.90.0", supportsSessionSwitch:true, configuredPolicy:"take"}`；`switchBridgeHint(support)` → `undefined`；`grep -m1 '"version"' ~/work/pi-subagents-7db673d4/package.json` → `0.90.0`；`pi-agent-handoff.ts:136-146` | 高 | 文案改成「按源码里有没有 `sessionSwitch` 键判断（`supportsSessionSwitch`），版本号不可区分」 |
| **F-16** | **P3** | 「`patch --check` 分支」在现树**不存在**（无从判定可达性）：`bin/` 已删，`--check` 只剩 CHANGELOG 历史行。同理 `dropStaleHandoffs` 的 `reason` 提前返回**不是**死分支 —— 每次 `session_start` 都会进（`startup/reload/resume` 走 `return 0`，`new/fork` 走扣件），两条都可达 | `ls pi-agent-handoff/bin` → 空；`grep -rn -- "--check" pi-agent-handoff/` → 只有 `CHANGELOG.md:148,160,172`；`pi-mailbox/src/gc.ts:196-197`（reason 闸）+ `pi-mailbox/index.ts:196`（每次 session_start 调用）；`pi-mailbox/test/handoff-seam.test.mjs` 的 `reason=resume` 反例与 `reason=new` 正例各自绿 | 高 | 无需动作（记录性质） |

计数：**P0 = 0 · P1 = 4（F-01..F-04）· P2 = 5（F-05,F-06,F-07,F-08,F-10）· P3 = 7（F-09,F-11,F-12,F-13,F-14,F-15,F-16）· 合计 16 条**

---

## 4. `e925021` 到底修好了什么（问题 3 的结论）

**结论：部分修好 —— 「可查」真修了，「换手没发生」只被兜住了 1/3 的路径。**

| 面 | 判定 | 证据 |
|---|---|---|
| 事后可归因（agent-handoff 侧） | **真修** | `src/audit-log.ts`（新文件）+ `extensions/pi-agent-handoff.ts:287-293` 的 `refuse()` 覆盖 7 条出口；`test/audit-log.test.mjs` 4 例；`node --test` 76/76 |
| 事后可归因（pi-auto 侧） | **真修** | `settle.ts:61,66` 两新审计；`pi-auto` 81/81，新增 2 例（`test/pi-auto.test.mjs:1033,1051`） |
| 「派发≠换手」被自动接管 | **部分**：只覆盖「派发成功但没换来会话」；`aborted` 支仍是死状态（F-02）；换手成功但 >3 s 会被误判（F-01）；`waitForIdle/newSession` 无超时则整条链挂住（F-04） | 见 F-01/F-02/F-04 |
| 是否只是文案 | 不是文案，但**确认机制是时间轮询而非事件**，且窗口值与唯一的真实延迟源（第三方 select 超时 5 s）不匹配 | `settle.ts:31,52-91` vs `session-switch.ts:102-113` |
| 两次事故路径分别落到哪一支（L0 问） | 两条都会在 **+3 s** 走 `renew-handoff-unconfirmed` → `rt.wake`（重试文案）→ 若再失败 `armIdle`（5 min 后轻推）。但**根因仍不可归因**（当时无 agent-handoff audit），且 F-01 说明「重试唤醒」在换手其实成功（只是慢）时会**丢**在已 dispose 的 waker 里 | `settle.ts:66-90`；`wake.ts:145-158`；`pi-auto.ts:121-125` |

---

## 5. 隐式耦合（问题 5）：跨包共享面，以及有没有契约门

| 耦合 | 两侧位置 | 有门吗 |
|---|---|---|
| 命令名 `/handoff-new` | `pi-agent-handoff.ts:275` / `pi-auto/src/units/session/settle.ts:240` | **有**：contract-check `C14`（`PASS … pi-auto 派发=handoff-new == handoff 注册=handoff-new`） |
| brief 32 KiB 上限 | `src/brief.ts:18` / pi-auto 无副本（只写不查） | **有**：`C15` |
| 「有没有 `/handoff-new`」 | pi-auto `pi-auto.ts:59-63` 走 `pi.getCommands()`（好，不扫文本） | 间接（C14 保证名字存在） |
| 会话状态文件 `<autoRoot>/session-<pid>.json` 的 `sessionId` | 写方 pi-auto；**读方是 pi-auto 自己**（`settle.ts:59`）—— 但语义上它是「pi 宿主的 session 身份」的代理 | **无门**（F-06） |
| agent-handoff 的 `audit.log` 路径与字段 | 写方 pi-agent-handoff `:68`；读方：**没有人**（只有 pi-auto 文案里的硬编码字符串 `settle.ts:70,81`） | **无门**（F-06） |
| `unattended()` 的 boot 标记 | pi-agent-handoff `src/config.ts:81` ← 生产者：**不存在**（pi-auto 已删 `isBootSession` 与标记） | **无门，且已断**（F-03） |
| `PI_CODING_AGENT_DIR` | pi-agent-handoff `:67` 认；pi-auto 经 `pi-plugin-kit/index.mjs:21-26` 认；**pi-mailbox 故意不认**（`src/paths.mjs:31`） | 无（三套根：`state/agent-handoff` · `state/auto` · `mailbox/`） |
| 时间口径 | 全部 ISO-8601 + `Date.parse`；`gc.ts:230` 用 `ts < replacedAt` 比较字符串解析值；`localDate` 走本地日 | 无（跨包无时区断言） |
| pid 口径 | pi-mailbox `presence/<pid>.json`、pi-auto `session-<pid>.json`、`procStart` 身份闸（`kit/state.ts:88-96`） | 无（各自实现，mailbox 用 `pidAlive`，pi-auto 用 `procStart`） |
| `sessionSwitch.promptTimeoutMs` 与 3 s 确认窗 | 第三方 + pi-auto | **无门，且数值不匹配**（F-01） |

---

## 6. 可化简点（问题 6）

| # | 重复实现 | 位置 | 建议 |
|---|---|---|---|
| S-1 | 同一个「发起一次交接」有两条装配路径、两个盖去抖章的点、两套回滚语义 | tool `:253-254` + command `:335-344`；pi-auto `settle.ts:235-251` | 抽 `beginHandoff()` / `rollbackHandoff()` 一对，两处共用；顺带消掉 F-09 |
| S-2 | 两份审计、两套 schema、没有公共键 | `state/auto/audit.log` vs `state/agent-handoff/audit.log` | 加 `pid`（两侧）+ `sessionId`（pi-auto 侧写 replacement id），至少让 F-06 的「两个真相」能 join |
| S-3 | 换会话扣旧件有两道守卫（文件名级 + 内容级），内容级严格覆盖文件名级的 `*.json` 情形 | `pi-mailbox/src/gc.ts:196-250`（`dropStaleHandoffs`）vs `:255-268`（`isHandoffFromBeforeReplacement`） | `dropStaleHandoffs` 只保留「扫 `.json.delivering`」这一段，`.json` 交给内容级守卫，删掉重复的 parse/log 分支 |
| S-4 | `watchHandoff` 的 3 秒轮询 + 一次性重试文案，本质是在模拟一个事件 | `settle.ts:43-92` | 换成「在 pi-auto 的 `session_start` 里比对 `before`」：删掉 `setInterval`、`SWAP_POLL_MS`、`PI_AUTO_HANDOFF_CONFIRM_MS` 三个概念，且天然不受 F-01 影响 |
| S-5 | `agent-handoff.json` 的三个 `switch*` 字段解析了但什么都不驱动（只用来回显建议） | `pi-agent-handoff/src/config.ts:22-45` | 要么删（`switchBridgeHint` 改成读 pi-subagents 的真实配置值回显），要么标 `@deprecated` 并在 README 写「不改任何行为」—— 现在只有 `@deprecated` 注释 |
| S-6 | `handoffRetries` + `armIdle` 兜底与 `rearmAfterStart` 的 `armIdle` 是同一条「重新排程」语义 | `settle.ts:88-90` vs `start.ts:52-57` | 兜底那支直接调 `rearmAfterStart(rt, {reason:"new"}, live)`（同一口径、同一审计），删掉重复的 `touch+armIdle` |

---

## 未验证清单（每条写清阻塞原因）

- **V-1** F-01 的实机复现（有后台子代理时 `promptTimeoutMs=5000` 是否真的把 sessionId 落盘推迟到 3 s 之后）：需要一条真实 TUI 会话 + 一个 running 的 async 子代理，本 lane 只读、不起会话。目前已验证到的只是「3 s 常量 < 5 s 配置」+「宿主先 `emitBeforeSwitch` 再 teardown」两段源码事实。
- **V-2** F-04 的实机卡死（`waitForIdle`/`newSession` 不返回时宿主是否会永久卡在 `_deferredSettledActions`）：需要一个 `session_before_switch` handler 主动挂起的夹具；本机没有这种扩展，也不想临时装一个（禁改环境）。
- **V-3** 4/16 事故的**根因**：`~/.pi/agent/state/agent-handoff/audit.log` 在被测时间点（2026-12-08T14:47Z / 23:53Z / 2026-12-09T00:42Z / 01:22Z）**不存在**（现存只有 2 行 `2026-12-09T02:11:42 /tmp/hdtest3`），故无论断。可用于复跑的分类脚本（已跑，输出见 F-05）：
  ```bash
  cd ~/.pi/agent/state/auto && timeout -k 60 300 python3 - <<'EOF'
  import json,datetime
  rows=[]
  for l in open('audit.log'):
      l=l.strip()
      if not l: continue
      try: d=json.loads(l)
      except: continue
      try: t=datetime.datetime.fromisoformat(d['ts'].replace('Z','+00:00'))
      except: continue
      rows.append((t,d))
  rows.sort(key=lambda x:x[0])
  renew=[(t,d) for t,d in rows if d.get('kind')=='renew-handoff']
  bad=[]
  for t,d in renew:
      cwd=d.get('cwd')
      end=[tt for tt,dd in rows if tt>t and dd.get('kind')=='session-end' and dd.get('cwd')==cwd and (tt-t).total_seconds()<=10]
      if not end: bad.append((t,d))
  print("total=%d no_swap=%d"%(len(renew),len(bad)))
  for t,d in bad: print("  FAIL",d['ts'],d.get('cwd'))
  EOF
  ```
- **V-4** F-14（旧实例 `touch` 把旧 `sessionId` 写回状态文件、并在 disposed 实例上重复 `armIdle`）：纯代码路径推演，未做夹具。可接受的判定方式：给 `pi-auto/test/pi-auto.test.mjs` 加一条「派发后**手工不更新**状态文件、窗口过去之后状态文件里的 `sessionId` 必须仍是原值」的用例 —— 现在的两条新用例（`:1033,:1051`）都**手工 `writeFileSync`** 去模拟换手，正好绕过了这条。
- **V-5** F-07 的派发顺序：`_deferredSettledActions` 的顺序 = 宿主 `agent_settled` 的 handler 顺序；我依据 `~/.pi/agent/settings.json` 的 `packages` 数组（pi-agent-handoff 在 pi-auto 之前）推断，未在真实宿主里打点确认。
- **V-6** 本批未跑：根 `npm test`、`tsc --noEmit`（两个包的 typecheck 会写 `tsconfig.tsbuildinfo` 之类产物，按纪律不做）。已跑的是各包 `node --test` 与 `node pi-mailbox/bin/contract-check.mjs`。
- **V-7** `pi-mailbox` 的 `dropStaleHandoffs` 在 **2.0 生产链**上是否真的永不命中：只能由 C7（「无信箱写方」）间接证明；`grep` 到 0 个写方，但没有运行时「session_start(new) 后 `inbox/<pid>/` 里没有 handoff 件」的样本。
