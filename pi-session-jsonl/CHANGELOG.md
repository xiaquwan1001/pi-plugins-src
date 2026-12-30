# Changelog

## 0.3.0 — 2026-12-30

- 新增 `countSessionActivity`，按已记录的调用统计顶层、嵌套与合计次数。不重复计算结果详情；`countSessionTurns` 的键集和口径不变。

## 0.2.1 — 2026-12-29（补齐 CHANGELOG）

- 补写 0.2.0（`ownSessionEntries` 按父会话标记与新会话开始时间过滤继承历史）与 0.1.1（`countSessionTurns`）条目；代码与 0.2.0 一致（31）。

## 0.2.0

- 添加 ownSessionEntries，按父会话标记和新会话开始时间过滤继承历史。

## 0.1.1 — 2026-12-28

- 新增 `countSessionTurns(entries)`：只读统计用户轮次/助手轮次/有效助手轮次/工具调用数/出现过的模型（纯原语，不含政策阈值）；供 context-meter 轮次统计与 pi-auto 模型策略使用。

## 0.1.0 — 2026-12-27

- 首发：会话 JSONL 只读解析库 `pi-session-jsonl`（L1 库，零 runtime 依赖、无 `@earendil-works/*` / `pi-plugin-kit` import、无扩展）。
- 抽取本仓与独立服务仓重复的只读语义：`parseEntries` / `salvageLine` / `textOfContent` / `extractMessageText` / `truncateUtf8`、
  `readSessionEntries`（透明 `.jsonl.gz`）、`discoverHeader` / `scanTopLevelKeys` / `rawJsonValueToString` / `analyzeHeaderFileBasic`、
  `scanTailLines` / `inspectSessionFile` / `readTailText`、`activeBranchEntries` / `compactionAfter` / `sessionTailSignals` /
  `reduceSessionSummary`、`listSessionFiles` / `sessionIdFromFile` / `sessionBucketName` / `sessionsRoot`、
  `readRange` / `lastNewlineOffset`；`SESSION_JSONL_API_VERSION = 1`。
- 只读边界：不含写/修复/事务/owner/claim/锁/脱敏及「最后一条正式汇报」业务选择策略。
- `pi-last-report` 与 `pi-session-integrity`（只读路径）改为消费本库；两者对外 API/行为不变。
