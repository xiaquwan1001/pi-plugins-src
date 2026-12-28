# pi-astra-guard

free.pirten.com 训练/测试端点（默认 `gpt-6.3-astra`、`gpt-6.2-sol`）的 **pi 本土化守卫插件**：把站点给的 Codex/AGENTS.md 规则搬进 pi，并用本地插件事先兜住会扣通过率的坑。

策略只在当前模型或本会话助手历史命中受控模型时生效。默认线是本地参考值，不保证上游判定。计数取本会话活跃分支，排除可识别的 fork 父历史；user 角色还可能来自派单、恢复首句或其他扩展，不能据此确认真人发言次数。不要为了补数字创建会话或请求用户重复发言。上游因隐私/敏感内容拒答并断流会终止当前子代理/会话；父会话需 resume 续接，不能把被终止的子代理计作用户轮次。

## 交接与续做

- 助手 78 轮、工具调用 78 次或上下文 180,000 tokens 任一到线：在 `turn_end`（或最终结算前）追加一次可见的插件提醒，请模型**单独调用 `session_handoff({goal, brief, acceptance})`**。五节内容放进自包含 brief，不要求另写文件。仅此工具的实现方 [pi-agent-handoff](../pi-agent-handoff/README.md) 负责归档和派发（TUI 或可达的 Hub RPC）。
- 工具被拒绝或模型没提交时提示核查，不绕过拒绝再派命令；切换结果看交接插件审计，不以提示已注入为准。无活动工具或关闭自动交接：主会话提示手工交接，才用 `HANDOFF.md` 或直接回复。guard 不生成或覆盖项目文件。
- 短会话只缺用户发言时不续；有效助手或工具数不足时，主会话在 `agent_before_settle` 有界提示检查未完成工作。取消、错误、已交接、已有续轮或上次提醒后无进一步工具结果时不追发。提醒是 `custom_message`，不计入 user；用户引用提示原文不影响去重。
- 保留压缩取消、切走模型拦回、密钥脱敏与重复任务检查。超上限拦常规工具，不封死最后的交接出口。用 `/astra-guard` 核对实际配置和交接路径。

## pi-subagents：加载扩展与放行工具是两件事

按 [0.91 的子代理配置](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md#extension-loading)：本地前台（async:false）不加载环境扩展；后台默认加载，显式 extensions（含空数组）会关闭自动发现。继承 GPT 模型、上下文或 tools 不等于继承插件。外部 CLI 和远端不继承本机安装。

要让本地前后台都加载，按 `pi list` 找到两个实际入口，**追加**到用户 settings.json 已有数组，保留原有插件。示意（将 /ABS/agent 替换为实际绝对路径）：

```json
{
  "subagents": {
    "defaultSubagentOnlyExtensions": [
      "/ABS/agent/npm/node_modules/pi-context-readout/extensions/pi-context-readout.ts",
      "/ABS/agent/npm/node_modules/pi-astra-guard/extensions/pi-astra-guard.ts"
    ]
  }
}
```

- 角色或项目覆盖会替换默认列表；遵守 denyExtensions 等限制。显式 tools 角色（如 scout）还要在原名单加 `context_usage`，不要为此放宽其它权限。
- 运行结果的 `runtimeAcknowledgedExtensions.ids` 可核对两个插件的注册回执；不等于工具可调用或模型命中。inject 是随 guard 加载的库，不加到扩展列表。没有 meter 时 guard 仍独立计数。
- 子进程和 print/json（含前台同进程子代理）到线只回报，不自动追轮、不写共享文件、不发起换会话。需要后续任务时向父会话说明缺口；由父会话按真实需求续派。

## 隐私内容、上游拒答与断流

主会话或子代理碰到隐私/敏感内容时，上游网关可能直接拒绝响应并中断连接；该子代理/会话会终止，其结果不能算作完成，也不能拿来补“用户发言 ≥2 轮”（终止的子代理不是父会话里的 user 发言）。父会话若不 resume/续接，本会话就无法完成最低两轮要求；遇到这种情况应保留已完成证据，移除或脱敏敏感内容后由父会话继续真实需求。不要为了重试把同一段隐私内容再次发给多个 key/上游。

## 安装

```bash
pi install npm:pi-agent-handoff
pi install npm:pi-context-readout
pi install npm:pi-astra-guard
```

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
| `PI_ASTRA_GUARD_HANDOFF_TOKENS` | `180000` | 上下文 tokens交接阈值 |
| `PI_ASTRA_GUARD_MAX_ROUNDS` | `100` | 助手轮上限保护 |
| `PI_ASTRA_GUARD_MAX_TOOL_CALLS` | `100` | 工具调用上限保护（>100 拦新工具调用） |
| `PI_ASTRA_GUARD_MAX_CONTINUE` | `3` | 主会话自动续做最大次数，0 禁用 |
| `PI_ASTRA_GUARD_BLOCK_COMPACT` | `1` | `0` 不拦压缩 |
| `PI_ASTRA_GUARD_REDACT` | `1` | `0` 关闭密钥脱敏 |
| `PI_ASTRA_GUARD_DEDUPE_DISPATCH` | `1` | `0` 关闭重复派发拦截 |
| `PI_ASTRA_GUARD_AUTO_HANDOFF` | `1` | `0` 提示手动续接，不请求工具交接 |

## 与 `pi-context-readout` 的分工

- `pi-context-readout`（context-meter）：**只测不判**，`context_usage` / `/context` 提供上下文占用 + 会话轮次/工具调用**原始计数**；不持有任何 Astra 训练规则（无 100 轮上限、78 轮交接线、180K/250K 上下文判定，也不在底栏显示带 `/上限` 或 `⚠` 的轮次段）。
- 本包：**唯一策略与动作方**，管理受控模型的轮次/工具/上下文阈值、最短计入线、续做与交接提醒、底栏状态（`astra 轮 N/上限 工 M/上限 用 U ⚠ · 短`）、拦压缩/切模型、脱敏、重复派发拦截与自动交接。

## 开发

```bash
npm test        # 纯判据与 fake-host 回归
npm run check   # 直接 import TS 冒烟
npm run typecheck
```
