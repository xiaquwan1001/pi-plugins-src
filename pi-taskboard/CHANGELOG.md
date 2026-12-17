# CHANGELOG

## 0.1.0 — 2026-12-17

- 首个版本（M0/M1）：SQLite 任务板（`<agentDir>/state/taskboard/board.db`），状态机
  `new/todo/reserved/doing/blocked/done/failed/cancelled`，deps 门、attempt/last_token fencing、
  lease + heartbeat/reap（TTL / 本机死 pid 宽限 / 跨 host 只按 TTL）、命名资源互斥锁（容量可配，随 lease 释放）。
- `taskboard` CLI（`--json` 单行；退出码 0/2/3/4）与单个 agent 工具 `taskboard` + `/board` 命令，无角色闸门。
- `taskboard pump --once`：无状态机械派发（reservation token → `pi-peer-agent --source auto`），
  成功/可重试失败/不可重试失败/超时四分支回滚，写 `queue_reason` 不丢任务。
- 测试 20 用例：并发 claim 唯一赢家（12 进程 / 9 进程锁冲突）、token/attempt 失效、租约回收、
  deps/环拒绝、资源锁容量与回滚、pump dry-run/reserve/spawn/失败/超时/配额、CLI 与 `run` 包装。
