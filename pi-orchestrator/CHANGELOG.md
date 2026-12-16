# CHANGELOG

## 0.2.0 — 2026-12-16

- spawn 来源继承（A-lite）：新增只读 `ownSource({sessionId, env})`（从 peer-agent 的 spawn ledger 反查本会话 source，
  env 兜底，缺失/坏件/未知值回落 `tool`）；`ops.mjs`、`extensions/pi-orchestrator.ts` 改传解析值；
  `dispatch.mjs` 去掉 `source="tool"` 隐式默认，漏传报 `invalid_input`（不可重试）。无人值守来源的编排派发不再绕过
  `pi-peer-agent` 的来源闸（无 allow.json 时 `auto` ⇒ `cwd_not_allowed`，归类不可重试）。
- 测试：新增 `test/source-provenance.test.mjs` 4 条（含坏件/未知值/漏传阴性控制 + peer-agent 行为对拍）；套件 31→35。

## 0.1.1 — 2026-12-16

- presence 判活改为心跳新 && `pidAlive`，且 `livePeersInCwd` 排除子代理归档会话（不再把死 pid 心跳件或子代理会话误占 `budget:peer_cwd`），缺字段/坏件忽略。
- spawn provider 查找改为结构化结果：`no-provider` / `version-mismatch:<got>:<want>` / `invalid-provider`，失配时显式失败、不再静默退 CLI。
- 测试：budget +2 用例（死 pid / 子代理归档 / 缺字段坏件，活 peer 用真实存活 pid 对照）；dispatch +version=2 失配阴性控制；套件 31/31。

## 0.1.0 — 2026-12-15

- 首个版本（M0）：goal/task 文件账本、状态机、attempt CAS 结果信封、预算槽位、mailbox/peer/subagent 派发封装、reaper/recover、`pi-orch` CLI 与 `delegate_goal`/`orch_plan`/`orch_tick`/`orch_submit_result`/`orch_status` 工具及 `/orch` 命令。
