# pi-agent-handoff

[![npm](https://img.shields.io/npm/v/pi-agent-handoff?color=blue)](https://www.npmjs.com/package/pi-agent-handoff)
[![ci](https://github.com/xiaquwan1001/pi-plugins-src/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaquwan1001/pi-plugins-src/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/pi-agent-handoff)](LICENSE)

Agent-initiated session handoff for the [Pi coding agent](https://github.com/earendil-works/pi): the
agent writes a self-contained brief, a `/new`-equivalent session swap happens by itself, and the
replacement session starts from that brief — by default as a **pointer to the file it was written to**
(`kickoffMode:"pointer"`), not as a wall of pre-chewed to-dos in its first message.

![handoff](docs/demo.png)

*实机截图：交接完成后新会话的第一条消息是上一个会话发来的 kickoff（0.10.x 的形状 —— brief 全文）。
0.11.0 起默认只给 brief 的落盘路径（`kickoffMode:"full"` 恢复这个形状）。*

```bash
pi install npm:pi-agent-handoff
```

Then the agent can call `session_handoff` (or you can type `/handoff-new <brief>`).
Hub-managed RPC sessions require **pi-hub 0.87.0 or newer**. Local TUI handoffs do not require a hub.

---

- [Why](#why)
- [What it does](#what-it-does)
- [Configuration](#configuration)
- [Optional integration: `pi-subagents`](#the-pi-subagents-bridge)
- [Security and limits](#security-and-limits)
- [排障（失败看哪里）](#排障失败看哪里)
- [Development](#development)

## 只读契约出口 `pi-agent-handoff/contract`

纯 Node（零宿主 import）：交接审计（`<agentDir>/state/agent-handoff/audit.log` 及 `audit.log.<数字>` 轮转）只作为**历史轨迹**读取，
不是当前认领，也不是任务状态机：成功的 `dispatch`/`swapped` 只说明当时从哪份 brief / goal 接手，不推断完成、失效或承接会话仍持有工作。

- `readHandoffDeparture({ sessionId, cwd, since }, { env, now })`：查原工作区从 `since`（ISO 时间）至观察时刻的交出记录，返回 `{ fromSessionId, toSessionId, event, at }` 或 `null`。只认 Hub 成功投递的交接（旧日志未标关系时按原交接语义）或 TUI 命令确认的换手，不认建会话、拒收、仅结束旧轮、显式 fork/spawn/relay。不证明新会话仍在工作，不授予任何任务租约。
- `readHandoffRoute({ sessionId, cwd, since }, { env, now })`：给 [Peer 完成通知](../pi-peer-agent/README.md) 和 [任务板](../pi-taskboard/README.md#核心语义) 查询自订阅的接收者。按时间顺序，从订阅后首次确认的换手开始，逐次核对当前会话和原工作区；旧会话后来另开一条交接线不分走此前的通知。返回 `{ sessionId, departures }`，无交接返回 `null`，成环时 `sessionId: null, reason: "handoff-cycle"`，不回投。只读发送前已有的审计，不重定向已排队的邮件。
- `readHandoffPointer({ sessionId, cwd }, { env })`：只返回该接手会话、该工作区唯一确认的本地交接文件；缺失、冲突、越界、非交接关系返回 `null`。不授予任务权限。
- `readHandoffContext({ sessionId }, { env })`：返回带 `at`、事件类型（`event`）、来源标识（`source:"handoff"`、`fromSessionId`、`via`）的历史上下文，
  结构上固定 `kind:"handoff-history"`、`historical:true`、`active:false`、`activeClaim:false`、`claimStatus:"historical"`；
  只读 `state/briefs/` 子树内 brief，越界/拒收/坏数据/缺文件/无 sessionId 返回 `null`（fail-open）。
- `readHandoffContexts(targets, { env })`：批内读取多个会话，返回 `Map<sessionId, context>`；每份审计文件只完整读取一次（单遍索引），
  不随会话数线性重复读取。`annotateHandoffContexts(entries, { env })` 在列表条目上批内附 `handoffContext`（历史上下文）。
- `isActiveHandoffClaim` / `filterActiveHandoffClaims`：对历史上下文恒为 `false` / 空数组，不把交接审计输出为活跃认领。
- `readHandoffClaim({ sessionId }, { env })`：旧导出保留形状兼容，但同样标注历史/非活跃认领（`historical:true`、`active:false`、`activeClaim:false`、`claimStatus:"historical"`），
  **不得**再被消费方当成可排除会话的当前认领；当前有效认领只来自 `pi-taskboard/contract`。

契约版本 `HANDOFF_CONTRACT_API_VERSION = 1`（旧导出兼容：新增历史/非活跃标记、历史上下文与批内读取入口）。

## Why

Long autonomous loops accumulate context until reasoning degrades. `/compact` keeps the same session
and summarizes history; sometimes the cleaner move is to start over with a **brief** — the work is
scattered, or the next phase needs a clean context. No worker plugin is required.

`/new` is a human command. Tools get an `ExtensionToolContext`, which has no `newSession`, and Pi
refuses to replace a session while the agent is running. Pi's own
[`examples/extensions/handoff.ts`](https://github.com/earendil-works/pi-coding-agent) generates a brief
and then stops in the editor for a human to submit.

This package closes that loop: the agent decides, the swap is automatic, and the new session starts
working immediately.

## What it does

**Tool `session_handoff({ brief?, goal?, done?, todo?, human?, acceptance?, model? })`** — the single handoff entry point
(`pi-auto` no longer offers one of its own; its `auto_switch handoff` is a deprecated alias).

Use `model: "provider/model-id"` to select the model for this replacement session only, for example:

```js
session_handoff({
  brief: "Continue the migration from the checked-in plan. Run the migration tests and report the result.",
  model: "anthropic/claude-sonnet-4-5",
})
```

Omit `model` to keep the existing selection behavior. The tool treats empty and whitespace-only model fields as omitted, including when a client fills every optional string. TUI keeps normal selection, and the
Hub provider inherits the current session model for the replacement session (if the Hub cannot apply it, the tool receipt
and audit row report an explicit model fallback instead of silently pretending it inherited). This does not change the
current session’s model or Pi’s default. The model must be configured where the new session runs. If TUI cannot
activate it after switching, the kickoff is left in the editor rather than sent automatically.

On refusal, the tool returns `isError: true` without terminating the run. Its text includes the reason
and next step; `details.reason` matches the audit. Only the first attempt per run can set
`details.retryAfterCorrection` (`model` or `brief`). This means no kickoff was sent and the agent can
correct that field and call the tool again immediately, not that the transport should replay it.
For a model correction, call `session_handoff({brief:"@retry", model:"provider/model-id"})` with the
correct authorized model **instead of rewriting the brief**. This one-use shorthand reuses the other
fields in memory only within the same run and session, immediately after a confirmed model refusal.
Use it alone, leave all other fields empty and do not change the target without authorization.
A Hub model mismatch can leave an idle session. A prompt failure, ambiguous delivery, or a duplicate
submission never carries this invitation. See the [retry instructions](skills/agent-handoff/SKILL.md#if-the-tool-refuses-the-handoff).

Brief source, in order:

- `brief` — a self-contained brief (replaces `done` and `todo`; do not write both forms).
- `done` + optional `todo` / `human` — the batch facts for a finished batch whose project still has
  non-human work: the brief is composed here (`renewBrief`: what not to redo, what remains, what is
  blocked on a human). `done` alone is enough.
- `acceptance` — 可执行验收标准（命令 + 期望结果，或可核实指针）：写进 brief 的验收章节。
- `human` contract: only empirically verified blockers that physically/permission-wise require a human
  (`禁写推测`: a single failed probe such as “device unplugged/needs power” is not a human gate; put it in
  `todo`/`next` marked 待核实). Include the evidence and exact human action.
- A separate `human` is merged into the written brief unless already included. The tool appends explicit
  `acceptance` and the previous session reference. **No automatic taskboard snapshot, Git status,
  checkpoint summary or list of unfinished work.** Include any required evidence or pointers yourself.
- all empty ⇒ the call is refused (`no-brief`) and nothing is archived or dispatched.

The audit log records both `via:"tool"` and `briefSource:"written" | "renew"`, so a composed brief is
distinguishable afterwards; `humanProvided: true` records that a `human` argument was supplied.

1. Validates the brief (self-contained by size, TUI mode, one handoff per run, 15 s debounce) and
   persists it to `<agentDir>/state/agent-handoff/briefs/`.
2. Ends the run (`terminate: true`).
3. On `agent_settled` the extension dispatches its own `/handoff-new` command with
   `pi.sendUserMessage(..., { expandPromptTemplates: true })`.
4. The command calls `ctx.newSession({ parentSession, withSession })`; inside `withSession` it sends the
   kickoff to the **replacement** context, so the new session immediately runs one turn.
5. Lineage lands in the new session header (`parentSession`), so `--resume` can walk back.

### Kickoff: pointer (default) vs full

A brief describes the state of the work. The replacement session should verify the scope, check for
active writers and inspect the current tree before deciding what remains to be done.

- `kickoffMode:"pointer"` (default) — the brief is persisted in full, and the kickoff message carries
  the path and a short read hint, not the task list. The archive/pointer primitives live in `pi-plugin-kit`
  (`prepareKickoff` / `kickoffPointerBody`), shared with `pi-peer-agent` so both entry points deliver the
  same file-pointer first message instead of pre-injecting the brief.
  The audit row records `kickoffMode`, `briefFile`, `kickoffBytes` vs `briefBytes`: "how much was held
  back from the planning step" is a measurement, not a claim.
- `kickoffMode:"full"` — the whole brief is injected as the first message (the 0.10.x behaviour).

On a local handoff kickoff, use **`handoff_read({})`** to read the brief without copying a path.
This normally inactive tool is offered on pointer kickoffs when `read` and `session_handoff` are active.
It checks the receiving session, workspace and active branch against the audit and delegates to Pi's
`read` (same policy and truncation). If unavailable or the receipt is missing, check the kickoff and
use its exact path with `read`; never choose a file by recency. Peer and Taskboard launches keep their
own pointers. A brief is historical context, not a task lease.

The pointer is only used when the file actually exists (a failed archive write falls back to the full
brief) and, on the hub path, only when the endpoint is local (a file path is meaningless to a pi process
on another machine).

Archive names use the first 24 hex digits of an operation digest and an owner prefix. The digest includes the source session, canonical working directory, goal and brief, so identical text for different projects does not share a pointer. A retry keeps the first archive and timestamp. Hub creation is deduplicated for 60 seconds; message deduplication lasts 10 minutes **within one session**. After a successful create, the built-in retry loop reuses that session ID and only retries the prompt. Starting another handoff after the create window can create a second session.

**Command `/handoff-new [brief text]`** — human entry point; no argument reuses the brief the model
just wrote. It is also pi-auto's orchestration entry (`pi-auto` settles and dispatches the same command),
so both channels sit behind the same gates: TUI-only, the 32 KiB brief ceiling and the 15 s debounce.

**Skill `agent-handoff`** — when to hand off, the three exits at the end of a turn/batch
(`session_handoff` / `auto_switch off+next` / bare `off`), how to write a brief that survives the swap,
and what the swap drops.

Model-visible discovery: the tool carries no pre-injected prompt fields (`promptSnippet` /
`promptGuidelines` stripped), and the package ships the skill, so agents in any project find it without
being told.

## Audit log and the handoff record

Every exit of `/handoff-new` appends one JSON line to `<agentDir>/state/agent-handoff/audit.log`
(`{ts, event, via, ...}`, same shape as `pi-auto`'s log): `dispatch` from each dispatch path with
`via: "command" | "tool" | "auto"` (typed/pi-auto command, the tool recording its brief, the
`agent_settled` self-dispatch), `refuse` with a machine-readable `reason`, and `swapped`.

That log is paired with `<agentDir>/state/agent-handoff/last-handoff.json` — a cross-package record frozen with
`pi-auto`, shape `{fromPid, fromSessionId, cwd, at}`, written atomically and overwritten (only the last
handoff survives). It is written when a dispatch starts and read back by the replacement session at
`session_start`: a record for the same `cwd`, written by *this* process, naming a *different* session
means the swap really happened (`swapped` audit entry, then the file is deleted). That is the only
durable evidence — a session swap re-instantiates the extension in the same process, so nothing in
memory survives it. Records left by *another* process are the other half of the same protocol and belong
to `pi-auto` (`renew-handoff-done`); each side writes its own audit entry and neither steals the other's.

## Configuration

`$PI_CODING_AGENT_DIR/agent-handoff.json` (default `~/.pi/agent/agent-handoff.json`), or point
`PI_AGENT_HANDOFF_CONFIG` at a file. `/reload` picks up changes; a restart is not needed.

```json
{
  "minBriefChars": 40,
  "kickoffMode": "pointer"
}
```

| Field | Default | Meaning |
|---|---|---|
| `minBriefChars` | `40` | Lower bound for a brief; the upper bound is 32 KiB. |
| `kickoffMode` | `"pointer"` | What the replacement session receives: `pointer` = the brief's file path only; `full` = the brief itself as the first message. `pointer` degrades to `full` if the brief could not be written to disk (and on the hub path when the hub endpoint is not local). |
| `closingGate` | `"warn"` | `warn` = no automatic closing check; `block` = refuse a non-auto submission (`unclosed-work`) when the worktree is dirty, an active task has no `acceptance`, or a pi-auto next marker is still present. |

Legacy `switchPolicy`, `switchPromptTimeoutMs` and `switchTimeoutAnswer` do not control switching.
The last two only affect the configuration snippet suggested by the probe.

`<agentDir>` 默认 `~/.pi/agent`，可用 `PI_CODING_AGENT_DIR` 改（状态目录、配置、pi-subagents 探查都跟着它走）。

### 环境变量

| 变量 | 默认 | 关掉 / 改法 |
|---|---|---|
| `PI_CODING_AGENT_DIR` | 未设置 ⇒ `~/.pi/agent` | 指到别的 agent 根（状态与配置一起搬）；空/未设回落默认 |
| `PI_AGENT_HANDOFF_CONFIG` | 未设置 ⇒ `<agentDir>/agent-handoff.json` | 指向别的 json；删键即回到 agent 根下那份 |
| `PI_AGENT_HANDOFF_WAIT_MS` | `90000` | 正整数毫秒；`0`/空/非法回落默认。没有「关掉」——它是 `waitForIdle`/`newSession` 的安全上界，超时按可重试取消处理 |
| `PI_AGENT_HANDOFF_PENDING_MS` | `60000` | 正整数毫秒；`0`/空/非法回落默认。pending 悬挂兜底窗口（`agent_settled` 没来时用它收尾） |
| `PI_AGENT_HANDOFF_SAME_SESSION_MS` | `1800000`（30 min） | 正整数毫秒；`0`/空/非法回落默认。同一会话内的交接窗口 |
| `PI_AUTO_HANDOFF` | 未设置 | `auto` = 无人值守（启用 session_start 的 pi-subagents 提示）；删键即当「有 TUI」 |
| `PI_HUB` | 未设置 | `1` = hub 代管会话（改走 hub provider）；删键即本地 TUI 判定 |
| `PI_HUB_BOOT` | 未设置 | `1` = 自动化拉起的 boot 会话（**只认字面量 `1`**）；删键即关。历史兼容名 `PI_AUTO_SESSION_ID` / `PI_BOOT_SESSION_ID` / `PI_RUN_DIR` / `PI_GUARD_DIR` 非空即真 |
| `PI_HUB_URL` | 未设置 ⇒ `~/.config/pi-hub/listen.json` 的 host/port ⇒ 回环 `http://127.0.0.1:<port>`（pi-hub 默认端口 6768，以 `listen.json` 为准） | 写死 `http://host:port`；删键即走文件/回环默认 |
| `PI_HUB_TOKEN` | 未设置 ⇒ `<hub config dir>/token` | 会话窄令牌（hub spawn 时注入）；删键即读配置文件 |
| `PI_HUB_CONFIG_DIR` | `~/.config/pi-hub` | 指向别处的 hub 配置目录（`listen.json` / `token` 都从这儿读） |

`pi-plugin-kit` 里的子进程判据（`PI_SUBAGENT_CHILD` / `PI_SUBAGENT_DEPTH` / `PI_SUBAGENT_PARENT_SESSION` /
`PI_FABRIC_DEPTH` / `PI_FABRIC_AGENT_NAME` / `PI_ASYNC_NATIVE_RUNNER`）由宿主注入，本包只读不设：
任一命中就不注册工具/命令（子代理绝不能换掉父会话）。

## The `pi-subagents` bridge

**Optional.** A normal handoff needs no subagent tools. For independent workers, put the task or
session ID, last checkpoint, write scope and verification steps in the brief. Check those records in
the replacement session before starting any work that might overlap.

When `pi-subagents` has outstanding work, a TUI session switch may ask who should own it. In
[0.91.0 and later](https://github.com/nicobailon/pi-subagents/pull/3383), set a positive timeout
in `<agentDir>/extensions/subagent/config.json` for unattended switches. Keep it shorter than
`PI_AGENT_HANDOFF_WAIT_MS` (default 90 seconds). For example, to request takeover after 30 seconds:

```json
{ "sessionSwitch": { "promptTimeoutMs": 30000, "timeoutAnswer": "take" } }
```

- `take` requests transfer of eligible background work during a same-process switch. Verify the
  latest run IDs in the new session. A new process does not inherit control from the brief.
- `leave` keeps single, parallel and chain jobs with the original session. They can still be running.
- `stay` cancels the switch. Without a positive `promptTimeoutMs` the TUI can wait indefinitely;
  `timeoutAnswer` alone sets no deadline. Do not add a `policy` field.

A switch can stop an async workflow even if its background children keep running. Reopening or
reloading the original session can [automatically resume interrupted workflows](https://github.com/nicobailon/pi-subagents/blob/v0.91.0/docs/configuration.md#autoresume).
For a read-only review, inspect saved receipts and outputs instead.

The startup probe only advises; it does not change configuration or grant control of runs. A hint
in `<agentDir>/state/agent-handoff/pi-subagents-bridge.log` is not evidence of a pending job.
When a child is continued with `subagent_resume`, track the **new run ID**. The old run keeps its
status even if the child uses the same session file. Check the result and actual changes before retrying.

## Programmatic API (for other packages)

One layer, without touching a session itself:

- **the process-local service** registered at `globalThis[Symbol.for("pi.handoff.provider")]`
  (`src/provider.ts`): `{ version: HANDOFF_API_VERSION, capability(ctx), submit(ctx, input) }`.
  `version` is the exported constant `HANDOFF_API_VERSION` (currently `1`, `src/provider.ts`) — never
  compare against a literal copied from this README. `submit` takes `kind: "tool" | "renew" | "auto"`;
  for `renew`/`auto` it composes the brief here (`src/brief-compose.ts`), archives it, stamps the
  debounce clock and queues the pending dispatch that this extension performs on `agent_settled`.
  Callers only learn "accepted / refused (reason)".

> The pure validation functions live in `src/handoff-api.ts` and are **not** a published subpath
> (the `./handoff-api` export was removed in 0.12.0: zero consumers). They stay internal to this
> package on purpose — a caller that wants "can I hand off?" asks the provider's `capability(ctx)`.

> **2026-12-16 入口收窄**：包根（`exports["."]` = `extensions/pi-agent-handoff.ts`）只保留插件 `default`。
> 之前顺带导出的 `readConfig` / `saveBrief` / `isBootSession` / `notifySwitchBridge` / `buildKickoff` /
> `switchBridgeHint` 都不是对外契约（对外面只有 `globalThis` provider 符号），
> 现已从包根移除；实现仍在 `src/config.ts` / `src/brief.ts` / `src/switch-bridge.ts`，本仓用例直接 import 内部模块。
> 要再对外先登记消费方并抬 minor。

Why it exists: `pi-auto` used to infer capability from "is `/handoff-new` in the command table" (true in
`rpc` sessions that cannot swap at all — hub / pi-web always spawn `pi --mode rpc`, the 2026-12-10
silent-failure shape) and to keep its own pending/confirm state machine next to this one. Capability,
brief composition, pending and confirmation belong to the package that implements the handoff.

Other providers (for example a hub-side handoff service) register the same symbol; callers do not change.

## hub provider (`PI_HUB=1`)

When a session is hub-managed (`PI_HUB=1`) and not TUI, `capability()` asks the hub's generic sessions API
for `GET /v1/sessions?limit=1`; a 200 flips the capability to `{available: true, provider: "hub", mode: "rpc"}`
(probe cached 60 s). `submit()` then validates the brief with the same gates as the TUI path and drives the
generic API: `POST /v1/sessions {cwd, clientRequestId, model?}` → `POST /v1/sessions/:id/prompt {text, clientMessageId}`
→ (`stopOld`) `POST /v1/sessions/:from/abort` — the hub creates the replacement session, receives the kickoff
prompt and aborts the old one (idle, not killed). The tool-execution path uses `stopOld:false` and requests local
`ctx.abort()` synchronously after delivery (not waiting for idle), because a hub HTTP abort waits for the tool to
return and would deadlock with the running `session_handoff` call. Non-tool callers keep the hub abort path.
That is the whole handoff; this process keeps no pending state. Audit rows carry `provider:"hub"`, `toSessionId`,
`briefHash`, `dedupe`, `kickoffMode`, plus separate delivery/old-stop fields (`oldStop`, `stoppedOld`, `oldStopError`)
and model evidence (`model`, `modelSource`, `modelFallback`). The generic `/v1/sessions` API does not persist Hub
lineage, so `parentId` is null there (never backfilled from the client `from`); use `hubReadLineage` to query.
When `model` is specified explicitly, the hub must confirm it on the new session before any kickoff or abort.
An omitted `model` inherits the current session model; if the Hub does not apply that inherited model, delivery
continues and the receipt/audit explicitly report the fallback. A prompt failure never aborts the old session.

Kickoff mode on this path: `brief` stays the full brief in `kickoffMode:"full"`. In `pointer` mode the body
sent to the prompt is the same short pointer text the TUI path uses (the package still archives the full brief
here), prefixed with `【pi:handoff:kickoff】 # <goal>` by this package. If the endpoint is not local
(`PI_HUB_URL` pointing at another machine), the package sends the full brief instead: a path in this machine's
`~/.pi/agent` state directory is not readable by a pi process running over there.

Endpoint: `PI_HUB_URL` (injected by the hub) > `~/.config/pi-hub/listen.json` > the loopback default port.
Token: narrow `PI_HUB_TOKEN` (injected by the hub) > `~/.config/pi-hub/token`.

The provider uses only the sessions API. A failed probe leaves the capability unavailable (`not-tui` in RPC);
the tool still archives the brief. A 403 on create or prompt means `session_token_forbidden` and is not
retryable. Check the session token’s permissions. A 404 or 405 on create warrants checking the hub URL,
version and route configuration. None of these statuses causes a second request to another endpoint.

## Security and limits

- An independent [Taskboard headless worker](../pi-taskboard/docs/DISPATCH.md#headless-worker-交接) can use
  the tool alone to continue its own active lease. It inherits the model; no Hub, TUI swap, project marker
  or general-purpose dispatch is involved. The Taskboard event records the change of writer. A `swapped`
  audit with `provider:"taskboard"` records the lease transfer, not proof the new model ran. The single
  brief lives under the Taskboard state root. Old or missing bindings cannot fall back to Hub.
- Session replacement in interactive (TUI) sessions uses `ctx.newSession()`; other print and RPC modes without a
  hub provider get a clear `not-tui` error. The refusal is not silent and does not cost the brief: the tool
  archives it under `<agentDir>/state/agent-handoff/briefs/` and writes a `via:"tool"` `refuse reason=not-tui`
  audit line. Hub / pi-web sessions run `pi --mode rpc` but use the hub provider below (generic hub sessions
  API: `GET/POST /v1/sessions` + prompt/abort) when reachable, so `session_handoff` works there too; only when
  neither TUI nor hub provider is available is the unattended fallback "write the brief into the project and
  `auto_switch off`".
- Subagent child processes never register the tool: a child must never replace its parent's session.
- Briefs are written to disk — treat `<agentDir>/state/agent-handoff/briefs/` as sensitive (they contain paths,
  and whatever the model decided to quote).
- Finish foreground work before switching. For disk-backed timers and background commands, check
  `auto_timer({action:"list"})` and `auto_bg({action:"list"})` where available. A process change may
  break wakeups; do not relaunch a command until you know what happened to the original one.
- The tool cannot be undone: the previous session is not resumed automatically (it stays on disk and in
  `--resume`).

## 排障（失败看哪里）

状态根：`<agentDir>/state/agent-handoff/`（`<agentDir>` 默认 `~/.pi/agent`）。审计是一行一条 JSON，事件名
`dispatch` / `refuse` / `swapped`，`refuse` 必带机器可读的 `reason`。

| 现象 | 看这里 |
|---|---|
| 叫了交接但没换会话 | `<agentDir>/state/agent-handoff/audit.log`，`rg '"event":"refuse"'` 看 `reason`（`not-tui` / `debounce` / `same-session` / `brief-too-short` / `no-brief`） |
| 换了会话但新会话没跑 brief | 同一份 `audit.log` 的 `swapped` 行 + `<agentDir>/state/agent-handoff/last-handoff.json`（`fromPid` / `fromSessionId` / `cwd` / `at`，只留最后一次） |
| 命令挂住不返回 | `audit.log` 里 `reason:"timeout"`；上界由 `PI_AGENT_HANDOFF_WAIT_MS`（默认 90 s）定 |
| 收到 pi-subagents 换会话提示 | `<agentDir>/state/agent-handoff/pi-subagents-bridge.log`（一次一条建议，不是闸门） |
| 想找回被拒收的 brief | 以回执的 `briefFile` 为准。参数校验失败不保证归档；明确允许模型纠错时可在本轮用 `@retry`。 |

审计缺行不证明投递成败。先核对工具结果、参数是否截断（`length` / `argumentsError`）、会话模式和接班会话。

## Development

```bash
npm install
npm test          # fake-host tests and an offline Pi SDK lifecycle test
npm run check     # the extension module imports cleanly
npm run pack:dry
npm run validate  # all three
```

Layout: `extensions/pi-agent-handoff.ts` (tool + command), `extensions/pi-subagents-support.ts`
(read-only pi-subagents capability probe), `skills/agent-handoff/` (model-facing guidance), `test/`
(fake-host harness + probe fixtures).

## License

MIT


## hub 传输（需 pi-hub 0.87.0+）

`hubCapability` 只探活 `GET /v1/sessions?limit=1`。`hubSubmit` 走 `POST /v1/sessions` →
`POST /v1/sessions/:id/prompt`（`stopOld` 时再调 `POST /v1/sessions/:from/abort`）。探活失败即不可用；
创建或投递返回 403（`session_token_forbidden`）时检查令牌权限，404/405 时检查 Hub 地址、版本和路由，不改投其他端点。
`hubReadLineage` 只读 `GET /v1/sessions/:id` 的交接血缘；`handoffs.json` 仍是 hub 自有状态（本包不写）。
