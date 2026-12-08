# LANE undo — D1：`/undo` 只走 `ctx.navigateTree`（gate rc=0）

## ① 边界
只改 `pi-undo/**`：`extensions/undo.ts`、`src/undo.ts`、`test/undo.test.mjs`、`package.json`、`README.md`、`CHANGELOG.md`。
不动 `ReadonlySessionManager` 之外任何宿主面；未 bump version，未 git add/commit/stash，未跑仓级全量测试。

## 宿主复核（D1）
`dist/core/agent-session.js:91-101` `resolveTreeNavigationTarget`：user/custom_message → `newLeafId = entry.parentId`（其它 → 自身 id）。
`:3417-3422` no-op 早退条件 `targetId === oldLeafId && newLeafId === targetId` ⇒ 对 user 目标（`newLeafId = parentId ≠ id`）**永不成立**。
`:3516-3545` `newLeafId === null` 走 `sessionManager.resetLeaf()` + `_refreshFinalizedContext()` + `_restoreToolsFromTranscript()` + 发 `session_tree`。
`session-manager.js:845-849` `_appendEntry` 把 leaf 指向新条目 ⇒ 哨兵成为新 leaf，branch 上不再有该 user 消息。
结论：`navigateTree(该 user 条目 id)` 一条路覆盖正常撤销、首条消息、崩溃 resume 三种情形，无需 cast、无需 reset-root。

## ② 改动清单
- `src/undo.ts:31` `UndoStep` 收敛为单变体 `{kind:"navigate";targetId}`；`:68-70` `resolveUndoStep(found)` 去掉 `leafId` 参数、恒返回该条目 id；`:60-66` 注释写清「为什么不需要目标恰是 leaf 的特判」。
- `extensions/undo.ts:86` `getBranch()` 去掉 `as unknown as` 双重断言（现在结构上可赋值）；`:97-108` 删 `reset-root` 分支与 `(ctx.sessionManager as unknown as {resetLeaf})`，改为 `navigateTree` + `cancelled`/leaf 未动的统一判定；`:111-120` 回填 + 哨兵（只在移动后）。保留：`:52-63` 先 abort 后 waitForIdle、`:65-71` 队列待发 → alt+up、`:73-80` 草稿守卫 `filledByUndo`、`:119` `pi.appendEntry("pi-undo-pin", …)`、`:126-150` `/undo` + alt+u 委托管道。
- `package.json:24-27` 补 `exports`（`.` → `./extensions/undo.ts`、`./package.json`）。加载面仍是 `pi.extensions`（`package-manager.js:394-409` 按文件系统路径解析 `pi.extensions`，与 `exports` 无关）；`pi list` 仍列 `../../pi-plugins/pi-undo`，`npm run check -w pi-undo-stack` = `default = function`。
- `test/undo.test.mjs:1-9,52-66` 假宿主导航按宿主语义重写（user → `parentId`；no-op 用 `targetId===leaf && newLeafId===targetId`；`null` → 回根 + 刷新内存视图 + 记录 `navCalls`）；新增/重写用例 `:144/:156/:179/:196/:209/:221/:238`。
- `README.md` 改成「`/tree` 的快捷入口：同一套原生导航」，删掉 `resetLeaf` best-effort 段，新写「首条消息」与「为什么不需要目标恰是 leaf」；`CHANGELOG.md` 加 `## Unreleased`。

## ③ 验收读数
`bash .pi/plans/plugin-audit-20261208/gate.sh --lane undo` → `SUMMARY pass=5 fail=0 skip=0 fast=0 lane=undo`，**rc=0**
（A:undo 无 resetLeaf / 无类型逃逸 / 用 navigateTree / exports 已补 全 PASS；`test:pi-undo` = `tests 14 pass 14 fail 0`）。
`npm run typecheck -w pi-undo-stack` → rc=0。

阴性控制（改坏 → 红 → 还原 `cp /tmp/undo-bak/*` → 绿，均在本 lane 文件内）：
1. 重新插入 `ctx.sessionManager as unknown as { resetLeaf }` → gate src:98 命中 → rc=1（fail=2）；还原 → rc=0。
2. `parentId===null` 时提前 return（旧「拒绝首条消息」口径）→ `npm test -w pi-undo-stack` pass=10 fail=4（含「首条消息」「连按两级」）rc=1；还原 → pass=14 rc=0。
3. 把 `appendEntry` 挪到导航之前（哨兵无条件写）→ pass=9 fail=5（含「哨兵只在真正移动后写」）rc=1；还原 → pass=14 rc=0。
4. `package.json` 删 `exports` → gate `A:undo exports 已补` FAIL → rc=1（fail=1）；还原 → rc=0。
5. 假 `navigateTree` 退回旧错误 no-op（`targetId===leaf` 就早退）→ pass=12 fail=2（「崩溃 resume」）rc=1；还原 → pass=14 rc=0。

## ④ 跨 lane / 风险
- 跨 lane：无。工作树里 `context-meter/**`、`pi-reload-queue/**`、`.pi/plans/monorepo-20261206/**`、`pi-agent-handoff/test/switch-regression.test.mjs` 的改动属其他 lane，未触碰。
- 风险：真机 TUI 未跑（无 API 凭据）；首条消息的「上下文清空」由假 `_refreshFinalizedContext` 建模 + 宿主源码复核保证，建议 L0 人工按 PLAN 验收第 4 条验一次「撤到首条后 `/resume` 不复活」。
- 未改动 gate 的 A 段判据（`notgrep resetLeaf` 只对 `pi-undo/{extensions,src}` 生效，故这两处注释统一写作「把 leaf 清空到根」；`test/`、`README`、`CHANGELOG` 里保留宿主 API 名 `resetLeaf()` 作为事实引用）。
