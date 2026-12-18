# PLAN — 残留任务第 9 轮（2026-12-09）

依据（全部为已登记残留，不新开审计面）：

- `.pi/plans/hardcode-audit-20261209/REPORT.md` §7（第 8 轮残留 1–7）
- `.pi/plans/mailbox-duplicate-20261209/lanes/w6/LANE.md` §5（幂等台账语义分歧）
- `.pi/plans/plugin-audit-round7-20261209/REPORT.md` §5（第 7 轮残留 1–8）
- `.pi/plans/publish-face-cleanup-20261209/REPORT.md` §5

## L0 已实测基线（2026-12-09 20:2x，HEAD `a717374`）

| 项 | 读数 | 命令 |
|---|---|---|
| 工作树 | 干净 | `git status --short` |
| 网关 | green，近 15 min 429=0，inflight 3 | `ustc-pool status` |
| 存档门（本批要修的漂移） | **fail=2**（web-search 版本判据 0.3.2、mcp pin 判据 0.1.0 都已过期） | `bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane all --fast` |
| 第 7 轮门 | 基线未复跑（CI 最近 success），w3 只许「判据变严、结论不变」 | — |
| 包版本 | pi-mailbox 0.8.0 · pi-auto 2.2.2 · pi-plugin-kit 0.2.1 | `python3 -c …package.json` |
| 用例基线 | mailbox 77 · kit 23 · auto 112 | registry.tsv |

## L0 裁定（lane 不得重新讨论）

1. **`mergeBatch` 同引用双计（A1-F12）继续不修**：第 7 轮已裁定「两个调用方都不可能触发」，本轮不重新论证。
2. **`escapeMode` 死导出继续保留**：等 CORE_API_VERSION 4 与 hub 同步删。
3. **中文真名（G-14）不做形态判据**：名字只能来自人工名单；机制已具备（未跟踪的
   `scripts/private-patterns.local.mjs` 可加 `block` 规则），缺的是「把真名放进 local 模块」这一人工动作。
   本轮只在计划里登记为**人工项**，不派 lane。
4. **残留 2（两个投递者）先取证再改代码**：w2 只读复核现役生产者；确认有生产者才由 L0 另派 seam 改动
   （同一文件 W1 在改，避免双写）。
5. **残留 3（`sendUserMessage` 异步 reject 后放回）改为「死信留证、不重投」**：宁可让人看见失败，
   也不让盘上留一个可能已入队的件再投一遍。用 `onRejected` 回调把失败推到 UI。
6. **`dedupeKey` 台账键改 `pi-auto:<key>:<sha12(text)>`**：只压逐字重复；同 key 不同文（同 cwd 的第二个
   timer）不再被 10 分钟窗口误扣。理由见 w6 §5.1。
7. **hub 侧工作只走 mailbox 通信**（用户本轮指定）：不直接改 `~/pi-hub-suite/pi-hub`。

## lane 表

| lane | 层 | 边界（文件互斥） | 交付 | gate | 依赖 | 资源 |
|---|---|---|---|---|---|---|
| w1 | L2 worker | 只写 `pi-mailbox/{src/delivery.ts,contract.md,CHANGELOG.md,test/**}`；`index.ts` 仅在接 `onRejected` 时允许 | 死信 `.rejected` + 台账键含 sha12 + 用例 + 契约 | `--lane w1` | 无 | 无（node --test，<2 min） |
| w2 | L2 worker | **只读**；只写 `lanes/w2/FINDINGS.md` | 残留 2 现役生产者取证 + seam 方案（若不需改代码则给结案证据） | `--lane w2` | 无 | 无 |
| w3 | L2 worker | 只写 `.pi/plans/**/gate.sh`（本轮：`archive-and-design-remediation-20261208`、`plugin-audit-round7-20261209`，外加扫描出的同类漂移）；不碰产品代码/registry/package.json | 版本判据去硬编码 + `hasgrep→hasgrep_code` 收窄 + 阴性控制 | `--lane w3` | 无 | 无 |
| h1 | L0 自己做 | `lanes/h1/**` + mailbox 投递 | 给 hub 会话的 PI_HUB_UPLOAD_DIR / boot 复核协查件 | `--lane h1` | 无 | 无 |
| w4 | L2 worker | 与 w1 同文件 + `gate.sh`（r1 回执后派：F1/F2 + P3 三条） | 复核 findings 修复 | `--lane w1` + `--selftest` | r1 | 无 |
| r1 | L3 reviewer | 只读 + `lanes/r1/REVIEW.md` | 用同一 `gate.sh` 独立重跑 + 阴性控制抽检 | `--lane all` | w1/w2/w3 | 无 |

**计划外但已登记的文件**：`pi-mailbox/src/attachments.ts`（仅注释，L0 按 h1 回执把双根改成永久契约）。

**已收口裁定（回执后追加）**
- 残留 2 **结案**（w2：最后一条 `from:"pi-auto"` 投递 `2026-12-07T06:12:44.631Z`，现役写方只有 mailbox-send / hub attached）。
- 残留 1 **结案**（h1：hub 已显式设 `PI_HUB_UPLOAD_DIR`；双根改口径为永久契约，不收敛）。
- w1 三条待裁定均接受（`state.ctx?.ui.notify` / `x.json.rejected` 同族后缀 / `message` 字段）。
- r1 PASS（P2×3 + P3×4）⇒ F1/F2/两个 P3 由 w4 修；F3（缺 FINDINGS.md）由 L0 补，锚点 3 保留原样。

**文件冲突点**：`registry.tsv`（用例计数）与各包 `package.json` 版本**一律不归 lane**，由 L0 在 r1 后统一改。

## 验收（L0 只看 4 个锚点 + 门退出码）

1. `git status --porcelain` 路径 ⊆ lane 边界（w3 的 gate 文件 + w1 的 mailbox 文件 + 计划目录）。
2. `bash .pi/plans/residual-round9-20261209/gate.sh --lane all` → `fail=0`。
3. 产物存在且 mtime 新：`lanes/{w1,w2,w3}/{LANE,FINDINGS}.md`、`lanes/r1/REVIEW.md`、`lanes/h1/SEND.log`。
4. 抽样 `read` 每个 lane 的「阴性控制」段（改坏必红，还原必绿）。

## 门与自证

`gate.sh`：A = 静态不变量（判据用 `hasgrep_code`，注释不算），S = 包测试/契约/typecheck/两个既有门/
洁净扫描；`--selftest` 证明「判据遇坏必红」：`hasgrep_code` 只命中注释必须 FAIL、加倍的一行代码必须 PASS，
死信判据的坏样本（改回 requeue）必须 FAIL。

## 收口顺序（L0）

r1 回执 → L0 改 `registry.tsv` 用例数 + 三包 patch 版本与 CHANGELOG 的 Unreleased 段 → 发版/commit/快照
（按第 8 轮口径，一处不改两遍）→ 补 REPORT。hub 侧等 h1 回执，未回则在 REPORT 登记「等外部」。
