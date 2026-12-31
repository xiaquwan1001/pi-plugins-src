# pi-last-report

只读 pi 插件：注册一个 deferred 工具 `last_report`，从**别的** pi 会话 JSONL（透明支持 `.jsonl.gz`）里取「活跃分支上最后一条正式汇报」正文，方便交接/审阅直接复用，不再手写进度文档。

## 安装

```bash
pi install npm:pi-last-report
```

装进 pi 即可用；无 CLI、无独立库出口。工具默认 `exposure:"deferred"`，不占常驻工具面，`tool_search` 可发现、`codemode` 可直接调 `tools.last_report(...)`。

## 用法

```text
last_report({
  session?: "<uuid 前缀|.jsonl 或 .jsonl.gz 路径>",  // 必须不是当前会话
  cwd?: "<dir>",            // 取该目录 slug 下最新的「别的」会话（默认当前会话 cwd）
  pick?: 1,                 // 可选：合格汇报候选里从后往前第 N 条（倒数第 N 次 AI 正式汇报）
  maxBytes?: 65536,         // 0 = 不限
  truncate?: "head"|"tail", // 默认 head
  strict?: false,           // 压缩后的旧汇报 / stopReason=length 判为无合格汇报
  allowDegraded?: false     // 无 stop 汇报时允许取 toolUse/aborted/error 附带正文
})
```

- 想查某个在线 peer？若装有 [pi-peer-agent](../pi-peer-agent/README.md)，先运行 `pi-peer-agent --peers` 看同目录任务预览，再按返回的 `sessionId` 调 `tools.last_report({session: "<sessionId>"})`。该工具不依赖名册；目标离线后仍可按 ID 查本地会话文件。
- 默认（未给 `session`/`cwd`）取当前会话 cwd 下 slug 目录里最新的**其他**会话；只有自己时返回 `self_session`。
- 成功返回正文纯文本（`content[0].text`）；有警告时文末附 `(pi-last-report warnings: ...)`；结构化字段在 `details`（`sessionId/sessionFile/entryId/model/stopReason/turnIndex/truncated/staleAfterCompaction/skippedTail/degraded/tailMayBeIncomplete/tailSignals/warnings/badLines` 等）。
- 尾部不完整提示：若目标会话末尾明显被截断/中断（尾部 `aborted`/`error`/`toolUse` 等非正常停止、无回复的 user 尾、JSONL 尾半行 `incompleteTail`、活跃分支分叉/回滚 `branchForkOrRollback`、父节点缺失 `branchBroken`），正文末尾额外附一句 `(pi-last-report hint: 目标会话末尾可能被截断/不完整…最新信息可能不在这条汇报里，可尝试 pick 更早的汇报或直接查看会话。)`，同时 `details.tailMayBeIncomplete=true` / `details.tailSignals` 给出信号列表。
- 失败带 `isError: true` 与 `details.reason`：`invalid_params` / `self_session` / `session_not_found` / `session_ambiguous` / `io_error` / `no_report` / `only_degraded` / `stale_after_compaction`。

## 永不读自己

当前会话的身份来自宿主 ctx（`sessionId` / `sessionFile` / `cwd`）。三重排除，无放行开关：

1. `session` 显式 id 前缀命中当前会话 → `self_session`；
2. `session` 显式路径（或 cwd 最新兜底）是当前会话文件 → `self_session`；
3. 读到的会话头 `id` 等于当前 `sessionId`（防改名/软链）→ `self_session`。

cwd 兜底会自动跳过自己，取最新的别人；目录里只有自己则 `self_session`。

## 判据

- 活跃分支：按 entry 的 `id`/`parentId` 从最后一条带 `id` 的 entry 回溯；v1 旧格式（无 `id`）退化为线性顺序。
- 正式汇报：`type === "message"` 且 `message.role === "assistant"`，`stopReason === "stop"`，且至少一个非空 `type === "text"` 块。
- 只输出 `text` 块拼接正文；`thinking` / `toolCall` / `toolResult` / `compaction` / `branch_summary` / `custom_message` 永不入正文。
- 尾部是 `error` / `aborted` / `toolUse` 时沿活跃分支向前回溯最近一条合格轮（`skippedTail` 计数）；只有附带 text 的非 `stop` 轮时默认返回 `only_degraded`，`allowDegraded` 才输出并标 `degraded: true`。
- `stopReason === "length"` 默认收下并警告 `truncatedStop: true`；`strict` 下不合格。
- 汇报之后出现 `compaction` 时标 `staleAfterCompaction: true` 并警告；`strict` 下不合格。
- 坏行 / 活写尾半行跳过并计数 `badLines`，不崩；最后一条非空行坏掉时标 `incompleteTail` 并触发尾部提示。
- `pick` 可选：`pick: 2` 取从后往前第 2 条合格正式汇报，有正式候选但越界时返回 `no_report`，不切换到降级列表。只有无正式候选且开启 `allowDegraded` 才从降级正文倒数；`strict` 下仍不返回 `length` 或压缩前的正文。

## 只读边界

只读会话文件：不启动 pi 进程、不写/追加/删除/加锁会话文件、不碰 state、不读 `PI_SESSION_*` 身份 env、不回退到上一个会话、不发网络。

## 内部核心库

`src/last-report.mjs` 是扩展与测试共用的只读核心（不对外发布 export）：`LAST_REPORT_API_VERSION === 2`；导出 `parseEntries` / `activeBranchEntries` / `selectLastReport` / `resolveSession` / `readSessionEntries` / `truncateUtf8` / `slugOf`。通用 JSONL 只读原语（解析/活跃分支/compaction/尾信号/截断/.gz/列表/布局）由零依赖 `pi-session-jsonl` 提供并在本模块原样转出；汇报选择与自我排除策略仍只在本包。
