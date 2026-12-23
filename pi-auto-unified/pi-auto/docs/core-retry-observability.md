# 原生 retry 观测面缺口（pi 1.10.0，未改安装目录）

## 已在仓内覆盖

- `agent_end`（扩展事件）在原生 agent 级重试的**每次失败 attempt** 都会发出（低层 `agent-loop` 每次失败发
  `agent_end`，`agent-session.js:979-980` 原样转给扩展），因此 pi-auto 可以统计整条错误链的失败调用数，
  在扩展侧实现 `PI_AUTO_ERROR_ATTEMPT_MAX` 总预算，不需要改 pi。
- 压缩摘要失败有扩展事件 `session_compact_failed`（`types.d.ts:664-676`，`agent-session.js:733-736,2789`），
  pi-auto 已监听并记为 `lastErrorSource="summary"`，settle 时走 `nudge-skip reason=summary`。

## 缺口：分支摘要失败没有扩展事件

只读复现（安装产物）：

```bash
P=$HOME/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent
grep -n "session_tree_failed\|summarization_retry" "$P/dist/core/extensions/types.d.ts"; echo "rc=$?"
# rc=1：扩展类型面既无 session_tree_failed，也无 summarization_retry_*
grep -n "summarization_retry_scheduled\|summarization_retry_finished" "$P/dist/core/agent-session.js"
# 3219-3234：走 this._emit(...)（public listener），不是 this._extensionRunner.emit(...)
grep -n "throw new Error(result.error)" "$P/dist/core/agent-session.js"
# 3517：navigateTree 里 generateBranchSummary 失败直接 throw
```

结论：`navigateTree` 的 `generateBranchSummary`（同样走 `retryAssistantCall`）失败时只抛错并走 `finally`
清 abort controller（`agent-session.js:3503-3519,3570-3578`）；`session_tree` 只在成功路径发射
（`:3560-3565`）。扩展收不到分支摘要失败，所以 pi-auto 无法在仓内把它与模型回合错误区分。

## 最小 core patch 设计（不落安装目录，供上游/下个版本回归）

1. `dist/core/extensions/types.d.ts`：新增扩展事件
   ```ts
   export interface SessionTreeFailedEvent {
     type: "session_tree_failed";
     targetId: string;
     oldLeafId: string | null;
     reason: "summary" | "navigation";
     errorMessage?: string;
     aborted: boolean;
   }
   ```
   并加入 `SessionEvent` union 与 `ExtensionAPI.on("session_tree_failed", ...)` 重载。
2. `dist/core/agent-session.js` 的 `navigateTree`：在现有 `try/finally` 上加 `catch`，
   `await this._extensionRunner.emit({ type: "session_tree_failed", targetId, oldLeafId, reason: "summary", errorMessage: message, aborted: abortController.signal.aborted })` 后原样 rethrow（不吞错、不改成功路径）。
3. `pi-auto/extensions/pi-auto.ts`：加 `pi.on("session_tree_failed", ...)`，与 `session_compact_failed`
   共用 `lastSummaryError/lastErrorSource="summary"` + `summary-failure` 审计三行。

回归证据（设计层）：事件名进入 `SessionEvent` union 可被类型面机检；成功路径 `session_tree` 不变；
失败路径新增一条 emit 且 rethrow 语义不变。安装目录保持只读未改。
