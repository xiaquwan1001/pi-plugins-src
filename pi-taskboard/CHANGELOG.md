# CHANGELOG

## 0.1.0 — 2026-12-17

- 首个版本（M0/M1）：SQLite 任务板（`<agentDir>/state/taskboard/board.db`），状态机
  `new/todo/reserved/doing/blocked/done/failed/cancelled`，deps 门、attempt/last_token fencing、
  lease + heartbeat/reap（TTL / 本机死 pid 宽限 / 跨 host 只按 TTL）、命名资源互斥锁（容量可配，随 lease 释放）。
- `taskboard` CLI（`--json` 单行；退出码 0/2/3/4）与单个 agent 工具 `taskboard` + `/board` 命令，无角色闸门。
- `taskboard pump --once`：无状态机械派发（reservation token → `pi-peer-agent --source auto`），
  成功/可重试失败/不可重试失败/超时四分支回滚，写 `queue_reason` 不丢任务。
- pump 配额/白名单与 `pi-peer-agent` 同口径：ledger 按 `at ∈ [now-1h, now]` 且排除 `reused`；
  allow.json 走 `PI_SPAWN_ALLOW_FILE`/`PI_AUTO_AGENT_STATE` 优先级 + strict fail-closed 解析 + realpath cwd 比较。
- pump 瞬时/容量失败（`too_many_peer` / `too_many_live` / retryable）写 `queue_reason=spawn:<reason>@<epochMs>` 冷却 60s；冷却内跳过该任务且零写盘/零 event，到期重派，手工 claim 不受冷却影响。
- reservation claim 在 CLI 无 sessionId 时回填 `worker_session_id` 到 `lease.session_id`，保证同会话工具自动续租命中。
- 工具 `taskboard` 补 `config` action（改 board `max_parallel` / `enabled`，与 CLI 同源；缺省 `board` 取当前 cwd 派生板）。
- 初始测试 22 用例：并发 claim 唯一赢家（12 进程 / 9 进程锁冲突）、token/attempt 失效、租约回收、
  deps/环拒绝、资源锁容量与回滚、pump dry-run/reserve/spawn/失败/超时/配额/allow 解析/ledger 配额对拍、CLI 与 `run` 包装。
- 修复：独立 CLI `claim` 默认不再把短命 CLI 进程 `process.pid` 写进 `lease.pid`（改为 `NULL`，只按 TTL 回收，避免进程退出 5s 后被 `pid-gone` 误回收导致 `done` 报 invalid-token）；
  保留显式 `--pid` 覆盖（按该 pid 探活，`procStart` 仅 `pid=当前进程` 时取）；`taskboard run` 包装器显式传自身 pid(+`procStart`) 保持 pid 探活与自心跳；
  `core.claimTask` 区分 `pid===null`（不写 pid）与未提供（保持 `process.pid` 默认）；CLI `pid=null` 时 owner 回落非空 `"cli"`（`created_by`/事件 actor/`cancel --owner` 不再失效），非整数 `--pid` 不回落短命 pid。
- 测试增至 28 用例：新增 CLI `claim` 默认 `pid=NULL` 跨 5s 宽限不被 reap 且原 token 可 `done`、显式死 `--pid` 阴性控制仍被 reap、`run` 包装器记录存活 pid 且不被宽限回收、`run` 自心跳（ttl 3s 观察到 heartbeat_at > claimed_at）、`claimTask` pid 默认/`null` 语义、pump `too_many_peer`/`too_many_live` 冷却与零写盘零 event、`cancel --owner` 与坏 `--pid` 阴性控制。
