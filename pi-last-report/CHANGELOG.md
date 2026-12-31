# Changelog

## 0.3.5 — 2026-12-31

- 严格模式不再通过降级返回长度截断的汇报；有正式汇报时，`pick` 越界不再向降级候选借位。

## 0.3.4 — 2026-12-29（共用 service 读取面 + 派单汇报联动）

- 新增 `pi-last-report/service` 导出（`src/service.mjs` + `src/service.d.mts`）：`readLastReport` 只读读取面供 extension 与 taskboard 共用，返回 `text`/`reportText`/`textBytes`/`truncated` 等结构化字段并带判别联合声明；扩展改为委托 service，工具对外行为不变。
- `resolveSession` 失败保留原 reason（`self_session` / `session_ambiguous` / `session_not_found`），`session_ambiguous` 不再压成 not_found 并带 `candidates`；`textBytes` 按截断前正文计算。用例 38。

## 0.3.3 — 2026-12-28（文档：按 peer ID 读汇报）

- 补充从 `pi-peer-agent --peers` 获取会话 ID 后按 ID 读取正式汇报的用法。工具行为、参数和依赖不变。

## 0.3.2 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.3.1 — 2026-12-27（JSONL 只读解析改用 pi-session-jsonl）

- 通用 JSONL 只读原语（`parseEntries` / `activeBranchEntries` / `sessionTailSignals` / `compactionAfter` / `extractMessageText` / `truncateUtf8` / `readSessionEntries` / `sessionIdFromFile` / `sessionBucketName` / `listSessionFiles` / `sessionsRoot`）改由零依赖 `pi-session-jsonl` 唯一实现；本包 `src/last-report.mjs` 原样转出既有核心导出（`slugOf` 是 `sessionBucketName` 别名）。
- 业务策略完全留本包：`selectLastReport` / `makeWarnings` / `KNOWN_STOP_REASONS` 与 `resolveSession` 的自我排除/歧义/回退不变；`LAST_REPORT_API_VERSION` 仍为 2，工具对外输出/行为不变。
- 新增依赖 `pi-session-jsonl@^0.1.0`；用例 38 未变。

## 0.3.0

- 新增 `tailMayBeIncomplete` / `tailSignals`：目标会话末尾明显不完整时（尾部 `aborted`/`error` 等非正常停止、未回复的 user 尾、JSONL 尾半行 `incompleteTail`、活跃分支分叉/回滚 `branchForkOrRollback`、父节点缺失 `branchBroken`），在正文末尾附加简短 hint，提醒 AI 最新信息可能不在这条汇报里（可试 `pick` 更早或直接查看会话）。
- `parseEntries`/`readSessionEntries` 返回 `incompleteTail`；`selectLastReport` 返回 `tailSignals`。
- 文档补充 `pick` 已经是可选参数（`pick:N` 取倒数第 N 条正式汇报）与尾部不完整提示说明。
- 测试 38 条。

## 0.2.0

- **Breaking: 转为纯 pi 插件**：`pi.extensions` 注册 deferred 工具 `last_report`；移除 `lastreport` CLI、`bin` 与公共库 export（`pi install npm:pi-last-report` 即装即用）。
- 新增“永不读当前会话自身”：`session` id/路径、cwd 最新兜底、会话头 id 三重排除，返回 `self_session`；无放行开关。
- `resolveSession` 去掉 `PI_SESSION_FILE`/`PI_SESSION_ID` 环境变量回退，改由宿主 ctx 提供当前身份与 cwd；核心 API 版本 1 → 2。
- `truncateUtf8`（UTF-8 边界 head/tail 截断）并入核心；警告附在工具正文末尾并保留在 `details.warnings`。
- 测试 35 条（核心 + 扩展工具直调）。

## 0.1.0

- Initial release: read-only `lastreport` CLI and `pi-last-report` core library.
- Active-branch report selection (`stopReason === "stop"` + non-empty `text` blocks), backtracking past `error`/`aborted`/`toolUse` tails, `length` warning + `--strict`, compaction staleness warning, bad-line tolerance, UTF-8-safe truncation, `.jsonl.gz` support.
- Exit codes 0/1/2/3/4; JSON output; session resolution by path/id/`--cwd`/`PI_SESSION_FILE`/`PI_SESSION_ID`/cwd+git top.
