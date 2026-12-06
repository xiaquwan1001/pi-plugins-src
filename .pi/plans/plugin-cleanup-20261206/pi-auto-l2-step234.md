# pi-auto L2 step 2-4：createRuntime + src/session/* 外移

日期 2026-12-06 · 仓库 `~/pi-plugins/pi-auto` · 基线 `bd576ba` · 零契约变更（纯移动 + `rt.` 前缀）

## step 2 — `907bf66` 引入 createRuntime(pi)（工具体原地不移动）
- 新 `src/session/runtime.ts` 698 行：会话进程一份的闭包（`state`/`timerHandles`/`idleTimer`/`nudgeTimer`/`pendingHandoff`/`bgPoller`/`timerPoller`/`ctxRef`/`firstRun`/`lastCleared` + 动作 `touch`/`paintStatus`/`setKeepAlive`/`clearPendingForOff`/`reconcileTimers`/`drainTimerRequests`/`fireTimer`/…）。可变标量用 getter/setter，两个 Map 直接给引用。
- `extensions/pi-auto.ts` 1601 → 1090；工具体/命令/钩子改为 `rt.*`，**位置不动**。
- `npm run validate` **rc=0**（66 tests / 66 pass；lib.sh gate OK；schedule gate OK；import ok；pack 34 files）

## step 3 — `1eda6fc` 工具体外移 5 个文件（877 行，其中搬运逻辑 ≈690）
- `src/session/{switch 206, schedule 173, today 158, timer 191, bg 149}.ts`，各导出 `registerX(rt)`；`/auto`、`/timer` 处理体随 switch/timer 走（命令名与注册顺序不变），`TODAY_CONFIRM_TTL_MS` 落 today.ts，二次确认表留在 `rt.pendingToday`。
- `extensions/pi-auto.ts` 1090 → 299（createRuntime + 5 个 register + 5 个钩子）。validate **rc=0**（66/66）

## step 4 — `843cce3` idle/handoff/nudge 外移 2 个文件（345 行）
- `src/session/idle.ts` 141：`clearIdle`/`resetIdleBudget`/`fireIdle`/`armIdle`/`scheduleNudge`，以 `rt` 为唯一状态宿主。
- `src/session/handoff.ts` 204：`beforeSettle`/`afterSettled` 两个钩子身体（交接线/自动交接/批次交棒判据与文案逐字不变）。
- `runtime.ts` 582（-156，改成 `() => idleClear(rt)` 委托）；`extensions/pi-auto.ts` 299 → **123**，钩子只剩 `pi.on(..., beforeSettle(rt, …))` 装配。validate **rc=0**（66/66）；`node --test test/parity.test.mjs` 9/9

## 注册名集合断言（新增，锁在 `test/parity.test.mjs`）
`tools [auto_switch, auto_schedule, auto_today, auto_timer, auto_bg]` · `commands [auto, timer]` · `events [agent_before_settle, agent_settled, turn_end, session_start, session_shutdown]`，逐字且按注册顺序 `deepEqual`。反向验过：把 `auto_today` 改名即红。同文件既有门继续保证 `state.ts` barrel 与扩展入口 `export *` 同面。

## 零行为变化的核对方式
- 三处搬运都做过「旧代码块 vs 新文件」逐行比对：去掉 `rt.`（及 `rt.pi.`）前缀、缩进、`const f = () =>` ↔ `export function` 后**逐字相同**，仅两处手改为显式缓存（`const cached = rt.state`、`const state = rt.state`）与 `setTimeout(() => fireIdle(rt))`。
- `git diff bd576ba..HEAD` 只动 10 个文件：`extensions/pi-auto.ts` + `src/session/*`(7 新) + `test/parity.test.mjs`；`lib.sh` / `pi-auto` / `pi-auto-daemon` / `systemd/` / `package.json` / plan schema **零改动**。

## 遗留
- step 5-6 未做：宿主 L3 拆包（`packages/host/` + parity 的 `REPO/lib.sh` 定位）、删 6 个 shim、归档 reports。
- `runtime.ts` 仍是「all-in-one 闭包」：`touch`/`paintStatus`/计时器请求通道可以再按域切薄，但当前没有第二个调用方，先不动。
- 未 push / 未 publish / 未动 registry；回滚按 commit 倒序 `git revert 843cce3 1eda6fc 907bf66`（纯移动，无迁移）。
