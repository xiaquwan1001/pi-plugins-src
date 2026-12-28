---
name: astra-quality
description: GPT Astra / Sol 会话的本地轮次、子代理边界与 session_handoff 工具交接。
---

# Astra 训练会话守则（pi 本土化版）

适用于当前会话使用 `gpt-6.3-astra` 或 `gpt-6.2-sol`（本地网关 `pirten` 上游）时。`pi-astra-guard` 会自动执行大部分检查；本 skill 说明口径与手动动作。

## 6 条硬规则（pi 版）

1. **同一会话完成真实端到端任务**：从改代码到跑测试/验证。至少 2 轮用户对话、有效助手 ≥15 轮、含工具调用与代码修改/测试；单会话工具/助手调用不要超过 100。短活并入主会话，不要单独开短会话，也不要机械重复提问凑轮数。
2. **多 Agent 不重复派发**：并行时每个会话负责独立模块，范围互不重叠。同一任务/相同提示词不要重复发给多个会话或子代理；重复任务不计通过奖励。`pi-astra-guard` 会拦截同会话内重复的 `subagent` / `spawn_peer_session` 任务。
3. **不压缩上下文，不中途换模型**：不要 `/compact`，也不要让自动压缩发生。同一会话不要切到非本站模型继续开发。`pi-astra-guard` 会取消压缩并拦回被切走的模型。pi 的 `context_usage` / `/context` 现报上下文与轮次/工具调用统计。
4. **用规则允许的客户端与协议**：本机用 pi（经 `pool-gate` 转发到 `pirten` 的 `/v1/responses`，User-Agent 为 pi 版本）；不要裸脚本刷量。pi 侧禁止强行开启压缩；不要用 `/fork`/`/clone` 把同一工作复制成多个会话重复跑。
5. **保护密钥、凭据和私有代码**：提示词、命令输出、日志、测试和 `HANDOFF.md` 中严禁出现真实 API Key、Token、PEM 私钥、密码或客户保密资料。`pi-astra-guard` 会脱敏 `tool_result` 和发往上游的请求（含本机 pool-signal keys 配置与 pi agentDir auth 文件里的真实值）；但仍不要主动读取/打印凭据文件。
6. **提前交接，别误点撤回**：接近 78~80 轮或上下文 180K~200K tokens 时写 `HANDOFF.md` 并交接新会话。在「我的质量」页，撤回标有「不重复计奖」的合格会话不影响通过率；撤回其他已通过或待定会话会记为未通过并拉低通过率。

## 派单与计数

- user 是本地消息角色，不证明真人次数；派单、插件注入和 fork 父历史不代表本会话新增的用户发言。只缺用户反馈时等真实需求，不凑轮数。
- 前台子代理默认不继承环境扩展，后台默认加载；工具白名单仍生效。有 context_usage 才调用，插件回执不保证工具已放行。子代理按原读写和输出约定回报证据、阻塞和下一步，不写共享交接文件，不代父会话换手。
- 主会话或子代理碰到隐私/敏感内容时，上游网关会拒绝响应并可能中断连接，该子代理/会话终止。终止的子代理不算完成任务，也不能充当父会话的 user 轮次；若父会话不 resume/续接，就无法达到“用户发言 ≥2 轮”的要求。应避免主动读取/粘贴隐私内容；已触发时不要原样重试同一敏感内容，先移除或脱敏，再由父会话续接真实任务。

## 交接流程（主会话）

助手 78 轮、工具调用 78 次或上下文 180,000 tokens 任一到线（以 /astra-guard 配置为准）：

1. 把进行中的最小改动收尾到可编译/可定位状态，不开大重构。
2. 自动交接开启且工具可用时，**单独调用** `session_handoff({goal, brief, acceptance})`，不与其他工具并行。goal 一句话；acceptance 给出命令和预期结果。brief 包含五节：目标与验收、已完成改动（绝对路径和符号）、真实验证和失败摘要、未完成与下一步、约束和已排雷结论。新会话看不到原对话。
3. 成功后停止。交接插件归档 brief 并派发，新会话先读指针指向的 brief。不要另写文件、再发命令或重复调用。失败时报告真实原因和已归档路径或完整交接内容，不声称已切换。
4. 关闭自动交接或无工具时，才用项目根 HANDOFF.md（无写权限直接回复五节内容）并请用户手动续接。

## 常用命令

- `/astra-guard`：查看当前轮次/工具调用/阈值/续做次数/自动交接开关状态。
- `context_usage` 或 `/context`：看上下文占用 + 会话轮次（用户/助手/有效助手/工具调用）原始计数；Astra 阈值判读以 `/astra-guard` 与底栏 `astra 轮…` 为准。
- `/handoff-new <brief>`：手动交接；也可使用 `session_handoff` 工具。

## 环境变量（可选）

- `PI_ASTRA_GUARD_ENABLE=0`：关闭本插件
- `PI_ASTRA_GUARD_MODELS=gpt-6.3-astra,gpt-6.2-sol`：受控模型列表（支持结尾 `*`）
- `PI_ASTRA_GUARD_HANDOFF_ROUNDS` / `_HANDOFF_TOOL_CALLS` / `_HANDOFF_TOKENS`：交接阈值
- `PI_ASTRA_GUARD_MAX_CONTINUE`：主会话自动续做最大次数（默认 3，0 关闭）
- `PI_ASTRA_GUARD_AUTO_HANDOFF=0`：关闭自动 `/handoff-new`，只提醒用户
- `PI_ASTRA_GUARD_REDACT=0`：关闭密钥脱敏
- `PI_ASTRA_GUARD_DEDUPE_DISPATCH=0`：关闭重复派发拦截
