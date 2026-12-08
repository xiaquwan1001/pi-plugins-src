# LANE small — D2（context-meter 只测不催）+ R2.9（reload-queue 快捷键常量）

**① 边界**：只改 `context-meter/**`、`pi-reload-queue/**`；未 `git add/commit/stash`；未跑仓级全量测试/根 install。

**② 改动清单**
- `context-meter/extensions/pi-context-readout.ts:1-181` 重写为纯读数：删 `turn_end`/`agent_before_settle` 钩子、
  `notice()`、`checkAndInject()`、`PI_CONTEXT_READOUT_ADVICE`/`parseAdvice()`/`Advice`、`fired`/rearm/`claim`/`observe`。
  保留 `THRESHOLDS:23`、`crossed:74`、`verdict:82`、`report:94`、`context_usage` 工具 `:142`、`/context:164`；
  底栏 `paint:135` 用 `s.percent >= t` 现算，`agent_end:174` 与 `session_start:178` 只刷状态、不发消息。
- `context-meter/test/harness.mjs:60-66` 假宿主 `turn()` 改走 `agent_end`；`sendMessage` 改为**抛错**（再注入即红）。
- `context-meter/test/context-readout.test.mjs` 22→13 例：删注入/advice 用例；新增 `:38` 只测不催（钩子/消息守卫）、
  `:105` 状态条按当前读数现算；工具/命令/crossed/verdict/report 用例全部保留。
- `context-meter/README.md:15,17-30` 改为「只测不催：催办归 pi-auto」+ 理由（两套阈值互相矛盾）；
  `CHANGELOG.md:3` Unreleased 记删除面与测试数变化。
- `pi-reload-queue/src/queue.ts:26-30` 新增 `SHORTCUT` 常量（注释含 `as never` 理由）；`extensions/pi-reload-queue.ts:24`
  改为引用、`:132-134` 补「宿主未导出 Keybinding」理由、`:137` 用常量；`README.md:8-9` 写明「内置 `/reload` 忙时
  丢掉命令文本，本包是它的排队壳」；`test/pi-reload-queue.test.mjs:7,85` 断言常量值。
- 刻意未改 `context-meter/package.json`（原因见 ④）。

**③ 验收读数**
- `bash .pi/plans/plugin-audit-20261208/gate.sh --lane small` → **rc=0**，`SUMMARY pass=8 fail=0 skip=0 fast=0 lane=small`
- `npm test -w context-meter` → `tests 13 / pass 13 / fail 0`；`npm run typecheck -w context-meter` → rc=0；`npm run check` → rc=0
- `npm test -w pi-reload-queue` → `tests 17 / pass 17 / fail 0`；typecheck rc=0；`npm run check` → rc=0

**阴性控制（改坏 → 红 → 还原 → 绿，均为现场跑）**
- NC1 加回 `pi.on("turn_end", …)`：gate `rc=1`（FAIL A:ctx 无 turn_end 注入钩子 + test:context-meter），
  `npm test -w context-meter` `rc=1`（✖ 只测不催）；还原后 gate `rc=0`、test `rc=0`。
- NC2 `paint` 改成 `active = s.known ? 40 : null`（模拟记忆式）：`npm test -w context-meter` `rc=1`（3 例红：
  状态条/现算/env 阈值）；还原后 `rc=0`（13 pass）。
- NC3 把 `src/queue.ts` 的 `SHORTCUT` 改名不导出：gate `rc=1`（FAIL A:rl 快捷键常量在 src + test:pi-reload-queue）；
  还原后 gate `rc=0`（SUMMARY pass=8 fail=0）。
- 还原均以 `diff` 对比备份确认字节一致（`RESTORE-OK`）。

**④ 跨 lane / 风险**
- 跨 lane：`context-meter/package.json:4` description 仍写 "auto-injected factual notices at 40/60/80%"（已不实）。
  改它会撞 monorepo 基线 `.pi/plans/monorepo-20261206/pkgjson-expected/context-meter.json:3`（gates lane 边界）⇒
  需 gates lane 同步基线，再改 description。
- 跨 lane：根 `README.md:69` 仍写「40/60/80% 自动注入」⇒ docs lane 收口。
- 风险：底栏只在 `session_start` / `agent_end` / 工具/命令调用时重画；`-p`/RPC 下 `setStatus` 无 TUI 意义（与旧行为同）。
