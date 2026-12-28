# pi-astra-guard

free.pirten.com 训练/测试端点（默认 `gpt-6.3-astra`、`gpt-6.2-sol`）的 **pi 本土化守卫插件**：把站点给的 Codex/AGENTS.md 规则搬进 pi，并用本地插件事先兜住会扣通过率的坑。

只对受控模型会话生效，其它模型（deepseek-flash 等）完全不受影响。

## 它做什么

| 站点规则 | pi 本土化实现 |
|---|---|
| 每会话 ≥2 轮用户对话 | 会话未达最低线时，允许用 `pi-session-inject` 注入真实用户消息续做；一次续做同时把用户轮补到 ≥2 |
| 有效助手 ≥15 轮、含工具调用/修改/测试 | `agent_settled` 检查有效助手轮/工具调用；未达线时注入“继续完成真实任务（改代码/跑测试/验证），不要机械重复凑轮数”，最多 `maxAutoContinue` 次（默认 3），用户 Esc 取消（aborted）不续 |
| 单会话不超过 100 次调用 | 助手轮或工具调用达 78 触发交接；工具调用超 100 时 `tool_call` 硬拦并催交接 |
| 78~80 轮或 180K~200K tokens 提前交接 | 达阈值时先在 `turn_end` 注入（steer）写 `HANDOFF.md`（5 节固定模板）的指令；`agent_settled` 时自动调用自研 `pi-agent-handoff` 的 `/handoff-new` 开新会话（brief 指向项目根 `HANDOFF.md`）。模型没写时插件兜底生成最小 `HANDOFF.md` |
| 不压缩上下文 | 受控模型会话在 `session_before_compact` 直接 cancel（手动与自动压缩都拦），并提醒一次 |
| 不中途换模型 | `model_select` 发现已有受控模型历史又切走时，切回 previousModel 并提醒 |
| 保护密钥/凭据 | `tool_result` 与 `before_provider_request` 脱敏：`sk-…`、Bearer、PEM、GitHub/AWS token 模式，以及本机 pool-signal 配置与 pi agentDir 下 auth.json 的真实值；命中替换为 `[REDACTED]` |
| 多 Agent 不重复派发 | 同会话内 `subagent` / `spawn_peer_session` 的相同任务文本（规范化空白/大小写）拦截 |
| 让模型知道规则 | `before_agent_start` 给受控模型加稳定 system prompt 小节 `astra_guard`（内容不变，不破坏缓存）；包内附 `astra-quality` skill（含 6 条规则与交接模板） |

另外注册 `/astra-guard` 命令查看当前轮次/工具调用/阈值/续做次数/自动交接开关状态；底栏状态键 `pi-astra-guard` 显示 `astra 轮 a/100 工 t/100 用 u`。

## 安装

```bash
pi install npm:pi-astra-guard
# 本地检出：把 ~/.pi/agent/settings.json 的 packages 指向本目录绝对路径
```

依赖（随包安装）：`pi-session-jsonl`（轮次计数原语）、`pi-session-inject`（用户消息注入）。
自动交接要求已安装 `pi-agent-handoff`（提供 `/handoff-new` 命令），且会话在 TUI 模式下；否则降级为提醒用户手动开新会话并发送 `阅读 HANDOFF.md 继续执行`。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_ASTRA_GUARD_ENABLE` | `1` | `0` 关闭整个插件 |
| `PI_ASTRA_GUARD_MODELS` | `gpt-6.3-astra,gpt-6.2-sol` | 受控模型 id 列表，支持结尾 `*` 通配 |
| `PI_ASTRA_GUARD_MIN_USER_TURNS` | `2` | 最低用户轮 |
| `PI_ASTRA_GUARD_MIN_ASSISTANT_TURNS` | `15` | 最低有效助手轮 |
| `PI_ASTRA_GUARD_MIN_TOOL_CALLS` | `1` | 最低工具调用 |
| `PI_ASTRA_GUARD_HANDOFF_ROUNDS` | `78` | 助手轮交接阈值 |
| `PI_ASTRA_GUARD_HANDOFF_TOOL_CALLS` | `78` | 工具调用交接阈值 |
| `PI_ASTRA_GUARD_HANDOFF_TOKENS` | `180000` | 上下文字符估算交接阈值 |
| `PI_ASTRA_GUARD_MAX_ROUNDS` | `100` | 助手轮上限保护 |
| `PI_ASTRA_GUARD_MAX_TOOL_CALLS` | `100` | 工具调用上限保护（>100 拦新工具调用） |
| `PI_ASTRA_GUARD_MAX_CONTINUE` | `3` | 短会话自动续做最大次数 |
| `PI_ASTRA_GUARD_BLOCK_COMPACT` | `1` | `0` 不拦压缩 |
| `PI_ASTRA_GUARD_REDACT` | `1` | `0` 关闭密钥脱敏 |
| `PI_ASTRA_GUARD_DEDUPE_DISPATCH` | `1` | `0` 关闭重复派发拦截 |
| `PI_ASTRA_GUARD_AUTO_HANDOFF` | `1` | `0` 只提醒用户手动新开会话，不自动调 `/handoff-new` |

## 与 `pi-context-readout` 的分工

- `pi-context-readout`（context-meter）：**只测不催**，`context_usage` / `/context` / 底栏提供上下文占用 + 会话轮次（用户/有效助手/工具调用）与阈值判读。
- 本包：**策略与动作**，负责注入、拦压缩/切模型、脱敏、自动交接。

## 开发

```bash
npm test        # node --test，17 例（纯判据 9 + fake-host 扩展 8）
npm run check   # 直接 import TS 冒烟
npm run typecheck
```
