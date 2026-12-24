# pi-last-report

只读 CLI + 核心库：从 pi 会话 JSONL（透明支持 `.jsonl.gz`）里取「活跃分支上最后一条正式汇报」正文，方便脚本/交接直接复用，不再手写进度文档。

## 判据

- 活跃分支：按 entry 的 `id`/`parentId` 从最后一条带 `id` 的 entry 回溯；v1 旧格式（无 `id`）退化为线性顺序。
- 正式汇报：`type === "message"` 且 `message.role === "assistant"`，`stopReason === "stop"`，且至少一个非空 `type === "text"` 块。
- 只输出 `text` 块拼接正文；`thinking` / `toolCall` / `toolResult` / `compaction` / `branch_summary` / `custom_message` 永不入正文。
- 尾部是 `error` / `aborted` / `toolUse` 时沿活跃分支向前回溯最近一条合格轮（`skippedTail` 计数）；只有附带 text 的非 `stop` 轮时默认不出正文（`only_degraded` 退出 3），`--allow-degraded` 才输出并标 `degraded: true`。
- `stopReason === "length"` 默认收下并警告 `truncatedStop: true`；`--strict` 下不合格。
- 汇报之后出现 `compaction` 时标 `staleAfterCompaction: true` 并警告；`--strict` 下退出 3。
- 坏行 / 活写尾半行跳过并计数 `badLines`，不崩。

## 用法

```bash
lastreport [--session <id|path>] [--cwd <dir>] [--pick N] [--json]
           [--max-bytes N] [--truncate head|tail] [--strict] [--allow-degraded]
```

- 默认 stdout 只输出正文纯文本（可直接 `$(lastreport)` 或重定向）；警告与原因走 stderr。
- `--session <path>` 显式路径（允许子代理转录）；`--session <id>` 按 uuid 前缀匹配，命中多个退出 4。
- `--cwd <dir>` 取 `<agentDir>/sessions/` 下对应目录 slug 的最新会话。
- 未指定时按 `PI_SESSION_FILE` > `PI_SESSION_ID` > 当前 cwd（含 git 顶层）最新会话定位。
- `--json` 输出 `{ok, text, sessionId, sessionFile, entryId, timestamp, model, provider, stopReason, turnIndex, textBytes, truncated, truncatedStop, staleAfterCompaction, skippedTail, warnings, badLines}` 等字段。
- `--max-bytes` 默认 65536（`0` 不限），按 UTF-8 字节边界切，不切断多字节字符。

退出码：`0` 成功 / `1` IO 或解析失败 / `2` 用法错误 / `3` 无合格汇报 / `4` 会话找不到或前缀歧义。

## 只读边界

只读会话文件与 env：不启动 pi 进程、不写/追加/删除/加锁会话文件、不碰 state、不回退到上一个会话、不发网络。

## 核心库

```js
import {
  LAST_REPORT_API_VERSION,
  parseEntries,
  activeBranchEntries,
  selectLastReport,
  resolveSession,
  readSessionEntries,
} from "pi-last-report";
```

`LAST_REPORT_API_VERSION === 1`。
