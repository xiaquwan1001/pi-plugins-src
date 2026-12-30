# pi-session-jsonl

**会话 JSONL 只读解析库（L1，零 runtime 依赖、零 pi / 宿主 import）**：把本仓与独立服务仓里
各写一份的 pi 会话 JSONL 只读语义收口成纯 Node 库，供 `pi-last-report`、`pi-session-integrity`
（只读部分）以及外部 `pi-workspace-sync` / `pi-session-rehome` 共用。

本包只有库面：无 `extensions/`、无 `pi.extensions`、不注册 tool / command / 事件、不进 `settings.packages`。
不依赖 `pi-plugin-kit` 或任何 `@earendil-works/*`，纯 `.mjs` + 手写 `index.d.mts`。

## 边界

只包含「读会话 JSONL」的通用原语（`SESSION_JSONL_API_VERSION = 1`）：

- **行/文本**：`parseEntries(text, opts?)`（坏行/尾半行计数；`opts.salvage` 统计粘连行可救数）、
  `salvageLine(line)`（纯函数：抢救粘在坏半行后的完整 `{"type"…}` 条目）、
  `textOfContent(content)` / `extractMessageText(message)`、`truncateUtf8(text, maxBytes, mode?)`。
- **只读文件**：`readRange(file, start, end)`、`lastNewlineOffset(file, tailWindowBytes?)`、
  `readSessionEntries(file, opts?)`（透明 `.jsonl.gz`；`opts.requireHeader === false` 可放宽首行校验）、
  `discoverHeader(file, opts?)`、`scanTopLevelKeys(lineBuf)`、`rawJsonValueToString(field)`、
  `analyzeHeaderFileBasic(file)`（只读 header 摘要，不含哈希）、
  `scanTailLines(file, startOffset?, opts?)`（`StringDecoder` 流式坏行/torn tail）、
  `inspectSessionFile(file, opts?)`（NUL/badLines/salvageable/tailPartial；新鲜度由 `now`/`freshMs` 注入）、
  `readTailText(file, tailBytes)`（UTF-8 边界安全的尾窗）。
- **语义原语**：`activeBranchEntries(entries)`、`compactionAfter(branch, branchIndex)`、
  `ownSessionEntries(branch, header)`、`countSessionTurns(entries)`、`countSessionActivity(entries)`、
  `sessionTailSignals(entries, branch)`、`reduceSessionSummary(file, opts?)`（流式/尾窗归约摘要；
  `<project_instructions>` 等跳过策略由调用方 `skipUserText` 注入）。
- **布局**：`listSessionFiles(root, opts?)`（递归只读、不跟 symlink；默认跳过 `subagent-artifacts`，
  可选 `includeGz`/`headerProbe`/`maxDepth`/`excludedDirNames`/`excludedDirPrefixes`）、
  `sessionIdFromFile(file)`、`sessionBucketName(cwd)`、`sessionsRoot(agentDir)`。
- **常量**：`SESSION_JSONL_API_VERSION`、`SESSION_FILE_RE`、`MAX_SESSION_HEADER_SCAN_BYTES`、
  `DEFAULT_TAIL_WINDOW_BYTES`。

**不含**（留在各自包）：

- 业务选择策略：「最后一条正式汇报」判据（`selectLastReport` / `makeWarnings` / `KNOWN_STOP_REASONS`）与
  自我排除/歧义/回退（`resolveSession`）留在 `pi-last-report`；
- 写/修复/安全：`repairTail`、`checkpointConflict`、`listConflicts`、`cleanConflicts`、owner/claim/锁/
  `/proc` 写 fd 检测/fork 留在 `pi-session-integrity`；
- 字节保真重写/事务/回滚/哈希（`rewriteHeaderLine` / `hashRanges` / `plan` / `apply` / `verify`）留在
  `pi-session-rehome`；脱敏/denylist/对象信封/展示截断留在 `pi-workspace-sync`；
- 不读 env 决定行为（`FRESH_TAIL_MS`、目录排除、窗口大小、缓存策略均由调用方解析为参数传入）。

## 用法

```js
import {
  parseEntries,
  readSessionEntries,
  activeBranchEntries,
  compactionAfter,
  sessionTailSignals,
} from "pi-session-jsonl";

const { entries, badLines, incompleteTail } = readSessionEntries(file); // .jsonl / .jsonl.gz
const branch = activeBranchEntries(entries);
const signals = sessionTailSignals(entries, branch);
const compactionAt = compactionAfter(branch, branch.length - 1);
```

## 导出面（`SESSION_JSONL_API_VERSION = 1`）

常量：`SESSION_JSONL_API_VERSION`、`SESSION_FILE_RE`、`MAX_SESSION_HEADER_SCAN_BYTES`、`DEFAULT_TAIL_WINDOW_BYTES`。
行/文本：`parseEntries`、`salvageLine`、`textOfContent`、`extractMessageText`、`truncateUtf8`。
只读文件：`readRange`、`lastNewlineOffset`、`readSessionEntries`、`discoverHeader`、`scanTopLevelKeys`、
`rawJsonValueToString`、`analyzeHeaderFileBasic`、`scanTailLines`、`inspectSessionFile`、`readTailText`。
语义：`activeBranchEntries`、`ownSessionEntries`、`countSessionTurns`、`countSessionActivity`、
`compactionAfter`、`sessionTailSignals`、`reduceSessionSummary`。
布局：`listSessionFiles`、`sessionIdFromFile`、`sessionBucketName`、`sessionsRoot`。
类型（`index.d.mts`）：`SessionEntry`、`ParseResult`、`TruncateResult`、`HeaderDiscovery`、`HeaderBasicAnalysis`、
`InspectSessionFileResult`、`TailTextResult`、`SessionSummary`、`SessionTurnCounts`、`SessionActivityCounts` 等。

用 `countSessionActivity(ownSessionEntries(branch, header))` 统计本会话活跃分支。仅在有 `parentSession` 和有效 header 时间时排除更早的消息；时间缺失保留。`userTurns` 统计 user 角色，不识别真人；`custom_message` 不计入。

- `countSessionTurns` 的键集和口径不变：`toolCalls` 只计助手消息里的 `toolCall` / `tool_use` 块，`totalCalls` 为助手轮数加顶层调用数。
- `countSessionActivity` 保留上述统计，另返回 `nestedToolCalls` 和 `allToolCalls`。前者只计 `toolResult` 消息中 `nestedCalls.calls` 数组的长度（含失败、未完成批次中已有的记录，不再计 `details.calls`）；后者为顶层与嵌套之和，不含助手轮次。未记录的预检调用不计入。

## 只读保证

不写文件、不建目录、不删文件、不压缩写、不加锁、不发网络、不碰 owner/claim；只用 Node 内置模块。
`SESSION_FILE_RE`、`discoverHeader` 扫描上限等常量与 pi session-manager 语义保持一致。
