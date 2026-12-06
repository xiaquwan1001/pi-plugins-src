# rel-L1（发版前最后一批：两条 P3）
**结论：DONE** — handoff 去抖按 cwd、pi-auto 活动刷新按 30s 节流；两条各自阴性控制真红过；只动允许的 8 个文件，无 version 变更、无 staged。
1. **cwd 感知**：`pi-agent-handoff/extensions/pi-agent-handoff.ts`（`last-handoff.json` 形状 `{at,fromPid,sessionId,cwd}`；读回只认同 `ctx.cwd` 的记录，别项目记录留文件里不删；回滚只删本 cwd 那条；6 处调用点带 `ctx.cwd`）+ `test/harness.mjs`（`writeLastHandoff(at,{cwd})`）+ `test/handoff.test.mjs` 3 条新用例：跨项目 now ⇒ tool/command 放行、同项目 now ⇒ 仍拒、同项目 now-16s ⇒ 放行；既有 3 条 last-handoff 用例原样绿（42/42）。
2. **活动刷新节流**：`pi-auto/extensions/pi-auto.ts` 的 `tool_execution_start` 改调 `rt.touchActivity(ctx)`；`src/session/runtime.ts` 新增 `touchActivity`（`PI_AUTO_ACTIVITY_TOUCH_MS` 默认 30_000、`0` 关节流；距上次 < 阈值整次跳过，不读盘/不写盘/不 paint；节流态在闭包，不进 AutoState）；用例：首次刷新 `updatedAt` 变新 / 紧接第二次不变 / env=0 两次都变 / `keepAlive·rounds·phase` 不变（76/76）。

| 闸 | 逐字结果 |
|---|---|
| `gate.sh --lane handoff` | rc=0 · `== lane=handoff  PASS=8 FAIL=0 SKIP=0 ==` |
| `gate.sh --lane auto` | rc=0 · `== lane=auto  PASS=8 FAIL=0 SKIP=0 ==` |
| `gate.sh --lane all` | rc=0 · `== lane=all  PASS=22 FAIL=0 SKIP=0 ==`；`node pi-mailbox/bin/contract-check.mjs` rc=0 `SUMMARY pass=17 fail=0` |

阴性控制（/tmp 副本 `/tmp/negctl-l0Uyal`，仓内未动，验后按原样还原复跑绿）：
3. `readLastHandoffAt` 的 cwd 判据改 `if (false)` ⇒ handoff **1 fail**（「另一个项目 now 交接过 ⇒ 放行」用例）→ 还原后 42/42 pass。
4. `touchActivity` 的节流早退改 `if (false)` ⇒ pi-auto **1 fail**（「紧接第二次 `updatedAt` 不变」断言）→ 还原后 0 fail。
未处置：共享 agentDir 时单槽 `last-handoff.json` 会被后交棒的项目覆盖（旧项目 15s 窗口丢失，方向安全，未改形状）；`pi-mailbox` 的 requeue 模拟缝隙那条 P3 不属于本 lane。
