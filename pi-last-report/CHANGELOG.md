# Changelog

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
