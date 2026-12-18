# LANE autowake — reload 后自唤醒（y700 的「on + reload 之后不动」）

## ① 边界
只改 `pi-auto/**`（含 `test/`）、`pi-reload-queue/**`。未碰 `registry.tsv`/根 `README.md`/`sessions.md`/`gate.sh`；
未 `git add/commit/stash`（`git diff --cached` 为空）；未 bump version；未跑仓级全量测试。

## ② 改动
- 新增 `pi-auto/src/units/session/start.ts:25` `rearmAfterStart(rt,event,ctx)`：先 `clearIdle()`（防重复排）→ `!keepAlive` 只审计
  `skip reason=off-after-start` → 有 timers/jobs 只审计 `timer-wait`（带 timers/jobs/next，口径同 settle）→ 否则
  `armIdle(rt.touch(ctx,{phase:"idle-wait"}))` + 审计 `idle-rearm-after-start`（reason=event.reason、attempt=0）。
- `pi-auto/extensions/pi-auto.ts:26,99-100`：`session_start` 在 `timer.reconcile()`/`bg.refresh()` 之后调它（`event` 改具名形参）。
- `pi-auto/src/units/session/switch.ts:27,37-52,139`：`wakeIdleNow()` —— `on` 且 `ctx.isIdle()` ⇒ `rt.wake({kind:"idle",deliverAs:"steer"})`
  （文案 `IDLE_RESUME_TEXT`：开关已开（agent 自唤）…收工 auto_switch off）+ 审计 `on-wake-idle`；回合中只置位。
  工具返回文本分两支「已经叫醒了」/「回合中，只置位」，`details.resumed` 同步；`off` 短路、语义不变。
- `pi-reload-queue/extensions/pi-reload-queue.ts:101-118`：`reload_runtime` 的 description + 返回文本写明「本轮结束（terminate）；
  重载后若 `auto_switch` 是 on，pi-auto 在 `session_start` 重排（空闲就立即续一轮），不需要人再敲一句」。
- 用例 `pi-auto/test/auto-wake.test.mjs:12,26,41,53,73,87`（a/b/c/d/e/f，沿用 `test/helpers.mjs`）；
  `pi-reload-queue/test/pi-reload-queue.test.mjs:157-160` 锁契约文案；`pi-auto/test/pi-auto.test.mjs:637,646` 修夹具
  （伪造状态改到 `cleanup()` 之后写：启动现在会排 idle ⇒ 收工 `clearIdle` 会回写磁盘）。
- 文档：`pi-auto/README.md:49`、`pi-auto/CHANGELOG.md:5`、`pi-reload-queue/README.md:17,92`、`pi-reload-queue/CHANGELOG.md:5`
  （均记 y700 那次 on+reload 后不动的修复）。

## ③ 验收读数（仓库根）
| 命令 | rc | 摘要 |
|---|---|---|
| `gate.sh --lane autowake --fast` | **0** | pass=4 fail=0 skip=1 |
| `gate.sh --lane autowake` | **0** | pass=6 fail=0；`test:pi-auto` 60/60、`test:pi-reload-queue` 17/17 |
| `npm run typecheck -w pi-auto` / `-w pi-reload-queue` | 0/0 | tsc 无输出 |
阴性控制（改坏 → 红 → 还原 → 绿）：
1. 删 `pi-auto/extensions/pi-auto.ts:100` 的 `rearmAfterStart(rt, event, ctx);` → `--fast` rc=**0**（A 段只查符号，import 还在），
   不带 `--fast` rc=**1**（`FAIL test:pi-auto`，auto-wake 3 条红）→ 还原 → 两次 rc=**0**。
2. 删 `switch.ts:48` 的 `rt.wake({...})`（函数名保留、A 段仍绿）→ 不带 `--fast` rc=**1**（用例 d 红）→ 还原 → rc=**0**。

## ④ 跨 lane / 风险
- A 段只查符号存在（比「调用点断没断」弱，见阴性控制 1）；真正判据在 S 段 `test:pi-auto` ⇒ 合并门请用不带 `--fast` 的那次。
- **行为面变宽（需知情接受）**：`session_start` 现在任何 reason 都排 idle（含 `startup`）——默认 `PI_AUTO_DEFAULT_ON=1` 的空会话
  闲置 5 分钟也会被轻推一次（此前要等第一次 settle）。要收窄成只对 `reload|new|resume|fork` 加一行判据即可。
- `auto_switch on` 空闲时会**投一条用户消息**（回合中不变）；反复 `on` 会反复叫醒（幂等靠 agent 自觉）。
- `/auto on` 命令（TUI）未加立即唤醒（任务只要求工具面）；要一致就在命令 handler 里同样调 `wakeIdleNow`。
- 与 `kit` lane 无冲突（未动 `src/kit/**`、`package.json`）；`pi-reload-queue/src/queue.ts`（`small` lane）本 lane 未改。
