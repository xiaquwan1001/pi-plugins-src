# CHANGELOG

## 0.1.1 — 2026-12-16

- presence 判活改为心跳新 && `pidAlive`，且 `livePeersInCwd` 排除子代理归档会话（不再把死 pid 心跳件或子代理会话误占 `budget:peer_cwd`），缺字段/坏件忽略。
- spawn provider 查找改为结构化结果：`no-provider` / `version-mismatch:<got>:<want>` / `invalid-provider`，失配时显式失败、不再静默退 CLI。
- 测试：budget +2 用例（死 pid / 子代理归档 / 缺字段坏件，活 peer 用真实存活 pid 对照）；dispatch +version=2 失配阴性控制；套件 31/31。

## 0.1.0 — 2026-12-15

- 首个版本（M0）：goal/task 文件账本、状态机、attempt CAS 结果信封、预算槽位、mailbox/peer/subagent 派发封装、reaper/recover、`pi-orch` CLI 与 `delegate_goal`/`orch_plan`/`orch_tick`/`orch_submit_result`/`orch_status` 工具及 `/orch` 命令。
