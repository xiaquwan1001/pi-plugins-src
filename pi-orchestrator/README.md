# pi-orchestrator

> **已退役（2026-12-17）**：由 `pi-taskboard` 替代，本目录仅保留为只读源码归档（不参与 workspace / catalog / CI / 活跃注册面 / 状态根登记，勿再安装）。

薄编排插件：主会话只下发 goal 包并保留指针；编排 peer 把目标拆成任务 DAG、按预算并行派发（同仓 `subagent`、跨仓 `spawn_peer_session`/mailbox）、校验结果并把 ≤12 行 digest 回传主会话。

- 状态根：`<agentDir>/state/orchestrator/**`（本包唯一写者）。
- 工具：`delegate_goal`、`orch_plan`、`orch_tick`、`orch_submit_result`、`orch_status`；命令 `/orch`。
- CLI：`pi-orch goal|plan|task|result|digest|tick|recover|status`，`--json` 单行输出，退出码 `0/2/3/4`。
- 不重造通道：投递走 `mailbox-send`，peer 拉起走 `pi-peer-agent` provider/CLI，同仓并行走 `subagent` 批量 `tasks[]`。

测试/排障用 env：`PI_ORCH_MAILBOX_BIN`、`PI_ORCH_PEER_AGENT_BIN` 可指向桩脚本；未设时走 PATH。
