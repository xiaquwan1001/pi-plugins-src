---
name: astra-quality
description: free.pirten.com 训练端点（gpt-6.3-astra / gpt-6.2-sol）在 pi 里的高通过率规则与 78~80 轮自动交接（本土化 adapt：用 pi/pi-session-inject/pi-agent-handoff 替代 Codex CLI 的 AGENTS.md 规则）。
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

## 78~80 轮交接流程（pi 自动化）

`pi-astra-guard` 的触发线（任一命中，可通过 env 调）：助手/工具轮次 ≥78、工具调用 ≥78、上下文 ≥180,000 tokens。

触发后：
1. 插件注入用户消息要求立即收尾，并把最小改动做到可编译/可定位状态，禁止开启新大重构。
2. 在项目根目录创建或覆盖 `HANDOFF.md`，必须含 5 节：
   - 当前总目标与验收标准
   - 已完成改动清单（文件路径、关键符号与要点）
   - 已运行验证与真实结果（命令、通过项、失败原文摘要）
   - 未完成事项与下一步第一条指令（1~3 步）
   - 关键约束与已排雷结论
3. 写完 `HANDOFF.md` 后停止。插件会在 TUI 下自动调用自研 `pi-agent-handoff` 的 `/handoff-new`，新会话首句会指向 `HANDOFF.md`（“阅读 HANDOFF.md 继续执行”）。非 TUI 或没有 handoff 插件时改为提示用户手动新开会话，首句发送：`阅读 HANDOFF.md 继续执行`。
4. 新会话先完整读取 `HANDOFF.md` 与关键文件，再从「下一步第一条指令」继续，不要重复已完成改动。

## 常用命令

- `/astra-guard`：查看当前轮次/工具调用/阈值/续做次数/自动交接开关状态。
- `context_usage` 或 `/context`：看上下文占用 + 会话轮次（用户/助手/有效助手/工具调用）与判读。
- `/handoff-new <brief>`：手动交接；也可使用 `session_handoff` 工具。

## 环境变量（可选）

- `PI_ASTRA_GUARD_ENABLE=0`：关闭本插件
- `PI_ASTRA_GUARD_MODELS=gpt-6.3-astra,gpt-6.2-sol`：受控模型列表（支持结尾 `*`）
- `PI_ASTRA_GUARD_HANDOFF_ROUNDS` / `_HANDOFF_TOOL_CALLS` / `_HANDOFF_TOKENS`：交接阈值
- `PI_ASTRA_GUARD_MAX_CONTINUE`：短会话自动续做最大次数（默认 3）
- `PI_ASTRA_GUARD_AUTO_HANDOFF=0`：关闭自动 `/handoff-new`，只提醒用户
- `PI_ASTRA_GUARD_REDACT=0`：关闭密钥脱敏
- `PI_ASTRA_GUARD_DEDUPE_DISPATCH=0`：关闭重复派发拦截
