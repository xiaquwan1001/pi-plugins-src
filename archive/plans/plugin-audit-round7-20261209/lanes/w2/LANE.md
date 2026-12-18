# w2 — kit 文档 / mailbox 投递语义 / 契约门 C25–C26
结论：A1-F9/F10、A2-F4/F16、A3-P3-1、A4-F2/F4/F9 全部落地；`gate --lane w2`（不加 --fast）pass=12 fail=0 skip=0。
## 改动
- `pi-mailbox/src/delivery.ts`：`dropped[]` 带附件数；落选件附件按 path 去重并入 `merged.attachments`（`logs/dropped.log` 记附件数）；
  `orderOf` 改数值 `parseInt(文件名)`（原传字符串 ⇒ 字典序，`2.json`/`10.json` 同 ts 会留旧的）。
- `pi-mailbox/src/gc.ts`：新增 `EMPTY_INBOX_DIR_AGE_MS`（5min，env `PI_MAILBOX_EMPTY_DIR_TTL_MS`）；空目录 + 死 pid + 超阈值即删，有件/活 pid 不动。
- `pi-mailbox/test/`：新增 `fixtures/writer-payloads.json`（3 条冻结写方 payload）；「真对拍」去掉对已删/退役兄弟仓写方的动态 import
  （永久 SKIP 消灭），现役 `mailbox-send` 仍真跑 CLI 与 fixture 对拍字段集；加 3 条用例（63 → 66，skipped 0）。
- `pi-mailbox/bin/contract-check.mjs`：C25 registry `npm:<pkg>@<ver>` 段 ↔ package.json（认「本地 X 未发布」、无 npm 段跳过、不联网）；
  C26 ci.yml matrix ↔ 根 workspaces 双向差集。契约门 25 → 27。
- `pi-plugin-kit/{README,CHANGELOG}.md`：`pidAlive` 无 `/proc` 口径写实（删「恒 false」）、导出清单补 `mergeBatch`/
  `DEFAULT_LOG_MAX_BYTES`、`rotateLog` 标单代 `.1`；CHANGELOG 开 Unreleased（文档修正，无代码变化）。
- `pi-mailbox/{README,CHANGELOG}.md`：契约门旧读数 13 条 → C1–C26 / pass=27；记本轮 Unreleased。
## 阴性控制（做坏 ⇒ FAIL/红 ⇒ 还原 ⇒ PASS）
- C25：`npm:pi-plugin-kit@0.2.0` → `0.2.9` ⇒ `FAIL C25 … ≠ package.json 0.2.0`（26/1）；还原 ⇒ 27/0。
- C26：删 ci.yml matrix 的 `pi-undo` 行 ⇒ `FAIL C26 … workspaces 多出: pi-undo`（26/1）；还原 ⇒ 27/0。
- `orderOf` 回退成 `(it) => it.file` ⇒ 「2.json 让位 10.json」用例红；不并落选件附件 ⇒ 「落选件附件…」用例红（均已还原复绿）。
## 残留
- `registry.tsv` 的 pi-mailbox summary 仍写「用例 63」（现 66）—— registry 属 w6 边界，已交 L0 转 w6；
- gate w2 判据原写 `src/gc.mjs`（真源 `src/gc.ts`），L0 已改 gate 路径（w2 边界之外），未新建 `gc.mjs`。
