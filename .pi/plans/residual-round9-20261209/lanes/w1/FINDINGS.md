# lane w1 — FINDINGS（实现 lane，读数真源在 `LANE.md` §⑥）

> 本文件是 PLAN 验收锚点 3 要求的固定文件名；为避免两份读数漂移，数字只维护在 `LANE.md` §⑥。

- 结论：异步 reject 改死信 `.rejected`（不放回）+ `DrainDeps.onRejected`；`dedupeKey` 台账键改
  `pi-auto:<key>:<sha12(text)>`（只压逐字重复）。
- 读数：mailbox 测试 77 → **81**（81/0）；`--lane w1` rc=0；contract 27/0；typecheck 0；扫描 block=0。
- 阴性控制：改回 `requeueClaimed` ⇒ 3 红；去 `sha12` ⇒ 2 红；还原全绿。
- 待裁定：`onRejected` 走 `state.ctx?.ui.notify`（`ExtensionAPI` 无 `ui`）；死信名 `x.json.rejected`
  （与 `.bad/.expired` 同族后缀）；异步失败行用 `message` 字段、同步仍 `error`。
- L0 裁定：三条均接受（与 `.dropped` 同取向、与同族后缀一致）。
