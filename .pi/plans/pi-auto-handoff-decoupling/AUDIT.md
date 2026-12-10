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

- 2026-12-10（同日续）：**P2 + P3 已完成**。
  - `pi-agent-handoff` 0.7.0：新增 `src/provider.ts`（全局符号上的 `capability`/`submit`，含 brief 合成、
    归档、pending、悬挂兜底、审计）与 `src/brief-compose.ts`（从 pi-auto 搬来的 `repoFacts`/`renewBrief`/
    `mechanicalBrief`），入口改调 provider；新增 `test/provider.test.mjs`（8 条）。
  - `pi-auto` 3.0.0：删 `policy/handoff-brief.ts`、`policy/handoff-channel.ts`、`pendingHandoff`/
    `armPendingTimeout`/`watchHandoff`/`handoffRetries`/`last-handoff.json` 读侧/命令表探测；
    新增 `units/session/handoff-bridge.ts`（结构性 type + `capability`/`submit` 包装 + 触发面审计）。
    审计 kind 从 `renew-handoff-*` 改为 `handoff-submitted`/`handoff-refused`/`handoff-auto-submitted`/
    `handoff-skip`，删 `PI_AUTO_HANDOFF_CONFIRM_MS` / `PI_AUTO_HANDOFF_PENDING_MS`。
  - 改完的交接实现面积：pi-auto 里交接专用实现 ≈ 0 行（只剩 `handoff-bridge.ts` 的结构声明 + 工具壳 +
    到线判据）；P4（阈值判据也搬走）按计划**不做**。
  - 验证：两个包 `npm run validate`（pi-auto 98 用例、handoff 108 用例）+ `tsc` 全绿；docs-health 0 FAIL。
- 下一步（外部依赖）：hub 侧 `GET/POST /v1/handoff`（v0.23.x，未 tag）+ 窄令牌 `PI_HUB_TOKEN`。
  接线点已经明确：`provider.capability` 在 `PI_HUB=1 && mode!=="tui"` 时问 hub，`submit` 发 POST；
  只改 `pi-agent-handoff/src/provider.ts` 的一处分支，pi-auto 一行不用动。

- 2026-12-10（hub v0.23.0 发布后）：**hub provider 已接上**（`pi-agent-handoff` 0.8.0，提交 `4a33157`）。
  `src/hub-provider.ts` 做客户端（`GET/POST /v1/handoff`），provider 在 `PI_HUB=1` 且非 TUI 时把
  capability 翻成 `{provider:"hub",mode:"rpc"}`（探活缓存 60 s），submit 走 POST（`stopOld:true`，原子，无 pending）。
  隔离实例实测：无令牌 401 / 带令牌 200，字段与契约逐字一致；老 hub（无路由）仍报 `not-tui` + brief 归档。
  剩余是环境/外部项：① 生产 hub（pid 2296，昨日启动）需 `pi-hub restart` 才加载 `/v1/handoff`；
  ② 请 hub 在 spawn env 注入 `PI_HUB_URL`（当前兜底读 `~/.config/pi-hub/listen.json`，一次性
  `serve --port N` 不写该文件，非 6768 实例会找不到端点 → 安静退回 not-tui）。
- 2026-12-10：顺手修了 `pi-mailbox` 的 `-C` 同 cwd 多会话歧义（0.8.2，提交 `76126a3`，命中多会话 ⇒ exit 3）。

- 2026-12-10（收口核查）：**§7 的两条「外部依赖」都已关闭**，并且这次核查抓到一个假绿。
  - ① 生产 hub（pid 1833689，10:18 重启）已带路由：`GET /v1/handoff` 用主令牌 ⇒
    `{"available":true,"provider":"hub","mode":"rpc","minBriefChars":40,"maxBriefBytes":32768}`（无令牌 401，不是 404）。
  - ② `PI_HUB_URL` 注入已生效：hub spawn 的两个 pi 子进程 env 实测都有
    `PI_HUB=1` / `PI_HUB_URL=http://127.0.0.1:6768` / 各自的窄令牌 `PI_HUB_TOKEN`；用 8071 的窄令牌跑
    `hubCapability` ⇒ `{available:true, provider:"hub", mode:"rpc", …}`（`tokenSource=PI_HUB_TOKEN`）。
  - **假绿**：`pi-agent-handoff` 的 `hubSubmit` 只读扁平 `{code,message}`，真 hub 回嵌套 `{error:{message,code}}`
    ⇒ `from_not_found`/`brief_too_short`/`old_busy` 全退化成 `http-4xx`（精确 reason 与 `retryable` 都丢），
    而假服务器夹具写的也是扁平形状，所以 5 条用例全绿。真 hub 负向实测（404 `from_not_found` / 400
    `brief_too_short`）才暴露。
  - 修：`hubSubmit` 两种信封都认（0.8.1）；夹具改真形状 + 补扁平兼容；新增 `test/hub-live.test.mjs`
    （`PI_HUB_LIVE=1` 才跑，默认 SKIP，只做负向，不 spawn/abort 会话）。阴性控制：去掉修复 ⇒
    `brief-too-short` 实测变 `http-400`，用例必红。
  - 读数：`npm run validate` 114 用例（1 SKIP）/ `tsc` 绿；live 用例带真令牌 1/1 绿。
