# pi-context-readout

给 Pi coding agent 的**真实上下文读数**：一个 `context_usage` 工具、一个 `/context` 命令、一段底栏阈值标记。

![context](docs/demo.png)

*实机截图：pi 会话里 `/context` 的输出（已用/窗口/百分比/剩余 + 阈值 + 判读口径）。*

## 会话轮次统计（只报原始计数）

按本会话活跃分支计 user 角色消息、助手轮（有效轮排除 error/aborted）和工具调用；可识别的 fork 父历史不重复计入，完整上下文占用仍以 Pi 为准。派单、恢复首句和 sendUserMessage 可能是 user，插件 custom_message 不是。这些只是本地原始计数，不代表真人发言次数或上游判定。

工具和命令都显示工具拟调用合计（顶层 + 嵌套），不是成功次数。`details.turns.toolCalls` 仍是助手消息里的顶层调用数，`totalCalls` 仍是助手轮数加顶层调用数。新增 `nestedToolCalls` 只计外层工具结果的 `nestedCalls.calls` 记录（含失败，不重复计 `details.calls`），`allToolCalls` 是顶层与嵌套之和。尚未返回的批次或记录被截断时，只能统计已记录的部分。

**本包不定义也不显示任何训练会话规则**。Astra / Sol 的预算、底栏状态和交接提醒由 [Auto 模型策略](../pi-auto-unified/pi-auto/docs/model-policy.md) 管理。本包不注入消息；主会话到线提示由对应策略插件负责。前台子代理需显式加载扩展，工具白名单需放行 context_usage；runtimeAcknowledgedExtensions.ids 中的 pi-context-readout 只表示已注册。

## 为什么

模型会凭感觉报告「我上下文快满了 / 只剩 1%」——实测样本里出现过**自称超支、实际只用了一成**（也有自称 1%、实际两三成的例子）。写进 prompt 的阈值会被复述成焦虑性结论，进而让 agent 无谓缩减工作范围。所以这里的口径是：

- **prompt 里不写数字、也不写训话**：工具自带的那点提示面（只剩 `description`；`promptSnippet` / `promptGuidelines` 已剥离）只说工具用途（实测上下文占用），不含任何阈值百分比，也不含「别自估 / 不许凭感觉」这类反向禁令（正向、一句话）；也不要求你在 `AGENTS.md` 里登记；要数字就调 `context_usage`（或 `/context`）；
- 数字只从 `ctx.getContextUsage()` 现取（与 footer 同一个来源：最近一次 assistant usage + 尾部消息估算）；
- **只测不催**：本包不往上下文注入任何消息，也不定义「该收工了」的时间点。

## 只测不催：催办归 `pi-auto`

本包曾经在 40/60/80% 各自动注入一条提示，而 `pi-auto` 在同一条交接线（默认 35%）
递唯一一条可操作提醒。无人值守会话会**同时**收到两套阈值、两套口径 —— 模型读到互相矛盾的建议。

现在分工是：

| 谁 | 负责 |
|---|---|
| 本包 | **测**：`context_usage` 工具、`/context` 命令、底栏「已过哪条阈值」标记 |
| `pi-auto` | **催**：到了交接线递一条可操作提醒（35% 默认，可用 `PI_AUTO_HANDOFF_AT` 调） |

所以「数字」由本包给，「该不该收口/交接」由 `pi-auto` 的交接线给；本包的四档判读只是**对数字的中性解释**，
不构成行动要求。

## 装上

```bash
pi install npm:pi-context-readout
# 或让 ~/.pi/agent/settings.json 的 packages 指向本目录（绝对路径）
```

包名说明：`pi-context-meter` / `pi-context-usage` 已被别人占用在 npm 上，故取名 `readout`。

装完 `/reload` 或开新会话生效。

## 用法

| 入口 | 作用 |
|---|---|
| 工具 `context_usage` | 已用 tokens / 窗口 / 百分比 / 剩余 + 阈值判读 + **会话轮次/工具调用原始计数** |
| 命令 `/context` | 同一组数字 + 阈值状态 + 轮次原始计数 |
| 状态条 | 上下文：`ctx ≥40% ⚠`（**不重复当前百分比**，读数掉回线下即消失）；不显示轮次/上限段 |

阈值语义（中性判读，不是行动指令）：

| 阈值 | 判读 |
|---|---|
| < 40% | 余量充足，按原计划做整块工作 |
| ≥ 40% | 可以继续做，但开始准备交接（把手上的活做到可交接） |
| ≥ 60% | 优先收口当前这条线，别开新支线 |
| ≥ 80% | 立即收口或交接 |

**未知读数**（`tokens === null`，刚压缩完还没有新的 LLM 响应）：如实说「未知」，不编数字，状态条清空。

**状态条无记忆**：标记按 `percent >= 阈值` 现算，没有「本会话已提示过」的集合；压缩/切模型把百分比打下去后标记自动消失。重画时机是 `session_start`、`agent_end`、以及每次工具/命令调用。

## 开发

```bash
npm test        # node --test，fake-host 测试
npm run check   # 直接 import TS，验证扩展默认导出
```

> **2026-12-16 入口收窄**：包根（`extensions/pi-context-readout.ts`）只保留插件 `default`；
> 阈值与文案 helper `THRESHOLDS` / `crossed` / `verdict` / `report` 收进内部模块 `src/readout.ts`
> （本仓用例直接 import）。它们不是对外契约；要对外先登记消费方并抬 minor。

`test/harness.mjs` 是一个够用的假宿主：注册表、`getContextUsage`（可随时改 tokens/window）、`ui.notify/setStatus` 捕获；
它的 `sendMessage` 故意抛错 —— 任何「又偷偷注入一条消息」的改动都会让测试红。

## 环境变量

| 变量 | 默认 | 关掉 / 改法 |
|---|---|---|
| `PI_CONTEXT_METER_THRESHOLDS` | `40,60,80` | 逗号分隔的百分比，现取现排升序（如 `1,2` 做冒烟测试）；**删掉变量或置空** = 回默认阈值。`<=0` / `>100` / 非数字的项直接丢弃，全丢光也回默认 |

它同时作用于 `/context`、`context_usage` 的正文/阈值标记与底栏状态段。

## 排障

```bash
# 真实宿主上的通路自证（PATHCHECK）：把阈值压到 1%，跑一次 print 模式
PI_CONTEXT_METER_THRESHOLDS=1 pi -p --no-session "/context" >/dev/null
```

`PI_CONTEXT_METER_THRESHOLDS`（默认 `40,60,80`，见上「环境变量」）压到 `1` 就是这条自证：阈值不再是 40，底栏和正文都该标记已过。

## 已知限制

- **窗口大小跟随 provider 配置**（`~/.pi/agent/models.json` 里 provider 声明的 `model.contextWindow`；不同模型/套餐差别很大，`262,144` 与 `1,000,000` 两档都常见）。插件**不持有任何窗口常量**：先用 `getContextUsage().contextWindow`，缺失/为 0 时退回 `ctx.model.contextWindow`。所以校准窗口只改 provider 那一处（改完 `/reload`），插件自动跟随；声明比上游实际宽松时它会跟着宽松，真实判据是上游返回 `ContextWindowExceededError`。
- 尾部估算（`trailingTokens` / `getContextUsage()` 的估算）是 pi 实现的，插件只转发；`tokens` 为 null 的窗口期只报未知。
- 底栏段只在 `session_start`、`agent_end`、工具/命令调用时重画：管线外的盘上变化（别的进程写会话文件）不会实时反映。
