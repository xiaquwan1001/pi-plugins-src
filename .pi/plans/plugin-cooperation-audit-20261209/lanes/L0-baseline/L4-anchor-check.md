# L0 对 L4 结论的锚点复核

| L4 主张 | L0 复核 | 裁定 |
|---|---|---|
| **P1-A** mailbox 投递失败会静默丢件：`sendUserMessage` void + 宿主 `.catch(emitError)` | `dist/core/extensions/types.d.ts:1320`（返回 void）；`dist/core/agent-session.js:2909-2917`（`sendUserMessage(...).catch(...emitError)`）；`pi-mailbox/src/delivery.ts:280-308`（try/catch 里 `deps.send(...)` 后立即 `rm` + `delivered++`） | **维持 P1**。同步抛（stale ctx）能接住；**异步 reject 接不住**。现实触发：压缩期 `Cannot submit a prompt while compaction is in progress` |
| **P1-B** session-integrity 降级瞬间把自己写成 follower | `src/guard.mjs:106-121`（`refreshOwner` 返 null ⇒ `amOwner=false`，同拍 `claimNow`）；`:119` `mode = amOwner \|\| writingAsFollower ? "session" : "follower"`；`:360-367` `writingAsFollower` 只在 `agent_start && !amOwner` 置位；`src/owner.mjs:46-53`（心跳 >TTL 判死） | **维持 P1**（A 在回合中但 `agent_start` 时还是 owner ⇒ `writingAsFollower=false` ⇒ 降级后报 follower） |
| **P2-g** reload-queue 的 pending 被 `session_start` 静默丢弃 | `pi-reload-queue/extensions/pi-reload-queue.ts:161-170`：`session_start`/`session_shutdown` 都调 `reset`（`state = IDLE; paint`），无 notify | 命中 |
| **P2-d** presence 一个 tick 写两遍 | `pi-mailbox/index.ts:210-221`（4 s tick 内含 `writePresence`，另有 15 s heartbeat） | 命中 |
| **P2-h** 版本三处不实 | `npm view pi-mailbox version` = 0.7.0（registry 0.6.2）；`npm view pi-session-integrity version` = 0.5.0（registry「活跃 0.6.0」）；`npm view pi-undo-stack version` = **0.1.3**（registry 写 0.1.4） | 命中（与 L3 同一结论，已合并进 REPORT §2.2） |
| context-meter 纯测量 | `grep -rn "sendUserMessage\|turn_end\|agent_before_settle" context-meter` = 空 | 命中 |
| undo 只走 navigateTree | `grep -rn "resetLeaf\|as unknown as" pi-undo` = 空 | 命中 |

探针脚本位置：`/tmp/l4probe/{probe1..6,pack,exports}.mjs`；`/tmp/autoaudit/{repro-deadlock2,repro-timer,repro-writes,repro-bg}.mjs`。
