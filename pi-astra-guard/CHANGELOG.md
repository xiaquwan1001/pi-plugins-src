# Changelog

## 0.5.0 — 兼容入口

- 只转发到 `pi-auto-unattended/model-policy`。模型策略、技能和守卫测试迁入 Auto；纯判据由 `pi-auto-core/model-policy` 提供。见 [迁移说明](README.md)。

## 0.4.0 — 2026-12-28

- 检查输入、工具结果、活动历史和请求副本；隔离高置信风险，保留可用文字和非受控模型的合法图片。识别网关终因，不自动重放、摘要或改写原会话。
- 分支切换前检查工具边界；增加可选子代理必载注册，区分加载回执和受控请求实际命中。无回执不假定受保护。
- 100 轮和工具硬线含等号，计入拟执行的并行工具；预留阶段报告预算。仅有未完成证据且有预算时有界续做，与 pi-auto 协调。
- 传输层准入仍需在网关显式启用。详见 [配置与恢复步骤](README.md)。

## 0.3.0 — 接管受控模型底栏状态

- 底栏 `astra 轮 N/100 工 M/100 用 U ⚠ · 短` 完全由本包管理（仅受控模型会话显示；非受控模型清空）。`formatGuardStatus` 接收配置，上限数字按 `maxAssistantTurns` / `maxToolCalls` 显示，不再写死 100。
- 与 `pi-context-readout` 的分工收紧：context-meter 只报上下文/轮次原始读数，不再携带 100 轮上限、78 轮交接线、最低计入线等训练规则；`context_usage` 的原始计数仍可供本包/用户参考，`/astra-guard` 与底栏状态给出训练阈值判读。

## 0.2.1

- 文档：补充隐私/敏感内容触发上游拒答断流说明——子代理/会话会终止，不能计作父会话 user 轮次；父会话需 resume 续接，重试前先移除或脱敏敏感内容。

## 0.2.0

- 主会话到线提示单独调用 session_handoff；子会话只回报。边界草稿与 user 分离；排除 fork 父历史。

## 0.1.0 — 2026-12-28

- 首发：free.pirten.com 训练/测试模型（默认 `gpt-6.3-astra`、`gpt-6.2-sol`）的 pi 本土化守卫扩展：
  - 短会话续做：`agent_settled` 时未达最低计入线（用户 ≥2 轮 / 有效助手 ≥15 轮 / 工具调用 ≥1）用 `pi-session-inject` 注入真实用户消息要求继续真实编码验证（最多 `maxAutoContinue` 次，aborted 不续）。
  - 78~80 轮 / 工具调用 78 次 / 上下文 180K tokens 交接：注入写 `HANDOFF.md`（5 节）指令；随后在 TUI 下自动调用自研 `pi-agent-handoff` 的 `/handoff-new` 换新会话（brief 指向项目根 `HANDOFF.md`）；模型未写入时兜底生成最小 `HANDOFF.md`。
  - 禁止压缩（`session_before_compact` → cancel）、拦截中途切走受控模型、工具调用超 100 上限保护。
  - `tool_result` 与 `before_provider_request` 脱敏密钥（`sk-`/Bearer/PEM/GitHub/AWS 模式 + 本机 `keys.json`/`auth.json` 真实值）。
  - 同会话重复 `subagent` / `spawn_peer_session` 任务拦截。
  - 稳定 system prompt 小节（缓存友好）+ `/astra-guard` 状态命令 + `astra-quality` skill（pi 版 6 条规则与 HANDOFF.md 模板）。
