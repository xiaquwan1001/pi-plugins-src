# pi-context-readout

给 Pi coding agent 的**真实上下文读数**：一个 `context_usage` 工具、一个 `/context` 命令，以及到 40% / 60% / 80% 时**自动往上下文注入一条事实提示**（不催、不打断回合）。

![context](docs/demo.png)

*实机截图：pi 会话里 `/context` 的输出（已用/窗口/百分比/剩余 + 阈值 + 判读口径）。*

## 为什么

模型会凭感觉报告「我上下文快满了 / 只剩 1%」——本机实测出现过**自称超支、实际只用了 10%**（另有多例自称 1%、实际 17–27%）。写进 prompt 的阈值会被复述成焦虑性结论，进而让 agent 无谓缩减工作范围。所以这里的口径是：

- **prompt 里不写数字**（全局 `AGENTS.md` 只留一句「要数字就调 `context_usage`」）；
- 数字只从 `ctx.getContextUsage()` 现取（与 footer 同一个来源：最近一次 assistant usage + 尾部消息估算）；
- 过阈值时由插件**主动投一条事实通报**，正文只有数字 + 「这意味着什么」+「不是要求你停手」。

## 装上

```bash
# 本机按路径装（settings.json 的 packages）
../../pi-plugins/context-meter
# 或从 npm 装
npm:pi-context-readout     # 注意：`pi-context-meter` / `pi-context-usage` 两个包名已被别人占用，故取名 readout
```

装完 `/reload` 或开新会话生效。

## 用法

| 入口 | 作用 |
|---|---|
| 工具 `context_usage` | 已用 tokens / 窗口 / 百分比 / 剩余 + 判读 |
| 命令 `/context` | 同一组数字 + 已注入过的阈值 |
| 状态条 `ctx ≥40% ⚠` | **不重复当前百分比**（原生 footer 已有 `41%/1.0M`）：只在跨过阈值且未重新武装时占一段，其余/未知时清空 |
| 自动提示 | 40/60/80% 各一次（`deliverAs:"followUp"`，**不** `triggerTurn`） |

阈值语义（默认判读；可用 `PI_CONTEXT_READOUT_ADVICE` 改）：

| 阈值 | 判读 |
|---|---|
| < 40% | 余量充足，按原计划做整块工作 |
| ≥ 40% | 可以继续做，但开始准备交接（把手上的活做到可交接） |
| ≥ 60% | 优先收口当前这条线，别开新支线 |
| ≥ 80% | 立即收口或交接 |

**重新武装**：百分比掉回「已触发阈值 − 10」以下（压缩、切模型、`/new`）会清掉对应阈值，之后再爬上去会重新提示——一次会话不会只在第一次跨线时提示。

**未知读数**（`tokens === null`，刚压缩完还没有新的 LLM 响应）：如实说「未知」，不编数字、不注入。

## 自动提示长什么样

```
【上下文实测 41%（自动提示，阈值 40%）】41,000 / 100,000 tokens，剩 59,000 tokens（59% 可用）。
40% 是「开始准备交接」的提示线，**不是硬限**：还可以继续做，只是别新开一大片工作范围；把手上的活做到能交接的程度即可。
（要准确数字随时调 `context_usage`；这条是事实通报，不是要求你停手。）
```

### 改文案 / 关掉自动提示：`PI_CONTEXT_READOUT_ADVICE`

| 值 | 效果 |
|---|---|
| 未设 / 空 | 用内置三档文案（上一节那张表） |
| `off`（或 `0` / `false` / `no`） | **不自动注入**；`context_usage` 工具、`/context` 命令、状态条照旧 |
| JSON | 逐档覆盖，如 `{"40":"…","60":"…","80":"…"}`；没写的档继续用默认文案 |

```bash
# 只想改 80% 那句：
PI_CONTEXT_READOUT_ADVICE='{"80":"到 80% 了：先写交接说明，再换会话。"}' pi
export PI_CONTEXT_READOUT_ADVICE=off   # 完全不要自动提示
```

坏 JSON 按「未设」处理（退回默认文案）——一句写错的配置不该让提示静默消失。

## 开发

```bash
npm test        # node --test，22 例 fake-host 测试（含「不重复注入」「跨阈值只发最高」「压缩后重新武装」「advice=off 不注入」）
npm run check   # 直接 import TS，验证扩展默认导出
```

`test/harness.mjs` 是一个够用的假宿主：注册表、`getContextUsage`（可随时改 tokens/window）、`sendMessage` 记录、`ui.notify/setStatus` 捕获。

## 排障

```bash
# 真实宿主上的通路自证（PATHCHECK）：把阈值压到 1%，跑一次 print 模式
PI_CONTEXT_METER_THRESHOLDS=1 PI_CONTEXT_METER_DEBUG=/tmp/cm.log \
  pi -p --no-session "只回复两个字：收到" >/dev/null
cat /tmp/cm.log
# check known=true ... pct=1.3 fired=[]   ← 判定读到了真实数字
# inject ok threshold=1 pct=1.3           ← 注入成功
# check ... fired=[1]                     ← 第二次不再重复注入
```

`PI_CONTEXT_METER_THRESHOLDS`（如 `1,2`）覆盖默认阈值，`PI_CONTEXT_METER_DEBUG=<文件>` 记录每次判定与注入结果，
`PI_CONTEXT_READOUT_ADVICE=off` 关掉自动注入（用 JSON 则只改文案，见上）。

## 已知限制

- **窗口大小跟随 provider 配置**（`~/.pi/agent/models.json` 里 provider 声明的 `model.contextWindow`；本机池 dsf/dsf2/glm 声明 1,000,000、qwen 262,144）。插件**不持有任何窗口常量**：先用 `getContextUsage().contextWindow`，缺失/为 0 时退回 `ctx.model.contextWindow`。所以校准窗口只改 provider 那一处（改完 `/reload`），插件自动跟随；声明比上游实际宽松时它会跟着宽松，真实判据是上游返回 `ContextWindowExceededError`。
- 尾部估算（`trailingTokens` / `getContextUsage()` 的估算）是 pi 实现的，插件只转发；`tokens` 为 null 的窗口期只报未知。
- 阈值是**每会话**的，不做跨会话持久化（压缩后再爬升会重发，正是想要的）。
- 自动提示投递依赖宿主支持空闲态 `sendMessage`；宿主拒绝时降级成 TUI 通知，不影响 agent。
