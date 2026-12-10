# pi-auto × pi-agent-handoff 耦合审查（2026-12-10）

问题：交接（handoff）的**具体实现**散在 pi-auto 里，pi-auto 的职责本该只有「什么时候叫醒 / 排程」。
2026-12-10 早上那次静默失败（rpc 会话 `auto_switch handoff` 回「已接受」→ `/handoff-new` 拒收 `not-tui`）
就是这种耦合的直接产物：pi-auto 只能靠「命令表里有没有 `/handoff-new`」猜能力，靠「回读自己状态文件的
sessionId 有没有变」猜结果。

## 1. 现状清单（pi-auto 里与交接有关的东西）

| # | 内容 | 位置 | 行数 | 本质属于谁 |
|---|---|---|---|---|
| 1 | 触发判据：阈值 35%、stage 1/2、冷却 10 min、掉回 −5 重新武装 | `policy/handoff-policy.ts` | 63 | **pi-auto**（时序/提醒） |
| 2 | 提醒求值 + 文案（`handoffNudgeText` / `handoffNotifyText` / stage 升级） | `policy/reminder.ts`（handoff 段） | ~50/209 | **pi-auto** |
| 3 | 到线后「排 pending → settle 派发 → 轮询确认 → 重试一次 → unconfirmed 审计」 | `units/session/settle.ts`（handoff 段 `watchHandoff` 等） | 74/397 | **agent-handoff**（交棒的可靠性归实现方） |
| 4 | pending 状态机：`PendingHandoff`/`pendingSeq`/60 s 悬挂兜底/`renew-cancelled` | `units/session/runtime.ts` | 31/319 | **agent-handoff** |
| 5 | 通道判据：命令表探测 `handoffCommandAvailable()` + `handoffChannel(ctx.mode)` + `channelWarned` | `runtime.ts` 端口 / `policy/handoff-channel.ts` | 33 + 2 | **agent-handoff**（它才知道自己能不能做） |
| 6 | brief 合成：`repoFacts`（git log/status/待办指针）、`renewBrief`、`mechanicalBrief` | `policy/handoff-brief.ts` | 120 | **agent-handoff**（brief 格式/上限/归档都已在那） |
| 7 | 跨进程确认协议读侧：`last-handoff.json` 的 `{fromPid,fromSessionId,cwd,at}` 消费 | `units/session/start.ts` | 13/110 | **agent-handoff**（两侧字段本就「冻结」在它那边） |
| 8 | 显式交棒工具动作 `auto_switch handoff`（写 brief + 审计 `renew-requested`） | `units/session/switch.ts` | 20/205 | pi-auto 的 **tool UX**；实现应委派 |
| 9 | `WakeKind` 的 `handoff` + `deliverAs: "followUp"` | `kit/wake.ts` | 1 | **pi-auto**（投递） |
| 10 | 状态字段 `handoffStage/handoffPercent/handoffReminders/lastHandoffAt` | `kit/state.ts` | 4 | 看归属：stage/reminders 属 pi-auto；`lastHandoff*` 属 agent-handoff |
| 11 | 契约再导出 | `contract.ts` | 3 | 随 1/2/6 走 |

合计约 **350 行 / 11 处**的「交接实现」在 pi-auto，跨 6 个文件。

## 2. 为什么这不是「抽象洁癖」：四处具体脆弱缝

1. **字符串协议**：pi-auto 用 `pi.sendUserMessage("/handoff-new <brief>")` 派发，能力校验只能靠
   `pi.getCommands().some(c => c.name === "handoff-new")`，结果只能靠**轮询自己状态文件的 sessionId**。
   → 拒收（not-tui / debounce / same-session / brief 超限 / switch-cancelled）在派发那一刻**不会返回**，
   pi-auto 一律当成「可能成功」，15 s 后才判 unconfirmed 并叫醒重试。今天早上的空转就是这条缝。
2. **双状态机描述同一个操作**：pi-auto 的 `pendingHandoff`、agent-handoff 的 `pending`、
   `last-handoff.json`、会话文件的 sessionId —— 四个地方记同一件事，任意一处时序错位就出现
   「派发 → 拒收 → 重试 → 再拒收」或「以为换手其实没换」。
3. **brief 有两个生成器、两个归档点**：pi-auto 会拼 `mechanicalBrief`/`renewBrief`；agent-handoff 有自己的
   门槛（40 字符 – 32 KiB）、归档目录（`state/agent-handoff/briefs/`）与 kickoff 包装。今天那次拒收里
   brief 一度只在会话文本里、没归档（本次已补归档），根因就是「写 brief 的人」不是「验 brief 的人」。
4. **探测式能力判定**：命令表存在 ≠ 能换会话（rpc 就是反例），而「能换会话」这件事只有
   agent-handoff 自己（`ctx.mode` + 宿主契约）判断得准。

## 3. 目标边界（一句话）

> **pi-auto 拥有「何时」：到线判据、提醒文案、唤醒/排程。**
> **pi-agent-handoff 拥有「能不能 + 怎么做 + 结果」：能力、brief、门槛、pending、换手、确认、审计。**

判据：某段代码如果「换一个交接实现（如 hub 侧服务）就要重写」，它就不该在 pi-auto。

## 4. 目标接口草案（agent-handoff 导出，pi-auto 只调）

`pi-agent-handoff/src/handoff-api.ts`（新，纯逻辑 + 注入宿主能力，便于两边单测）：

```ts
export type HandoffCapability =
  | { available: true; mode: string; minBriefChars: number; maxBriefBytes: number; debounceRemainingMs: number }
  | { available: false; mode: string; reason: "not-tui" | "no-session-replacement" | "child-process" | "debounce" | "same-session"; retryAt?: number };

/** 同步能力查询：不再靠命令表/猜。 */
export function capability(ctx, opts?: { cwd?: string }): HandoffCapability;

/** 提交一次交棒：brief 由这里归档/限长，pending 与确认也在这里；返回「已接受」或「拒收原因」。 */
export function submit(ctx, input: { brief: string; goal?: string; kind: "renew" | "auto" }):
  | { ok: true; briefFile?: string }
  | { ok: false; reason: string; message: string };

/** 换手结果（跨进程也覆盖）：agent-handoff 在 session_start 自己消费 last-handoff.json 并广播。 */
export function onSettled(cb: (r: { swapped: boolean; fromSessionId: string; toSessionId: string }) => void): () => void;
```

pi-auto 侧只剩：`capability()` 决定「提醒 / 不提醒 / 直接失败」，`submit()` 替代
`sendUserMessage("/handoff-new …")`，其余（`PendingHandoff`、`watchHandoff`、`handoffRetries`、
`last-handoff.json` 读侧、`handoffCommandAvailable`、`handoffChannel`、`channelWarned`）全部删除。
`auto_switch({action:"handoff"})` 保留为 UX 外壳：`capability()` 不 ok 就当轮 `isError`（今天已实现），
ok 就 `submit()` 并把 `briefFile` 放进工具返回。

依赖方向：pi-auto **可以**依赖 agent-handoff 的 API，但必须「可选依赖」——`import()` 失败时退化成
今天的 `sendUserMessage` 字符串路径（并审计 `handoff-api-missing`）；不要让 pi-auto 因为没装交接插件就起不来。

## 5. 迁移计划（每步独立可回滚、可验收）

| 步骤 | 内容 | 验收 | 风险 |
|---|---|---|---|
| P1 | agent-handoff 出 `handoff-api.ts`（capability + submit，纯函数层先落，不改行为） | 两边单测覆盖 reason 全集（not-tui / debounce / same-session / too-short / too-large / child） | 低：只加不改 |
| P2 | pi-auto 改调 `submit()`，删除 `watchHandoff`/`handoffRetries`/`pendingHandoff`/`last-handoff` 读侧；审计 kind 名保持不变，改由 agent-handoff 写 | `renew-handoff-done/unconfirmed` 仍能出现；`PI_AUTO_HANDOFF_CONFIRM_MS` 语义迁过去 | 中：跨包一次切换，用「双写一期」过渡（两边都写、只读新） |
| P3 | brief 合成（`repoFacts`/`renewBrief`/`mechanicalBrief`）搬进 agent-handoff，pi-auto 传 `{done,todo,human}` 或 `kind:"auto"` 由对方采集 | brief 字节数/归档路径在 `briefs/` 一处可查；pi-auto 删 `handoff-brief.ts` | 中低：纯函数搬家，单测跟着搬 |
| P4 | （可选）到线判据也交给 agent-handoff 的 settle hook，pi-auto 只负责 wake 投递 | pi-auto 里 `grep -ci handoff` ≈ 只剩 `WakeKind` 与工具壳 | 低收益高扰动，**建议不做**：阈值/提醒是 pi-auto 的产品面 |

P2 之后 pi-auto 的交接实现面积：约 350 行 → **~40 行**（调用 + 文案 + 工具壳）。

## 6. 与 hub 的关系（下一件事）

`capability()` 的 `available:false` 里已经有 `reason`，hub 侧如果实现「建新会话 + 投 kickoff」的服务，
只需让 agent-handoff 在 `mode=rpc && PI_HUB=1` 时把 capability 报成 `available:true`（provider 换成 hub），
pi-auto 一行不用改。这也是「把实现搬走」的真正收益：**能力可以来自第二个 provider**。

## 7. 进度

- 2026-12-10：**P1 已落**（`pi-agent-handoff` 0.6.0，`pi-agent-handoff/handoff-api`：`capability()` / `submit()`，
  9 条用例，含「入口 reason 词表漂移闸」）。入口仍走原路径，pi-auto 未改。
  下一步是 P2（pi-auto 改调 API、删 `watchHandoff`/`handoffRetries`/`pendingHandoff`/`last-handoff` 读侧）。
