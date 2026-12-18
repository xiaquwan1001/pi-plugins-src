# PLAN —— plugin-review 审计修复（2026-12-18）

> 依据：`~/.local/state/plugin-review/latest.md`（2026-12-18 首轮基线）+ `~/.local/state/plugin-review/latest.json`。
> 目标：修掉可低成本落地/有证据的审计项；不改默认行为语义，不发版（版本 bump/registry/catalog/npm publish 留作收口待办，父会话裁定）。
> 子代理只改本表「只许改」列出的面，不 commit / 不 push / 不 publish。

## 1. 审计发现 → 处理决定

| 发现（来自 plugin-review） | 级别 | 决定 | 归属 |
|---|---|---|---|
| `pi-file-write-guard` 30d 拦截 1331 次（sed_inplace×382、not_read×280、redirect×243） | P1（用量热点） | 先核 0.4.5 是否已消掉 sed_inplace 误报 + 量近窗口剩余分布；只有实证误报/低价值才改码并补用例，否则落分析报告不改默认语义 | lane C |
| 9 包 README 主题覆盖缺口（缺 troubleshoot / env / limits） | P2（结构·自包含） | 补 README 章节；只写源码实证内容（无 env 就明说无）；不改行为 | lane A（8 包）+ lane D（pi-reload-queue/README.md） |
| `pi-reload-queue` 遥测缺口（有 `reload_runtime` 工具调用但无账本事件） | P2（用量） | 复用现有 `state/reload-queue/audit.log` 追加正常路径事件（工具调用/排队/派发/丢弃），不新增状态根 | lane D |
| `pi-undo` / `pi-hub-status` 不可测盲区 | P3 | 本轮不改（新增状态根/遥测成本 > 收益；保留报告 P3 提示与文档盲区口径） | 不做（记录） |
| `plugin-review` 自身在并发/慢机器下 `check-portability` 失败会刷 16 条假 P2 | 机制缺陷 | 加长超时、失败收敛为 1 条全局 finding（带 exit code/首行），selftest 加失败注入阴/阳性；重跑基线报告去污染 | lane B |

## 2. 并行 lane 表

| lane | 内容 | 范围/边界（只许改这些文件） | 验收 / gate |
|---|---|---|---|
| A | 8 包 README 主题补齐：`pi-session-integrity`、`pi-mailbox`、`pi-auto`、`pi-undo`、`pi-plugin-kit`、`pi-hub-status`、`pi-peer-agent`、`pi-plugins-ecosystem` | 仅这 8 个目录下的 `README.md` | A1 `node scripts/plugin-review.mjs --mode structure --no-write --json` 里这 8 包 `missingTopics` 为空；只改 README（git diff 文件名核对） |
| B | `scripts/plugin-review.mjs` 健壮性：portability 超时/失败收敛为单条全局 finding、错误摘要可读；更新 `docs/plugin-review.md` / `scripts/README.md` 若契约变化；重跑基线报告（写到 `~/.local/state/plugin-review/`） | `scripts/plugin-review.mjs`、`docs/plugin-review.md`、`scripts/README.md`、`~/.local/state/plugin-review/**` | B1 `--selftest` PASS（含失败注入）；B2 重跑后 `latest.json` 无 `portability.error`、无 `portability 机检失败` 重复 finding；B3 失败夹具恰好 1 条全局 finding |
| C | `pi-file-write-guard` 拦截热点复核：验证 0.4.5 sed_inplace 误报修复、测近 24h/近 7d 分布、定位剩余 top code 是否真误报；有强证据才改 `src/` + `test/` + CHANGELOG/README，并保持既有 88 用例绿 | `pi-file-write-guard/**`（含新增分析记录放 `.pi/plans/plugin-review-fixes-20261218/C-write-guard.md`） | C1 `cd pi-file-write-guard && npm test` 全绿（≥88 tests，0 fail）；C2 报告含 0.4.5 前后对比数字与明确结论（改或不改 + 理由） |
| D | `pi-reload-queue` 遥测缺口：在现有 `state/reload-queue/audit.log` 追加正常路径事件（复用 kit 轮转；事件 kind 明确，含 tool/queued/dispatched/dropped 等）；补测试；补 `README.md` 的环境变量/排障主题 | `pi-reload-queue/**` | D1 `cd pi-reload-queue && npm test` 全绿（≥20 tests，0 fail）；D2 正常路径事件实际落盘可由测试断言；D3 README `missingTopics` 为空 |
| S | 收口（父会话）：统一 `gate.sh`、`bash tools/verify.sh`、复核、commit；版本 bump/registry/catalog/npm publish 列为发版待办 | `gate.sh`、`LANE.md`、`REPORT.md`、`evidence/**` | S1 `bash .pi/plans/plugin-review-fixes-20261218/gate.sh` 退出 0；S2 `bash tools/verify.sh` 11/11 PASS；S3 reviewer 复核 PASS |

## 3. 边界与口径

- 并发写面零重叠：A（8 包 README）不碰 `pi-reload-queue`；D 独占 `pi-reload-queue/**`；C 独占 `pi-file-write-guard/**`；B 独占 `scripts/**` + 报告目录。
- 不改版本号、不动 `registry.tsv` / `pi-plugins-ecosystem/catalog.json`、不 npm publish —— 这些是收口后的发版动作，另行统一处理（避免同版本内容漂移在无发布情况下继续扩大）。
- 所有新增文档必须能指回源码（env 名、默认值、文件路径以实际源码为准，不编造）。
- 阴性控制：B 必须证明「portability 失败 → 只出 1 条全局 finding」；C 若有代码改动必须带误报阳性/正常阴性用例；D 正常路径事件要有落盘断言 + 既有丢弃事件不回归。

## 4. 不做项

- `pi-undo` / `pi-hub-status` 的 P3 不可测盲区：保持诚实盲区口径，不为遥测新增状态根（要加需同改 `docs/ownership.md` §2 与 `tools/boundary-gates.mjs` STATE_ROOTS，另批裁定）。
- 不重构 `check-portability` 本身（复用即可）；不在本轮扩大默认 block/warn 语义。
