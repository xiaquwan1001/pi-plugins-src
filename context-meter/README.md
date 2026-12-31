# pi-context-readout

给 Pi coding agent 的**真实上下文读数**：一个 `context_usage` 工具、一个 `/context` 命令、一段底栏阈值标记。

`context_usage` 和 `/context` 共用两行读数，例如：

```text
上下文 41.3% · 185,000 / 448,000 tokens · 剩余 263,000 · ≥40%
user 2 · 助手 15（有效 14）· 工具拟调用 21（顶层 12 + 嵌套 9）
```

按未取整占比判断是否达到阈值，展示百分比才保留一位小数。仅显示已达到的最高阈值；没有嵌套记录时省略拆分。模型、时间和剩余百分比保留在工具的 `details`。

## 会话轮次统计（只报原始计数）

仅工具和命令读取分支，底栏刷新不遍历历史。分支读不到时显示累计未知（`details.turns: null`），空分支才计零。按本会话活跃分支计 user 角色消息、助手轮（有效轮排除 error/aborted）和工具调用；可识别的 fork 父历史不重复计入，完整上下文占用仍以 Pi 为准。派单、恢复首句和 sendUserMessage 可能是 user，插件 custom_message 不是。这些只是本地原始计数，不代表真人发言次数或上游判定。

工具和命令都显示工具拟调用合计（顶层 + 嵌套），不是成功次数。`details.turns.toolCalls` 仍是助手消息里的顶层调用数，`totalCalls` 仍是助手轮数加顶层调用数。新增 `nestedToolCalls` 只计外层工具结果的 `nestedCalls.calls` 记录（含失败，不重复计 `details.calls`），`allToolCalls` 是顶层与嵌套之和。尚未返回的批次或记录被截断时，只能统计已记录的部分。

**本包不定义也不显示任何训练会话规则**。Astra / Sol 的预算、底栏状态和交接提醒由 [Auto 模型策略](../pi-auto-unified/pi-auto/docs/model-policy.md) 管理。本包不注入消息；主会话到线提示由对应策略插件负责。前台子代理需显式加载扩展，工具白名单需放行 context_usage；runtimeAcknowledgedExtensions.ids 中的 pi-context-readout 只表示已注册。

## 只测量，不催办

上下文与 Pi 底栏同源：`ctx.getContextUsage()` 使用最近一次助手 usage 加尾部消息估算。本包不注入消息，不提供收口或交接建议；展示阈值不是 `pi-auto` 的交接线。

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
| 工具 `context_usage` | 已用 tokens / 窗口 / 百分比 / 剩余 + 最高已达阈值 + **会话轮次/工具调用原始计数** |
| 命令 `/context` | 同一组数字 + 阈值状态 + 轮次原始计数 |
| 状态条 | 上下文：`ctx ≥40% ⚠`（**不重复当前百分比**，读数掉回线下即消失）；不显示轮次/上限段 |

**未知读数**（`tokens === null`，刚压缩完还没有新的 LLM 响应）：如实说「未知」，不编数字，状态条清空。

**状态条无记忆**：标记按 `percent >= 阈值` 现算，没有「本会话已提示过」的集合；压缩/切模型把百分比打下去后标记自动消失。重画时机是 `session_start`、`agent_end`、以及每次工具/命令调用。

## 开发

```bash
npm test        # node --test，fake-host 测试
npm run check   # 直接 import TS，验证扩展默认导出
```

> **2026-12-16 入口收窄**：包根（`extensions/pi-context-readout.ts`）只保留插件 `default`；
> 阈值与文案 helper `THRESHOLDS` / `crossed` / `report` 收进内部模块 `src/readout.ts`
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
