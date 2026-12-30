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

---

- [Why](#why)
- [What it does](#what-it-does)
- [Configuration](#configuration)
- [The `pi-subagents` bridge](#the-pi-subagents-bridge)
- [Security and limits](#security-and-limits)
- [排障（失败看哪里）](#排障失败看哪里)
- [Development](#development)

## 只读契约出口 `pi-agent-handoff/contract`

纯 Node（零宿主 import）：交接审计（`<agentDir>/state/agent-handoff/audit.log` 及 `audit.log.<数字>` 轮转）只作为**历史轨迹**读取，
不是当前认领，也不是任务状态机：成功的 `dispatch`/`swapped` 只说明当时从哪份 brief / goal 接手，不推断完成、失效或承接会话仍持有工作。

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
scattered, or the next chunk wants a clean context to fan out fresh subagents.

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

Omit `model` (do not pass an empty string) to keep the existing selection behavior: TUI keeps normal selection, and the
Hub provider inherits the current session model for the replacement session (if the Hub cannot apply it, the tool receipt
and audit row report an explicit model fallback instead of silently pretending it inherited). This does not change the
current session’s model or Pi’s default. The model must be configured where the new session runs. If TUI cannot
activate it after switching, the kickoff is left in the editor rather than sent automatically.

On refusal, the tool returns `isError: true` without terminating the run. Its text includes the reason
and next step; `details.reason` matches the audit. Only the first attempt per run can set
`details.retryAfterCorrection` (`model` or `brief`). This means no kickoff was sent and the agent can
correct that field and call the tool again immediately, not that the transport should replay it.
A Hub model mismatch can leave an idle session. A prompt failure, ambiguous delivery, or a duplicate
submission never carries this invitation. See the [retry instructions](skills/agent-handoff/SKILL.md#if-the-tool-refuses-the-handoff).

Brief source, in order:

- `brief` — a self-contained brief the model wrote (wins over the three facts below).
- `done` + optional `todo` / `human` — the batch facts for a finished batch whose project still has
  non-human work: the brief is composed here (`renewBrief`: what not to redo, what remains, what is
  blocked on a human, plus git log/status and file pointers). `done` alone is enough.
- `acceptance` — 可执行验收标准（命令 + 期望结果，或可核实指针）：写进 brief 的验收章节。
- `human` contract: only empirically verified blockers that physically/permission-wise require a human
  (`禁写推测`: a single failed probe such as “device unplugged/needs power” is not a human gate; put it in
  `todo`/`next` marked 待核实). Include the evidence and exact human action.
- written `brief` + `human` — `human` is merged into `## 卡人的项（不要再试，等用户）`
  (skipped if the brief already has that section).
- every composed/written brief (once it passes the minimum length) automatically appends a closing section:
  taskboard snapshot (`taskboard brief --cwd <cwd> --json`: active tasks + acceptance + compact
  progress/checkpoint summary + pi-auto next marker, whose full text appears exactly once and whose
  `checkpoints` get a compact unverified-first summary), explicit `acceptance` if given, and
  「未收尾项（自动采集）」 (dirty worktree with an explicit 「另有 N 项未列出」 when >10 entries, active
  tasks missing acceptance, dangling next marker as a pointer only). If `acceptance` is empty but the
  brief body already carries an acceptance section (`## 验收` / `验收（` / `acceptance` heading), the
  「未显式给出 acceptance」 prompt is omitted.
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

A handoff is a **situation report**, not a work order. The longer the brief, the more likely the next
session treats it as a checklist and starts executing — skipping "should I fan out subagents / split
lanes / verify the premises first?", which is exactly what a fresh context is for. So:

- `kickoffMode:"pointer"` (default) — the brief is persisted in full, and the kickoff message carries
  its absolute path only (no planning lecture). The archive/pointer primitives live in `pi-plugin-kit`
  (`prepareKickoff` / `kickoffPointerBody`), shared with `pi-peer-agent` so both entry points deliver the
  same file-pointer first message instead of pre-injecting the brief.
  The audit row records `kickoffMode`, `briefFile`, `kickoffBytes` vs `briefBytes`: "how much was held
  back from the planning step" is a measurement, not a claim.
- `kickoffMode:"full"` — the whole brief is injected as the first message (the 0.10.x behaviour).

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
| `closingGate` | `"warn"` | `warn` = include auto-collected unclosed items in the brief; `block` = refuse the handoff (`unclosed-work`) when the worktree is dirty, an active task has no `acceptance`, or a pi-auto next marker is still present. |

The `switchPolicy` / `switchPromptTimeoutMs` / `switchTimeoutAnswer` fields of older config files are
**deprecated and have no effect on switching**: that answer belongs to `pi-subagents` now. They are still
parsed so an old file does not start erroring, but only the two timeout fields steer the *suggested*
snippet described below (`switchPolicy` is dropped — upstream has no such key, see the note further down).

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

If a session switch has outstanding background subagent work, `pi-subagents` asks what to do with it
("Stay here" / "Switch and take the work" / "Switch and leave the work here"). The TUI waits indefinitely
unless you configure a timeout.

**Use [pi-subagents 0.91.0](https://www.npmjs.com/package/pi-subagents/v/0.91.0) or newer.** This is the
first npm release with [the session-switch timeout](https://github.com/nicobailon/pi-subagents/pull/3383).
For a new install, run `pi install npm:pi-subagents@latest`. If switching from a checkout, replace its entry
in `settings.json` → `packages` with `npm:pi-subagents@latest` instead of loading both sources.

Only `promptTimeoutMs` and `timeoutAnswer` are valid under `sessionSwitch`. Adding `policy` causes
pi-subagents to reject the entire config file.

This package only **detects and advises**; it never edits another package's files and never sets another
package's environment variables. At `session_start`, when the session is unattended
(`PI_AUTO_HANDOFF=auto` or a pi-auto boot session) or a handoff already happened in this project, it
looks at the installed `pi-subagents` once (read-only, cached for the process) and notifies once:

- **timeout unsupported** — upgrade and configure a positive timeout before handing off unattended
  with background work.
- **timeout supported but not configured** — the notification carries a copy-pasteable snippet
  (it uses `agent-handoff.json`'s `switchPromptTimeoutMs`, default 180000 ms; drop it to 5 s if you want an
  unattended swap to answer almost immediately)
  for pi-subagents' own config
  (`$PI_CODING_AGENT_DIR/extensions/subagent/config.json`, default `~/.pi/agent/extensions/subagent/config.json`):

  ```json
  { "sessionSwitch": { "promptTimeoutMs": 180000, "timeoutAnswer": "take" } }
  ```

  `promptTimeoutMs` is what decides it: `0`/absent leaves the select unbounded (that is the old
  behaviour), so `timeoutAnswer` on its own answers nothing. After the deadline `"take"` carries the work
  into the replacement session, `"leave"` stops it here, `"stay"` cancels the switch. 5000 ms = a human at
  the TUI still sees the prompt, an unattended switch waits at most five seconds. Nothing is written for
  you — edit that file (or use pi-subagents' own settings UI) and start a new session.
- **timeout supported and configured** — silent.

> **Changing `settings.packages` (or the `pi-subagents` version behind it) needs a restart of pi, not
> `/reload`.** `/reload` re-imports extensions it already knows about; the module graph of the package that
> is already loaded stays as it was, so the running process keeps the old copy (and the old, or missing,
> `sessionSwitch` validation) until pi is restarted. Restart, then check `pi-subagents/package.json`.

The hint is also appended to `<agentDir>/state/agent-handoff/pi-subagents-bridge.log`. It is advice, never a gate:
a handoff always runs (blocking on a file this package does not own is the coupling the old bundled
patcher created, and it is gone).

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
The legacy `/v1/handoff` route is only used when no model is specified (or an inherited model is being allowed to fall back).

Kickoff mode on this path: `brief` stays the full brief in `kickoffMode:"full"`. In `pointer` mode the body
sent to the prompt is the same short pointer text the TUI path uses (the package still archives the full brief
here), prefixed with `【pi:handoff:kickoff】 # <goal>` by this package. If the endpoint is not local
(`PI_HUB_URL` pointing at another machine), the package sends the full brief instead: a path in this machine's
`~/.pi/agent` state directory is not readable by a pi process running over there.

Endpoint: `PI_HUB_URL` (injected by hub ≥ v0.23.1 for every spawned session) >
`~/.config/pi-hub/listen.json` > the loopback default port. The file fallback only matters for older hubs,
because a one-shot `serve --port N` does not write `listen.json`.
Token: narrow `PI_HUB_TOKEN` (injected by hub; current hub allows the generic sessions surface) >
`~/.config/pi-hub/token`.
**Old-hub compatibility (legacy only)**: hub 0.87.0 removed `/v1/handoff`. Only old hubs that lack the generic
`/v1/sessions` surface (404/405), or old narrow tokens that only whitelisted the historical handoff route (403),
fall back to legacy `GET/POST /v1/handoff`; current hubs never use it on the main path. If neither surface is
usable the capability stays `not-tui`: an explicit failure with an archived brief, never a fake success.

## Security and limits

- Session replacement in interactive (TUI) sessions uses `ctx.newSession()`; print and RPC modes without a
  hub provider get a clear `not-tui` error. The refusal is not silent and does not cost the brief: the tool
  archives it under `<agentDir>/state/agent-handoff/briefs/` and writes a `via:"tool"` `refuse reason=not-tui`
  audit line. Hub / pi-web sessions run `pi --mode rpc` but use the hub provider below (generic hub sessions
  API: `GET/POST /v1/sessions` + prompt/abort) when reachable, so `session_handoff` works there too; only when
  neither TUI nor hub provider is available is the unattended fallback "write the brief into the project and
  `auto_switch off`".
- Subagent child processes never register the tool: a child must never replace its parent's session.
- Briefs are written to disk — treat `<agentDir>/state/agent-handoff/briefs/` as sensitive (they contain paths,
  and whatever the model decided to quote).
- A handoff drops foreground commands and subagent bindings. Disk-backed timers and background commands
  (`pi-auto` `auto_timer` / `auto_bg`) live in the same process under the same pid, so they survive the
  swap and can still wake the replacement session; background async subagents follow the work when the
  pi-subagents `timeoutAnswer` above says `take`. Handing off unattended with background subagents on a
  `pi-subagents` that predates #3383 waits on its select forever; the session-start hint says so.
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
| 想找回被拒收的 brief | `<agentDir>/state/agent-handoff/briefs/`（拒收不丢件，先归档再报错） |

`audit.log` 里什么都没有 ⇒ 交接链路根本没被调到（工具没注册：子代理进程、或 `pi -p`/`json` 模式），
先确认会话 `mode` 与 `PI_SUBAGENT_*` 是否命中。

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


## hub 传输（0.15.0+）

当前 hub（0.87.0+，窄令牌可调通用会话面）主路径：`hubCapability` 探活 `GET /v1/sessions?limit=1`，
`hubSubmit` 走 `POST /v1/sessions` → `POST /v1/sessions/:id/prompt`（`stopOld` 时
`POST /v1/sessions/:from/abort`），不依赖已删除的 `/v1/handoff`。**仅旧 hub**（通用端点 404/405，或旧版
窄令牌 403）才回退 legacy `GET/POST /v1/handoff`。`hubReadLineage` 只读 `GET /v1/sessions/:id` 的交接血缘；
`handoffs.json` 仍是 hub 自有状态（本包不写）。
