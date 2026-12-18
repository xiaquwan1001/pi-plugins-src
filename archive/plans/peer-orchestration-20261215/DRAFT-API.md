# DRAFT-API —— `pi-orchestrator@0.1.0` 可编码草案（API / CLI / 模块 / 账本 schema）

> 唯一可写文件：本文件（本轮不改任何源码、不写实现、不写 `model` 字段）。
> 上游：`DESIGN.md`（设计 SSOT，用户裁定见其 §6）、`RESEARCH-PRODUCTS.md`（外部调研，P0/P1 待裁点见其「结论」）。
> 约定：本文件把 DESIGN 里「方向」落成**可直接编码的签名、字段、退出码、校验规则、迁移白名单**。
> 凡属**本机推断/未直接核实**的接缝，一律标 `[假设]` 并计入 §8 风险清单。

---

## 0. 已核实的事实来源（本草案引用的每个硬事实都标了出处）

| # | 事实 | 出处（本轮已读） |
|---|---|---|
| F1 | kit 导出清单：`agentDir / expandHome / readJson / writeJsonAtomic / rotateLog / rotateLogUnique / procStart / pidAlive / shellQuote / once / localDate / inChildProcess / bootMarker / sessionIdentity / deliverAsOf / mergeBatch / NOTIFY_TAG_RE / notifyTag / parseNotifyTag / tagMessage / claimSettleDispatch` | `pi-plugin-kit/index.mjs` `^export` |
| F2 | `writeJsonAtomic(file, value, {mode})` 失败返回 `false`，不抛；先 mkdir 再 tmp+rename | `pi-plugin-kit/index.mjs:85-102` |
| F3 | 宿主 `ExtensionAPI`：`registerTool` / `registerCommand` / `on("session_start"|"agent_end"|"session_shutdown"|...)`；hook handler 的 ctx 是 `ExtensionContext`（**没有** `executeTool`） | `dist/core/extensions/types.d.ts:1232,1236-1290`、`:238-275` |
| F4 | 只有 **tool 的 `execute(..., ctx: ExtensionToolContext)`** 带 `ctx.executeTool(name, args, {signal})`（与模型调用走同一套校验/钩子；失败也 resolve 成 `isError`） | `dist/core/extensions/types.d.ts:287-305,539` |
| F5 | `agent_end` 事件形状 `{type:"agent_end", messages: AgentMessage[]}`；`agent_settled` 另有事件 | `dist/core/extensions/types.d.ts:776-779`、`dist/core/agent-session.d.ts:50-55` |
| F6 | peer-agent 进程内 provider：`globalThis[Symbol.for("pi.session.spawn.provider")]`，形状 `{version:1, capability(), spawn(input)}`；`spawn(input)` 返回 `{ok, sessionId, pid, reused, dedupe, depth, ...}` 或 `{ok:false, reason, message, retryable}` | `pi-peer-agent/src/spawn-api.mjs:48,545-613` |
| F7 | peer-agent CLI：`pi-peer-agent --cwd --kickoff|--kickoff-file --goal --source --reuse-live --allow --depth --parent-goal --parent-session --from --dry-run --json`；`--json` stdout 单行；退出码 `0/2/3/4`；`exitCodeForReason`：`invalid_input→2`、`hub_unreachable|hub_too_old|no-transport|internal→4`、其余 `→3`；`--name/--model/--boot/--role/--labels/--work-scope` 给即用法错 | `pi-peer-agent/bin/pi-peer-agent.mjs:1-30,248`、`src/policy.mjs:202-208` |
| F8 | peer-agent 配额/上限 env：`PI_SPAWN_MAX_DEPTH=2`、`PI_SPAWN_MAX_PEERS_PER_CWD=2`、`PI_SPAWN_MAX_PER_HOUR=4`；小时配额口径 `countSpawnsThisHour` = ledger 记录中 `reused!==true && at ∈ [now-1h, now]`；ledger 在 `<agentDir>/state/session-spawn/spawns/<sessionId>.json` | `pi-peer-agent/src/env.mjs:13-17,56-58`、`src/state.mjs:97-104,112-116` |
| F9 | mailbox-send 身份选择器互斥（`--to` / `--to-role` / `--session-id` / `--pid`），`-C` 为范围；`--id ≤128` 幂等（读方 24h 去重，`duplicate-id` 扣件）；`--follow-up`；`--pin` 默认开（写 `toPid/toSessionId/toLabel`，`/new` 换实例被 `wrong-instance` 扣件）；`--from NAME`；退出码 `0/2/3/4`（3=前置不满足：0 或 >1 命中；4=一条都没写进去） | `pi-mailbox/bin/mailbox-send:16-70`、`pi-mailbox/contract.md` §2 语义 6/9/10 |
| F10 | `subagent` 工具参数：`{agent?, task?, tasks?[{agent,task,cwd?,model?,label?}], async?, cwd?, worktree?, label?, options?{...}}`；`tasks` 与顶层 `agent`/`task` 互斥；`tasks` 走内置 `parallel` 工作流；`subagent_stop`/`subagent_steer`/`subagent_status`/`subagent_wait`/`subagent_resume` 为独立工具 | `~/.pi/agent/git/github.com/nicobailon/pi-subagents/src/extension/schemas.ts:280-298`、`core-tools.ts:41-46,155-180,259-266` |
| F11 | hub `MAX_LIVE = Number(process.env.PI_HUB_MAX_LIVE || 3)`；settings 在 `${PI_HUB_CONFIG_DIR:-~/.config/pi-hub}/settings.json`（字段 `maxLive`，`null` = 回落 env/默认）；`pi-hub status --json` 给 `.maxLive.{value,source,file}` 与 `.health.liveSessions` | `~/pi-hub-suite/pi-hub/src/config.mjs:52`、`src/settings.mjs:19,63-67`、`src/cli/status.mjs:27,48-68` |
| F12 | 状态目录唯一写者表（`docs/ownership.md` §2）与机检 `STATE_ROOTS`（`tools/boundary-gates.mjs:97-158`）一一对应；新增一行必须同时改两处 | `docs/ownership.md` §2、`tools/boundary-gates.mjs:97` |
| F13 | 仓根 `package.json` 的 `workspaces` 与根 `tsconfig.json` 的 `include` 都是白名单式列举（新包要入列才会被 `npm run typecheck` 覆盖） | `package.json:10-31`、`tsconfig.json:20-40` |
| F14 | 既有包的 `bin` 经 `~/.pi/agent/bin/<name>` 软链暴露（`mailbox-send`、`pi-peer-agent`），`registry.tsv` 第 6 列登记 `CLI: ...` | `registry.tsv:61,75`、`ls ~/.pi/agent/bin` |

---

（以下章节逐节追加，见下）

## 1. 包骨架与文件清单

位置：`~/pi-plugins/pi-orchestrator/`（新包，与既有包同构；`docs/ownership.md` 登记随 M0 做，见 §8）。

```
pi-orchestrator/
  package.json
  tsconfig.json
  LICENSE                        # MIT（照抄 pi-peer-agent/LICENSE）
  README.md                      # 一页：形态/工具/CLI/边界（M0 交付）
  CHANGELOG.md                   # 0.1.0 首发条目
  extensions/
    pi-orchestrator.ts           # 唯一 TS 面：薄宿主适配（注册工具/命令/钩子）
  src/
    paths.mjs                    # 状态根与文件路径解析（唯一拼路径处）
    ledger.mjs                   # schema 常量、原子读写、状态机 canTransition、CAS、audit
    protocol.mjs                 # ORCH_PROTOCOL_VERSION=1、标签【pi:orch:*】解析/生成、result 校验、digest 格式化
    budget.mjs                   # slot() 现算（只读 peer-agent ledger / mailbox presence / hub 状态）
    dispatch.mjs                 # 投递封装：mailbox-send argv、peer spawn、subagent tasks[] 调用形状
    recover.mjs                  # recover --goal：现场重建（幂等）
    reaper.mjs                   # 租约过期回收 + deadline 判 timed_out（幂等）
    cli.mjs                      # CLI 纯函数面（main(argv, deps) → {code, stdout, stderr}），供 bin 与测试共用
  bin/
    pi-orch.mjs                  # 纯 node 入口（无 TS loader），只做 argv→cli.mjs→exitCode
  test/
    helpers.mjs                  # 临时 state 根（PI_CODING_AGENT_DIR 指向 tmp）、假 mailbox-send、假 provider、假时钟
    state-machine.test.mjs
    ledger-cas.test.mjs
    protocol.test.mjs
    budget.test.mjs
    dispatch-idempotency.test.mjs
    recover-reaper.test.mjs
    digest.test.mjs
    cli.test.mjs
    extension.test.mjs
    negative-controls.test.mjs
```

**`package.json`（逐字段）**

```jsonc
{
  "name": "pi-orchestrator",
  "version": "0.1.0",
  "description": "Thin task orchestration for pi sessions: goal packet -> file ledger (SSOT) -> budgeted fan-out over subagent/peer channels -> <=N-line digest back to the main session. Owns <agentDir>/state/orchestrator/** only.",
  "keywords": ["pi", "pi-package", "pi-extension", "pi-coding-agent", "orchestrator", "ledger", "dispatch"],
  "type": "module",
  "license": "MIT",
  "engines": { "node": ">=22.19.0" },
  "exports": {
    ".": "./extensions/pi-orchestrator.ts",
    "./package.json": "./package.json"
  },
  "pi": { "extensions": ["./extensions/pi-orchestrator.ts"] },
  "bin": { "pi-orch": "./bin/pi-orch.mjs" },
  "files": ["extensions", "src", "bin", "README.md", "CHANGELOG.md", "LICENSE"],
  "scripts": {
    "test": "node --test 'test/*.test.mjs'",
    "typecheck": "tsc --noEmit -p tsconfig.json",
    "check": "node --input-type=module -e \"await import('./extensions/pi-orchestrator.ts'); console.log('import smoke ok')\"",
    "pack:dry": "npm pack --dry-run",
    "validate": "npm test && npm run typecheck"
  },
  "peerDependencies": { "@earendil-works/pi-coding-agent": ">=1.8.0", "typebox": "*" },
  "devDependencies": { "typebox": "^1.4.7" },
  "dependencies": { "pi-plugin-kit": "0.6.1" }
}
```

- 精确 pin `pi-plugin-kit@0.6.1`（与 `pi-peer-agent`/`pi-mailbox`/`pi-auto` 同值，见 F1/F8）。
- **不**新增 `dependencies`（不 import `pi-peer-agent` / `pi-mailbox` 的包内路径 —— 两者都不是可被第三方 `import` 的导出面，见 §6）。
- `tsconfig.json`：`{ "extends": "../tsconfig.json", "include": ["extensions/**/*.ts"] }`（与 `pi-peer-agent` 逐字同形）。

**M0 接线清单（不在包内，随 B2 由父会话确认后做，见 PLAN B2）**

| 文件 | 改动 | 说明 |
|---|---|---|
| 仓根 `package.json` | `workspaces` 加 `"pi-orchestrator"` | F13；否则 `npm query .workspace` / `npm run typecheck` 看不到新包 |
| 仓根 `tsconfig.json` | `include` 加 `"pi-orchestrator/extensions/**/*.ts"`、`"pi-orchestrator/src/**/*.ts"`（本包 src 是 `.mjs`，实际只需第一行） | F13 |
| `docs/ownership.md` §2 | 新增一行：`<agentDir>/state/orchestrator/**` \| **pi-orchestrator** \| pi-orchestrator（人可读 CLI） \| `pi-orchestrator/src/paths.mjs:orchRoot()` \| 单 owner（成功才写；失败零写盘） | F12 |
| `tools/boundary-gates.mjs` | `STATE_ROOTS` 增 `{ id: "state/orchestrator", markers: [/["']state["']\s*,\s*["']orchestrator["']/, /state\/orchestrator/], writers: ["pi-orchestrator"], readers: [] }` | F12（两处必须同序同 id，否则 G2 漏判/误报） |
| `~/.pi/agent/settings.json` | `packages` 加 `"../../pi-plugins/pi-orchestrator"` | 用户态，发布/安装流程做 |
| `~/.pi/agent/bin/pi-orch` | 软链 `~/pi-plugins/pi-orchestrator/bin/pi-orch.mjs`（`chmod +x`） | F14 同形 |
| `registry.tsv` | 新增一行（group=`自研插件`，install=`settings.json: ../../pi-plugins/pi-orchestrator; npm:pi-orchestrator@0.1.0; CLI: bin/pi-orch.mjs (本机入口 ~/.pi/agent/bin/pi-orch 软链本仓)`，用例数与 `npm test` 的 `ℹ tests` 对齐） | 见 `registry.tsv` 头部注释第 3 列/用例门 |
| 仓根 `README.md` / `sessions.md` | 由 `pi-plugins refresh` 重建（不手改） | `registry.tsv` 头注释 |

**文件职责（一文件一句话）**

- `extensions/pi-orchestrator.ts`：唯一碰宿主 API 的文件；只做参数收口 + 调 `src/*.mjs`；不含业务规则。
- `src/paths.mjs`：`orchRoot()` 与 7 个路径 helper；**全包唯一拼 `state/orchestrator` 的地方**（G2 marker 只应命中这里）。
- `src/ledger.mjs`：`SCHEMA` 常量、`readGoal/writeGoal/readTask/writeTask/readResult/writeResultCas/appendAudit/canTransition/transition`。
- `src/protocol.mjs`：`ORCH_PROTOCOL_VERSION=1`、`TAGS`、`parseOrchTags/formatGoalTag/formatTaskTag/formatResultNotice/formatDigest/validateResult/validatePlan`。
- `src/budget.mjs`：`slot(input)` 纯函数（注入读数）+ `readHubFacts/readPeerAgentLedger/readPresence` 三个只读采集器。
- `src/dispatch.mjs`：`mailboxSendArgv()`、`sendViaMailbox()`、`spawnPeer()`、`buildSubagentArgs()`（都是纯/薄封装，可被测）。
- `src/recover.mjs` / `src/reaper.mjs`：幂等维护动作（扫盘补账 / 清租约 / 判超时）。
- `src/cli.mjs`：`main(argv, deps)` 纯函数（`deps` 注入时钟、env、假 CLI），`bin/pi-orch.mjs` 只做 `process.exitCode = (await main(process.argv.slice(2))).code`。
- `bin/pi-orch.mjs`：`#!/usr/bin/env node`，与 `pi-peer-agent/bin/pi-peer-agent.mjs` 同风格（`--json` stdout 单行、日志走 stderr、退出码 0/2/3/4）。

---

## 2. 扩展注册 API（`extensions/pi-orchestrator.ts`）

### 2.0 装配与角色判定

```ts
export default function (pi: ExtensionAPI) {
  // (1) 子进程（subagent 子会话）：整包退化为零注册（F3/F4：子进程既不该派活也不该落别人的结果）
  if (inChildProcess()) return;
  // (2) 注册 5 个工具 + /orch 命令；注册 session_start / agent_end / session_shutdown 钩子
}
```

- **为什么子进程整包不注册**：P0 之外的两个硬理由——(a) `spawn_peer_session`/`delegate_goal` 会绕过 subagent 深度语义（`pi-peer-agent/extensions/pi-peer-agent.ts` 同口径）；(b) 子代理的 `agent_end` 兜底捕获会与"brief 指令由 worker 自己 submit"双写（虽然 CAS 会挡住，但日志噪声大）。**子代理侧的结果提交只靠 brief 指令 + 编排 `tick` 超时兜底**（与 DESIGN §5.1 一致）。
- **角色标记**（不落盘，进程内 `let role`；`session_start` 时重算，`session_shutdown` 清空）：
  - `role = "orchestrator"` ⇔ `orchestrators.json` 里存在某 cwd 的记录且其 `sessionId === sessionIdentity(ctx).sessionId`；
  - `role = "worker"` ⇔ 否则，且本会话首个用户消息（或任一轮用户消息）里能解析出 `【pi:orch:task】 id=… attempt=…`（`protocol.parseOrchTags`）；
  - `role = "main"` ⇔ 其它（或 `role` 未知）。
  - 工具**全部注册**（不分角色）：宿主 `registerTool` 在扩展加载期完成，而角色在 `session_start` 才有 ctx。代价是模型在 worker 会话里也看得到 `orch_status`（无害、只读）。**`delegate_goal` 的 `promptGuidelines` 写死"只在主会话/人明确委派时用"**。
  - `session_start` 额外动作：① 填 `role`；② `role === "orchestrator"` ⇒ 把 `orchestrators.json` 本 cwd 的 `lastSeenAt` 更新为 now；③ 读 `sessionIdentity(ctx)`（`{sessionId, pid, cwd}`，F1）。

### 2.1 `delegate_goal`（主会话 → 账本 + 确保编排 peer）

```
name: "delegate_goal"
label: "Delegate Goal"
exposure: direct
description: "Hand a whole goal to an orchestrator peer: writes a goal packet (<=2 KiB) to the ledger and makes
  sure an orchestrator peer exists in this cwd (spawn if absent, mailbox-send --follow-up if present).
  Returns only the goalId, the orchestrator sessionId and the ledger path — never any worker output."
promptSnippet: "Hand a multi-task goal to an orchestrator peer and keep only a 3-line pointer."
promptGuidelines: [
  "Use delegate_goal instead of doing multi-step planning inline: the orchestrator plans, dispatches (subagent for same-repo, peer for cross-repo) and reports back in <=12-line digests.",
  "objective must be the whole task in <=2000 chars (background, absolute paths, acceptance). Never paste conversation history or worker output.",
  "Pass goalId to append constraints/acceptance to an existing goal instead of creating a second goal."
]
```

**参数 schema（TypeBox）**

| 字段 | 类型 | 必填 | 校验 |
|---|---|---|---|
| `objective` | string | ✓ | trim 后 `1..2000` 字符（`objectiveMax=2000`，超出 → 用法错，不截断） |
| `cwd` | string? | | 目标项目根；缺 = `sessionIdentity(ctx).cwd ?? ctx.cwd`；`expandHome` 后必须存在且为目录 |
| `constraints` | string[]? | | 每项 `<=200` 字符，最多 12 项 |
| `acceptance` | string[]? | | 同上 |
| `budget` | object? | | `{maxMinutes?:1..480, maxTasks?:1..32, maxParallel?:1..8, maxDigestLines?:4..20}`；缺省 `{maxMinutes:60,maxTasks:16,maxParallel:4,maxDigestLines:12}` |
| `goalId` | string? | | 给了 ⇒ 追加语义：只能追 `constraints`/`acceptance`/`budget`，`objective` 若与已有不同 → 用法错（`objective` 不可改） |
| `role`? | — | — | **不存在**；`role` 是编排 peer 内部概念，不在本工具参数面（避免模型误用） |

**行为（顺序固定）**

1. `goalId = params.goalId ?? ids.goalId(now)`，形如 `g-20261215-a1b2c3d4`（`g-<yyyyMMdd>-<rand8 小写 base36>`）。
2. 已有 `goalId` 且不属于 `main.sessionId` → 前置拒绝（`exit 3`/`isError`，`reason=not-your-goal`）。
3. 写 `goals/<goalId>.json`（`state:"open"`；追加时保留原 `createdAt`、更新 `updatedAt`）。
4. **确保编排 peer**：`orchestrators.json[cwd]` → `sessionId` 是否在 mailbox presence 里活着（`heartbeatAt` <90s 且 `sessionId` 相等，F9/F8）：
   - 活着 ⇒ `mailbox-send --session-id <sid> --from pi-orchestrator --id goal:<goalId>:<rev> --follow-up --pin <text>`（`text` = `【pi:orch:goal】 goal=<goalId> ledger=<path> objective=<≤200 字摘要>`）。exit 3（实例已换）⇒ 当作"不在"，走 spawn 分支并 `audit reason=orch-instance-gone`。
   - 不在 ⇒ `spawnPeer({cwd, kickoff, goal, source:"tool", parentSessionId, from: PI_HUB==="1" ? sessionId : undefined})`（F6/F7），`kickoff` 是自包含编排 brief（≤32 KiB，含：goal packet 全文 + ledger 路径 + 第一步动作 `pi-orch recover --goal <id>` + `orch_tick` 用法 + "不许派同 cwd peer" + 结果/摘要回传协议 + 返回地址=main sessionId）。**kickoff 即首条消息，不再 mailbox-send 第二份**（DESIGN §3.3）。成功后写 `orchestrators.json[cwd] = {sessionId, pid, goalId, lastSeenAt}`。
   - spawn 失败（`too_many_live`/`quota`/`hub_unreachable`…）：goal 保留 `state:"open"`，**写 audit**，工具回 `isError`，`details.queued=true` + `reason`（不静默）。
5. 账本 `goals/<goalId>.json.state` 由 `open → running` 在编排 peer 首次 `tick` 时改（不由主会话改）。

**返回**：`content[0].text`（固定 ≤4 行、≤300 字符）

```
delegated goal g-20261215-a1b2c3d4 (open, 8 tasks max)
orchestrator: session 3f2a…c1 pid 4711 (spawned)
ledger: /home/xuqianhui/.pi/agent/state/orchestrator/goals/g-20261215-a1b2c3d4.json
next: wait for the digest; use `pi-orch task show <taskId>` for detail
```

**`details`**（结构化，给宿主渲染/测试断言）

```ts
{
  ok: boolean;
  reason?: "invalid_input" | "not-your-goal" | "spawn_rejected" | "mailbox_failed" | "ledger_write_failed";
  message?: string;
  goalId: string;
  ledgerPath: string;            // 绝对路径
  orchestrator: { sessionId?: string; pid?: number; spawned: boolean; reused: boolean };
  queued?: boolean;              // true = 已下账但编排 peer 尚未拉起（预算/通道）
  retryable?: boolean;
}
```

### 2.2 `orch_plan`（编排 peer：写 DAG + briefs + task 记录）

```
name: "orch_plan"
label: "Orchestrator Plan"
description: "Validate a task DAG for a goal and write one task record per task (state=proposed) plus each
  task's self-contained brief under <ledger>/briefs/<taskId>.md. Pure planning: dispatches nothing."
promptSnippet: "Write the goal's task DAG (<=maxTasks, depth<=2) into the ledger."
promptGuidelines: [
  "Plan once per goal; keep task ids tNN (t01..t99) and deps pointing at earlier/equal ids only.",
  "kind=subagent for anything inside the main repo; kind=peer only for another repo or when the target project needs its own resumable agent (then put justification).",
  "Each brief is self-contained: background, absolute paths, what to do, how it is verified, and the exact `pi-orch result submit` command (with taskId/attempt) it must run."
]
```

**参数 schema**

| 字段 | 类型 | 必填 | 校验 |
|---|---|---|---|
| `goalId` | string | ✓ | 存在且 `state ∈ {open,running}` |
| `tasks` | object[] | ✓ (或 `file`) | 见下 |
| `file` | string? | | JSON 文件路径（形状同 `{tasks:[...]}`，DESIGN §4.2）；给了 `tasks` 又给 `file` → 用法错 |
| `replace` | boolean? | | 仅当该 goal 尚无任何 task 进入 `proposed→` 之后状态时允许 true；否则 `reason=goal-locked` |

**`tasks[]` 元素**（`validatePlan` 逐元素校验，任一失败整批拒、零写盘）

| 字段 | 类型 | 必填 | 校验 |
|---|---|---|---|
| `id` | string | ✓ | `^t\d{2}$`（M0 只允许 `t01..t99`；续派用 `orch_plan --resume-of` 另见 §5.5） |
| `title` | string | ✓ | 1..80 字符 |
| `kind` | `"subagent"\|"peer"` | ✓ | 枚举 |
| `role` | `"researcher"\|"worker"\|"reviewer"` | ✓ | 枚举（与 `pi-subagents` agents 同名，F10 假设见 §6） |
| `cwd` | string? | ✓ when `kind:"peer"` | 绝对路径或 `~/…`；必须存在；`kind:"peer"` 且 `realpath === goal.cwd realpath` ⇒ 必须带非空 `justification`（否则 `reason=peer-same-cwd`） |
| `deps` | string[]? | | 元素必须在本批或已存在的 task id 内；无自环；无环；**DAG 深度 ≤2**（`depth(t)=0 if deps=[] else 1+max(depth(dep))`） |
| `priority` | number? | | 整数 `0..9`，缺省 5 |
| `brief` | string | ✓ | 非空；`kind:"subagent"` ≤12 KiB，`kind:"peer"` ≤32 KiB（UTF-8 字节数） |
| `acceptance` | string[]? | | ≤8 项，每项 ≤200 字符 |
| `writeScope` | string[]? | | 「互斥域提示，非隔离」；每项 glob 形如 `pi-mailbox/**`（见 §7 P1 裁决） |
| `deadlineMs` | number? | | `60_000..43_200_000`；缺省 `subagent: 1_200_000 (20min)` / `peer: 3_600_000 (60min)` |
| `maxAttempts` | number? | | `1..3`，缺省 `subagent:2` / `peer:1` |
| `justification` | string? | | ≤200 字符 |

硬闸（任一不过 ⇒ 整批拒绝 + audit `plan.rejected`）：`tasks.length ≤ goal.budget.maxTasks`；本 goal 累计 task 数 ≤ `budget.maxTasks`；`tasks.length ≥ 1`；`writeScope` 相交**且**同为写任务时的并发提示（不拒，只写 `details.warnings[]`，见 §7 P1）。

**行为**：每 task 写 `briefs/<taskId>.md`（内容 = brief 原文）、`tasks/<taskId>.json`（`state:"proposed"`，`spec.briefSha256 = sha256(brief)`）、audit `plan.task.created`；goal `state: open→running`（若有 task）。**不派发**（派发只在 `orch_tick`）。

**返回文本**（≤6 行）

```
planned 4 task(s) for g-20261215-a1b2c3d4: t01,t02,t03,t04
ready now: t01,t02   waiting on deps: t03(deps t01),t04(deps t02,t03)
warnings: t03/t04 share writeScope pi-mailbox/** (serialized, see orch_tick)
ledger: /home/xuqianhui/.pi/agent/state/orchestrator/goals/g-20261215-a1b2c3d4.json
```

**`details`**：`{ok, reason?, message?, goalId, created: string[], ready: string[], waiting: string[], warnings: string[], maxDepthUsed: number}`

### 2.3 `orch_tick`（编排 peer：维护 + 选任务 + 派发 + digest）

```
name: "orch_tick"
label: "Orchestrator Tick"
description: "One idempotent scheduling pass for this orchestrator: reaper (lease expiry / deadline), recover
  (pick up new result.json files), budget slots, then dispatch ready tasks (subagent in ONE batch call;
  peer one by one through spawn_peer_session provider / mailbox-send), and emit a digest when due.
  Also writes the terminal state of the goal when every task is terminal."
promptSnippet: "Run one scheduling pass: reap, recover, dispatch ready tasks in budget, maybe emit a digest."
promptGuidelines: [
  "Call orch_tick when a result notice arrives, at most every 5 minutes via auto_timer, and once at goal start.",
  "Never dispatch by hand: orch_tick owns the budget gates (hub live slots, per-cwd peers, hourly spawn quota, subagent concurrency<=3).",
  "If it returns dispatched=0 with queued reasons, do not retry immediately: wait for the next wake-up."
]
```

**参数 schema**

| 字段 | 类型 | 必填 | 默认 |
|---|---|---|---|
| `goalId` | string? | | 缺 = 本编排 peer 名册里全部 `open|running` goal |
| `dispatch` | boolean? | | `true`（`false` = 只做 reap/recover/digest，测试与离线用） |
| `limit` | number? | | 本次最多派发的任务数；缺省 `goal.budget.maxParallel`；硬上限 3 |

**行为顺序（不可换序；每步幂等）**

1. **reaper**（`reaper.mjs`）：`leased` 且租约 `expiresAt < now` ⇒ `leased → queued(retry_backoff)`（不计 attempt）；`delivered` 且 `now > timestamps.deliveredAt + budget.deadlineMs` ⇒ 按 §3.5 规则 `timed_out` 或 `queued`（可重试且安全）。每次迁移写 audit。
2. **recover**（`recover.mjs`）：扫 `tasks/*/result.json`；有 `state ∈ {delivered}` 的 task 且 result 与当前 attempt 相符 ⇒ `delivered → submitted → done|blocked|failed`（按 `result.status`）。
3. **ready 选择**：`state === "proposed"` 且 deps 全为 `done` ⇒ `proposed → queued(queueReason=deps-satisfied 首写)`；`state === "queued"` 且 deps 全 `done` ⇒ 候选。排序：`priority` 降序，同优先级 `queuedAt` 升序（FIFO）。
4. **slot() 现算**（§5.4）：逐候选分配资源；无槽 ⇒ 更新 `queueReason`（`budget:hub_live` / `budget:peer_cwd` / `budget:peer_hour` / `budget:subagent_conc` / `budget:goal_parallel`）并**保持 queued**（不写失败）。
5. **派发**：
   - `kind:"subagent"`：把所有槽位允许的候选**一次** `ctx.executeTool("subagent", {async:true, tasks:[...]})` 批量提交（`buildSubagentArgs`，见 §6.3）；`leased → delivered`，回填 `dispatch.runId`（取 `details` 里对应 task 的 runId；取不到则 `runId:null` 并在 `details.warnings` 标注 `runId-unresolved`），`dispatch.sentAt`。
   - `kind:"peer"`：逐条（每个 cwd ≤1）`spawnPeer`（新 cwd 无在账会话）或 `mailboxSend({sessionId, id:`${taskId}:a${attempt}`, followUp:true})`（复用已投 peer）；`leased → delivered`，回填 `sessionId/pid/mailboxFile`。
   - 派发失败：按错误类回 `queued`（retryable）或 `failed`（不可重试），写 audit + `lastError`。
6. **digest**（`protocol.buildDigest`）：满足触发条件（§5.6）⇒ 写 `digests/<goalId>/<seq>.json`，`mailbox-send --session-id <goal.main.sessionId> --id digest:<goalId>:<seq> --from pi-orchestrator --follow-up --pin <≤N 行文本>`；成功后 `digests` 记 `deliveredAt`（失败只记 audit，下轮重发同 seq 内容、同 `--id` 被 mailbox 去重）。
7. **goal 终态**：所有 task 终态 ⇒ `goals/<goalId>.json.state = complete`（无 `failed`/`timed_out`）或 `failed`（有任一 `failed`/`timed_out`），写 audit。

**返回文本（≤20 行硬上限；每行 ≤140 字符）**

```
tick g-20261215-a1b2c3d4: reaped=1 recovered=2 dispatched=3 queued=1 blocked=0
t01 subagent -> delivered run r-1a2b (attempt 1)
t02 subagent -> delivered run r-1a2b (attempt 1)
t03 peer -> queued budget:hub_live (0/3 live)
digest: seq=2 written, delivered (12 lines)
```

**`details`**

```ts
{
  ok: boolean; reason?: string; message?: string;
  goalIds: string[];
  reaped: {taskId: string; to: string; reason: string}[];
  recovered: {taskId: string; status: string}[];
  dispatched: {taskId: string; kind: "subagent"|"peer"; attempt: number; runId?: string|null; sessionId?: string; pid?: number}[];
  queued: {taskId: string; queueReason: string}[];
  digest?: {goalId: string; seq: number; lines: number; delivered: boolean; bytes: number};
  warnings: string[];
}
```

### 2.4 `orch_submit_result`（worker 侧，工具面；与 CLI `result submit` 同一实现）

```
name: "orch_submit_result"
label: "Submit Orchestrator Result"
description: "Write this task attempt's result envelope to the ledger (attempt CAS: the first writer wins and a
  stale attempt is rejected). Use it when a task brief asks you to; summary <=600 chars / <=6 lines."
promptSnippet: "Record this task attempt's result (status/summary/evidence) in the orchestrator ledger."
promptGuidelines: [
  "Call it once, before you finish, with the taskId and attempt from the 【pi:orch:task】 line in your task message.",
  "summary is what the orchestrator and the main session will read: <=6 lines, <=600 chars, facts only.",
  "If you cannot finish, submit status=blocked with a one-line needs in summary instead of failing silently."
]
```

**参数 schema**

| 字段 | 类型 | 必填 | 校验 |
|---|---|---|---|
| `taskId` | string | ✓ | 必须存在 `tasks/<taskId>.json` |
| `attempt` | number | ✓ | 正整数；必须 `=== task.dispatch.attempt`（否则 `reason=stale-attempt`，写 audit `result.rejected`，不改账本） |
| `status` | `"done"\|"blocked"\|"failed"` | ✓ | 枚举 |
| `summary` | string | ✓ | 非空；`>600` 字符或 `>6` 行 ⇒ **截断**并加 `warnings:["summary_truncated"]`（不整条拒，DESIGN §3.1） |
| `evidence` | string[]? | | ≤8 项，每项 ≤200 字符，惯用前缀 `cmd:` / `file:` |
| `artifacts` | string[]? | | ≤8 项，绝对路径（不校验存在，仅截断到 400 字符） |
| `checks` | object? | | `{gate:"pass"\|"fail"\|"skip", cmd?:string(≤200)}` |
| `sideEffects` | `"none"\|"idempotent"\|"applied"`? | | 缺省 `"none"`（P1 加法字段，§7） |
| `needsResumeSchema` | object? | | 仅 `status:"blocked"` 时有意义（≤2 KiB，原样存，不解释） |

**行为**：`validateResult` → CAS 写 `tasks/<taskId>/result.json` → audit `result.submitted` → best-effort `mailbox-send --session-id <orchSessionId> --id result:<taskId>:<attempt> --from pi-orchestrator --follow-up --pin "【pi:orch:result】 <taskId> a<n> <status> <≤200 字摘要>"`（失败只写 audit，不影响落盘）。

**返回文本**：`result recorded: g-…-t03 a1 done (ledger: /…/tasks/g-…-t03/result.json)` 或 `result rejected (stale-attempt): ledger already has a2`。
**`details`**：`{ok, reason?, message?, taskId, attempt, path, warnings: string[], notified: boolean}`

### 2.5 `orch_status`（只读、短输出）

```
name: "orch_status"
label: "Orchestrator Status"
description: "Read-only view of goals/tasks from the ledger: <=20 lines by default, no worker output, no
  thinking, no tool results. Use `pi-orch task show <taskId>` (CLI) for more lines."
promptSnippet: "Show the ledger state of goals/tasks (<=20 lines, read-only)."
```

**参数 schema**：`goalId?: string`、`taskId?: string`、`lines?: number`（4..40，缺省 20）。

**返回文本**（同 `pi-orch status` 的人读面，见 §3）：`goal g-… running 2 done / 1 delivered / 1 queued (of 4)` + 每 task 一行 `t01 done? (unverified): …`（unverified 强制前缀，§7）+ `unverified: 1` 计数行。

**`details`**：`{ok, goals:[{goalId, state, counts:{proposed,queued,leased,delivered,submitted,done,blocked,failed,timed_out,cancelled}, unverified:number, maxDigestSeq:number}], tasks?:[...]}`

### 2.6 命令 `/orch`

```
/orch status [goalId]
/orch task <taskId> [--lines N]
/orch tick [goalId]
/orch recover <goalId>
/orch plan <goalId> <file>
```

- `handler(args, ctx)`：`CommandContext` 有 `ctx.ui.notify`（F3/F4 同类，`pi-peer-agent` 命令即此写法）。
- 实现：`const r = await cliMain(["status", ...tokens], depsFromCtx(ctx))`；`ctx.ui.notify(text, r.code === 0 ? "info" : "error")`。
- `/orch tick` 的例外：CLI 面无 `executeTool` ⇒ **命令与工具走同一入口**：命令里若 `tokens[0]==="tick"` 且 `role === "orchestrator"`，直接调用扩展内的 `runTickTool({ctx, goalId})`（在命令 ctx 里没有 `executeTool` ⇒ `dispatch` 自动降级为 `false`，回一条 `notify: dispatch needs the orch_tick tool (this command only reaps/recovers)`）。**不静默**。
- 参数解析：与 `/spawn` 同风格的简单 tokenizer（`parseCommandArgs` 逐字复用形状，只认 `--lines`）。

### 2.7 `session_start` / `session_shutdown` / `agent_end`

**`session_start(_event, ctx)`**

1. `if (inChildProcess()) return;`（已整包返回，双保险）。
2. `const id = sessionIdentity(ctx)`（F1：`{sessionId, pid, cwd}`）。
3. 算 `role`（§2.0）。
4. `role === "orchestrator"` ⇒ 更新 `orchestrators.json[cwd].lastSeenAt = now`（写失败静默，不抛）。
5. `role === "worker"`：不写任何状态（结果靠 agent_end 兜底或 worker 显式 submit）。

**`session_shutdown()`**：清 `role`、`pendingTaskTag`、任何定时句柄（本包**不**起定时器：定时唤醒用 `pi-auto` 的 `auto_timer`，见 §7）。

**`agent_end(event, ctx)` —— worker 侧兜底捕获（默认开，DESIGN §6 裁定 7）**

触发条件（全部满足才动作）：

1. `!inChildProcess()`（子代理无此钩子，子代理侧靠 brief + tick 超时）；
2. 从 `event.messages`（F5）末尾向前找**最后一条**匹配 `【pi:orch:task】` 的**用户消息**（`role:"user"`），用 `protocol.parseOrchTags` 取出 `{taskId, attempt, goalId?}`；找不到 ⇒ 直接返回（本会话不是 worker）；
3. 读 `tasks/<taskId>.json`：不存在 ⇒ 返回（错误 taskId）；`result.json` 已存在且其 `attempt >= attempt` ⇒ **不覆盖**，直接返回（CAS 保证 + 不覆盖已有 submit）；
4. 取最后一条 `role:"assistant"` 消息的**纯文本块**（拼接 `type:"text"` 块，**不要** toolCall/thinking），trim 后为空 ⇒ 用 `"(no assistant text)"` 占位；截断到 `min(task.budget.maxSummaryChars=600, 6 lines)`；
5. 写 result：`{status:"done", verification:"auto-captured", checks:{gate:"skip"}, submittedBy:"pi-orch@<pid>", sideEffects:"none", summary, evidence:["source: agent_end auto-capture"], artifacts:[]}`，走同一 `writeResultCas`（CAS 失败 ⇒ 只 audit，不重试）；
6. best-effort 通知编排 peer：`mailbox-send --session-id <orch.sessionId> --id result:<taskId>:<attempt> --from pi-orchestrator --follow-up --pin "【pi:orch:result】 <taskId> a<attempt> done(auto) <摘要>"`；
7. 在进程内记 `autoCaptured.add(taskId)` ⇒ 之后 `orch_status`/digest 对它强制 `unverified` 前缀（§7）。

**硬约束（写进代码注释与测试）**：`agent_end` 的 ctx 是 `ExtensionContext`（**无** `executeTool`，F3/F4），所以钩子里只允许 文件 IO + `execFileSync(mailbox-send)`；**绝不在钩子里派发**（派发只在 `orch_tick` 工具里）。

---

## 3. CLI `pi-orch`（`bin/pi-orch.mjs` → `src/cli.mjs`）

```
pi-orch goal add   --file <goal.json|-> [--json]
pi-orch goal show  <goalId> [--json]
pi-orch plan       --goal <goalId> --file <dag.json|-> [--json]
pi-orch task list  --goal <goalId> [--state S] [--json]
pi-orch task show  <taskId> [--lines N] [--json]
pi-orch result submit --task <taskId> --attempt <n> (--file <result.json|-> | --summary TEXT [--status S]) [--json]
pi-orch digest build --goal <goalId> [--json]      # 只算落盘，不发 mailbox
pi-orch digest mark  --goal <goalId> --seq <n> [--delivered|--failed] [--json]
pi-orch tick       [--goal <goalId>] [--no-dispatch] [--json]
pi-orch recover    --goal <goalId> [--json]
pi-orch status     [--goal <goalId>] [--task <taskId>] [--lines N] [--json]
pi-orch --help | --version
```

（`--json` 位置任意：与 `pi-peer-agent.mjs` 同一 `parse(argv)` 风格——只认 `--flag value` / `--flag=value` / 布尔 flag；未知 flag 或位置参数 ⇒ 用法错 2。）

### 3.1 逐子命令语义

| 子命令 | 必填 | 读/写 | 前置失败（exit 3） |
|---|---|---|---|
| `goal add --file` | `--file`（`-` = stdin，≤8 KiB） | 写 `goals/<goalId>.json`（`goalId` 缺则由 CLI 生成）；`state:"open"` | 文件读不到/JSON 坏 → **2**；`objective` 空或 >2000 → **2**；goal 已存在且 `main.sessionId` 不同 → 3 |
| `goal show <goalId>` | 位置参数 | 只读 | goal 不存在 → 3 |
| `plan --goal --file` | 两个 | 写 briefs + tasks（同 `orch_plan` 全部硬闸） | goal 不存在 → 3；goal `state ∈ {complete,failed,cancelled}` → 3；闸不过 → 3（`reason` 具体） |
| `task list --goal` | `--goal` | 只读 | goal 不存在 → 3 |
| `task show <taskId> [--lines N]` | 位置 | 只读；输出**≤N 行**（缺省 20，上限 40）：task 头 + result 摘要（不打印 brief 全文、不打印 evidence 之外的 worker 输出） | task 不存在 → 3 |
| `result submit` | `--task` + `--attempt` + (`--file` 或 `--summary`) | 写 `tasks/<taskId>/result.json`（attempt CAS） | task 不存在 → 3；`attempt !== task.dispatch.attempt` → 3（`reason:"stale-attempt"`）；`--file` JSON 不符 schema → 2；`--status` 非枚举 → 2 |
| `digest build --goal` | `--goal` | 写 `digests/<goalId>/<seq>.json`（`seq = max+1`），**不发 mailbox** | goal 不存在 → 3；无任何终态任务 → 3（`reason:"nothing-to-digest"`） |
| `digest mark --goal --seq` | 两个 | 更新该 digest 的 `deliveredAt`/`deliveryError` | digest 不存在 → 3 |
| `tick [--goal] [--no-dispatch]` | — | reaper + recover + digest build（+ 若有在账编排会话且 `--no-dispatch` 未给则尝试 mailbox 通知）；**不派发**（派发只在工具内，见 §6.4 约束说明） | goal 不存在 → 3 |
| `recover --goal` | `--goal` | 只读扫盘 + 修正状态（幂等） | goal 不存在 → 3 |
| `status` | — | 只读；人读 ≤N 行 | `--goal`/`--task` 不存在 → 3 |

### 3.2 `--json` stdout 契约（严格）

- **stdout 恰好一行**：`JSON.stringify(payload) + "\n"`，无其它输出；所有人类日志/告警只在 `stderr`（与 F7 同口径）。
- 成功：

```json
{"ok":true,"command":"tick","protocolVersion":1,"data":{...}}
```

- 失败（exit 非 0，任何退出码）：

```json
{"ok":false,"command":"result submit","reason":"stale-attempt","message":"ledger already has attempt 2","exitCode":3}
```

- `data` 形状 = 对应 `src/*.mjs` 的返回对象（§4）：`goal add → {goalId, path, state}`、`plan → {goalId, created[], ready[], waiting[], warnings[], maxDepthUsed}`、`task list → {goalId, tasks:[{taskId, state, kind, role, attempt, queueReason?, summarySha?}]}`、`task show → {task, result?}`、`result submit → {taskId, attempt, path, warnings[]}`、`digest build → {goalId, seq, path, lines, bytes, text}`、`digest mark → {goalId, seq, deliveredAt?, deliveryError?}`、`tick → {goalId?, reaped[], recovered[], digests[], queued[]}`、`recover → {goalId, fixed[], untouched[]}`、`status → {goals:[...]}`。
- **禁止**：`--json` 时把 worker 的 `brief`/`evidence`/`artifacts` 全文打进 stdout（`task show --json` 只给 `result.summary`/`evidence`/`artifacts` 的既有字段，不做额外展开）。
- 未给 `--json`：人读文本（≤N 行 / 每条命令的固定模板，见各子命令行），**仍然** stdout，只有错误消息走 stderr + 退出码。

### 3.3 退出码（对齐 F7/F9 的统一口径）

| 码 | 含义 | 本 CLI 的判据 |
|---|---|---|
| `0` | 成功（含 `--help`/`--version`/幂等无变化） | 操作完成，状态如预期 |
| `2` | 用法错 / 输入不合法 | 未知子命令或 flag、缺必填、值域非法、互斥参数、JSON 解析失败、schema 不符、枚举越界、超长（objective >2000、brief 超上限） |
| `3` | 前置不满足 | 实体不存在（goal/task/digest）、状态机白名单拒绝、attempt CAS 冲突、goal 已终态/被锁、预算硬闸拒绝（maxTasks/深度/peer-same-cwd）、`name register` 里找不到编排会话导致无法通知、`nothing-to-digest` |
| `4` | 环境不可用 | 状态根写不进（`writeJsonAtomic` 返回 false 且无法建目录）、`mailbox-send` 不存在（ENOENT）或一条都没写进去、`pi-peer-agent` 不可用、读不到 `agentDir` |

- `bin/pi-orch.mjs` 顶层：`try { process.exitCode = (await main(...)).code } catch { stderr 一行; process.exitCode = 4 }`（与 `pi-peer-agent.mjs:252-257` 同形）。
- **约定**：`ok:false` 的 `exitCode` 字段与真实退出码一致（测试断言这一条）。

---

## 4. `src/*.mjs` 模块导出函数签名与依赖

依赖方向（严格单向，禁止反向 import；`paths.mjs` 是叶子）：

```
paths.mjs
   ↑        ↑
protocol ← ledger ← budget
   ↑        ↑       ↑
   └────────┴───────┴── dispatch ──┬── recover
                                   └── reaper
                                     ↑
                                    cli.mjs ← bin/pi-orch.mjs
                                    extensions/pi-orchestrator.ts
```

所有模块：**纯 Node、零宿主 import、失败不抛**（返回 `{ok:false, reason, message}` 或 `undefined`，与 F1/F2 同口径）。时钟一率由参数注入（`now = Date.now()`），测试用假时钟。

### 4.1 `src/paths.mjs`（叶子）

```js
export const STATE_SUBDIR = ["state", "orchestrator"];
export function orchRoot(env = process.env): string            // <agentDir(env)>/state/orchestrator
export function goalsDir(env): string                          // orchRoot/goals
export function goalFile(goalId, env): string                  // goals/<goalId>.json
export function tasksDir(env): string                          // orchRoot/tasks
export function taskFile(taskId, env): string                  // tasks/<taskId>.json
export function resultFile(taskId, env): string                // tasks/<taskId>/result.json
export function taskDir(taskId, env): string                   // tasks/<taskId>
export function briefFile(taskId, env): string                 // briefs/<taskId>.md
export function digestsDir(goalId, env): string                // digests/<goalId>
export function digestFile(goalId, seq, env): string           // digests/<goalId>/<seq:04d>.json
export function orchestratorsFile(env): string                 // orchestrators.json
export function auditFile(env): string                         // audit.log
export function lockFile(taskIdOrGoal, env): string            // <dir>/.<id>.lock（CAS 锁目录）
```
- 实现要点：`orchRoot` 只调 `agentDir(env)` + `path.join`（F1）；**本文件是全包唯一出现 `"state","orchestrator"` 字面量的地方**（G2 marker 命中面，§1 机检）。

### 4.2 `src/protocol.mjs`（叶子，零内部依赖）

```js
export const ORCH_PROTOCOL_VERSION = 1;
export const TAGS = { goal: "【pi:orch:goal】", task: "【pi:orch:task】", result: "【pi:orch:result】", digest: "【pi:orch:digest】" };
export const LIMITS = {
  objectiveChars: 2000, titleChars: 80, summaryChars: 600, summaryLines: 6,
  digestLines: 12, digestLineChars: 140, digestBytes: 2560,
  briefSubagentBytes: 12 * 1024, briefPeerBytes: 32 * 1024,
  evidenceMax: 8, artifactMax: 8, acceptanceMax: 8, writeScopeMax: 16,
  taskIdPattern: /^t\d{2}$/, taskIdFull: /^g-\d{8}-[a-z0-9]{8}-t\d{2}$/, goalIdPattern: /^g-\d{8}-[a-z0-9]{8}$/,
};

export function formatTaskTag({ taskId, attempt, goalId }): string
// "【pi:orch:task】 id=g-20261215-a1b2c3d4-t03 attempt=1 goal=g-20261215-a1b2c3d4"
export function formatGoalTag({ goalId, ledgerPath, objective }): string
export function formatResultNotice({ taskId, attempt, status, summary }): string   // ≤200 字摘要
export function parseOrchTags(text): { kind: "goal"|"task"|"result"|"digest", taskId?: string, attempt?: number, goalId?: string, seq?: number } | undefined
export function validateGoal(input, { now }): { ok: true, value: Goal } | { ok: false, reason, message }
export function validatePlan({ goal, tasks, existingTaskIds }): { ok: true, value: NormalizedTask[], ready: string[], waiting: string[], warnings: string[], maxDepthUsed: number } | { ok: false, reason, message }
export function validateResult(input, { task, now }): { ok: true, value: ResultEnvelope, warnings: string[] } | { ok: false, reason, message }
export function formatDigest({ goal, tasks, seq, unverifiedTaskIds, maxLines }): { text: string, lines: number, bytes: number, truncated: boolean }
export function clampSummary(text, { maxChars = LIMITS.summaryChars, maxLines = LIMITS.summaryLines }): string
```

`formatDigest` 的硬截断（DESIGN §3.3 / 测试点）：行数 `≤ min(goal.budget.maxDigestLines ?? 12, 12)`（**MAX 硬顶 12**，budget 只能调小不能调大）、每行 `≤140` 字符（超出以 `…` 截）、总字节 `≤2560`（超出则丢"最不重要的尾部"：先丢 `- tNN running` 行，再截 `next:`，并在末行加 `(+K more)`）。空夹具/无终态 ⇒ `text: ""`，调用方不发。

Digest 模板（每行示例）：

```
【pi:orch:digest】 goal=g-… seq=2 state=running(3/5)
- t01 done: <一行摘要> [artifacts: /abs/log.txt]
- t02 blocked: 需要 <一件人事> | evidence: cmd: npm test
- t03 done? (unverified): <摘要>          ← auto-captured 强制 `done? (unverified)` 前缀
- t04 running: 12m (attempt 1)
next: <一句话或 无>
ledger: /home/…/state/orchestrator/goals/g-….json
```

### 4.3 `src/ledger.mjs`（依赖 `paths`，可依赖 `protocol` 的常量；不得依赖 budget/dispatch）

```js
export const STATES = ["proposed","queued","leased","delivered","submitted","done","blocked","failed","timed_out","cancelled"];
export const TERMINAL = new Set(["done","blocked","failed","timed_out","cancelled"]);
export const TRANSITIONS = { /* 见 §5.3 白名单 */ };
export function canTransition(from, to): boolean
export function withLock(lockPath, fn, { now, staleMs = 5000, retries = 20 }): { ok: boolean, value?: any, reason?: string }
// 目录锁：fs.mkdirSync(lockPath) 成功即持锁；冲突则退避重试；staleMs 过期锁视为残留并删除（只删 mtime 超期者）
export function appendAudit(event, { env, now }): boolean
// JSONL 一行；写前调 kit.rotateLogUnique(auditFile(env), 2MiB, 7d, now)（F1）
export function readGoal(goalId, { env }): Goal | undefined
export function writeGoal(goal, { env }): boolean              // writeJsonAtomic（失败 false）
export function listGoals({ env }): Goal[]
export function readTask(taskId, { env }): Task | undefined
export function listTasks({ goalId, env }): Task[]              // 目录扫 + 按 taskId 排序
export function writeTask(task, { env }): boolean
export function transitionTask(taskId, to, { reason, actorSessionId, patch, env, now }): { ok: true, task } | { ok: false, reason, message }
// 单点写入口：读 → canTransition → 合并 patch → 附 timestamps → writeJsonAtomic → appendAudit；全部在 withLock 内
export function readResult(taskId, { env }): ResultEnvelope | undefined
export function writeResultCas(taskId, envelope, { env, now }): { ok: true, path } | { ok: false, reason, message }
// 锁内：读现有 result；不存在 ⇒ 写；存在且 existing.attempt >= envelope.attempt ⇒ { ok:false, reason:"stale-attempt"|"duplicate" }
export function readDigest(goalId, seq, { env }): Digest | undefined
export function listDigests(goalId, { env }): Digest[]
export function writeDigest(digest, { env }): boolean
export function readOrchestrators({ env }): Record<string, OrchestratorEntry>
export function upsertOrchestrator(cwd, entry, { env }): boolean   // 读-改-写，失败 silent
export function removeOrchestrator(cwd, { env }): boolean
```
- **失败口径**：读失败 → `undefined`；写失败 → `false`（不抛）；`transitionTask` 的非法迁移必须返回 `{ok:false}` **且** 写一行 `audit: transition.rejected`（DESIGN §3.2）。
- **禁止**：`ledger.mjs` 里出现 `writeFileSync + renameSync`（机检会当成第二份原子写，必须走 `writeJsonAtomic`，F2）。

### 4.4 `src/budget.mjs`（依赖 `paths`；注入读数，不自己 spawn 进程除只读探测）

```js
export function readHubFacts({ env, now, exec }): HubFacts
// HubFacts = { maxLive:number, maxLiveSource:"env"|"settings"|"default", liveSessions:number|null,
//              liveSource:"hub-status"|"presence"|"unknown", available:number|null }
// ① 依次取 PI_HUB_MAX_LIVE → ${PI_HUB_CONFIG_DIR:-~/.config/pi-hub}/settings.json 的 maxLive → 3（F11）
// ② liveSessions：优先 `pi-hub status --json` 的 .health.liveSessions（F11）；CLI 不可用/超时(1.5s)/非 0 退出 ⇒
//    退化为 mailbox presence 里 heartbeatAt<90s 且 (boot===true || labels 含 boot:*||role:hub) 的条目数；
//    两条都拿不到 ⇒ liveSessions:null, available:null（调用方按 available??0 保守处理）
export function readPeerAgentFacts({ env, now }): { spawnsLastHour:number, maxPerHour:number, maxPeersPerCwd:number, maxDepth:number }
// spawnsLastHour：读 state/session-spawn/spawns/*.json，按 F8 口径（reused!==true && at∈[now-1h,now]）现算
export function readPresence({ env, now }): PresenceEntry[]      // 只读 mailbox presence（不写）
export function livePeersInCwd(cwd, presence, { selfPid, now }): number   // 同 cwd 心跳<90s 条数（排除 selfPid）
export function countOrchestratorInFlight(tasks, goalId): { inFlight:number, subagentInFlight:number, peerLeased:number }
export function slot({ tasks, goal, facts, now }): SlotReport
// SlotReport = {
//   hub: { maxLive, liveSessions, available, ok:boolean, reason?:string },
//   peerPerCwd: Record<cwd, { live:number, cap:number, ok:boolean }>,
//   peerHour: { spawnsLastHour, maxPerHour, reserved:number, available:number, ok:boolean },
//   subagent: { inFlight:number, cap:number, ok:boolean },
//   goalParallel: { inFlight:number, cap:number, ok:boolean },
// }
export function pickDispatchable(tasks, slotReport, limit): { allowed: Task[], queued: {taskId, queueReason}[] }
export const QUEUE_REASONS = ["deps","budget:subagent_conc","budget:peer_cwd","budget:hub_live","budget:peer_hour","budget:goal_parallel","retry_backoff"];
```
- **`slot()` 的精确公式见 §5.4**（P0 裁决）；函数本身**不缓存**（每次 tick 现算，DESIGN §3.4）。
- `exec` 可注入（测试用桩）；实现用 `execFileSync("pi-hub", ["status","--json"], {timeout: 1500, encoding:"utf8"})`，失败静默退化。
- **不得**写任何文件（`budget.mjs` 只读）。

### 4.5 `src/dispatch.mjs`（依赖 `paths`/`ledger`/`protocol`；纯封装 + 可注入 `runCli`/`spawnProvider`）

```js
export function mailboxSendArgv({ sessionId, id, from = "pi-orchestrator", text, followUp = true, pin = true }): string[]
// ["--session-id", sid, "--id", id, "--from", from, "--follow-up", "--pin", text]   ← 位置/形状见 §6.1
export function sendViaMailbox(args, { env, runCli, timeoutMs = 20000 }): { ok:boolean, reason?:string, message?:string, exitCode?:number, stdout?:string, stderr?:string }
// 默认 runCli = execFileSync("mailbox-send", argv, {env, timeout, encoding:"utf8", stdio:["ignore","pipe","pipe"]})
// exit 0 → {ok:true, stdout}; 3 → {ok:false, reason:"no-recipient"|"wrong-instance", exitCode:3}; 4 → {ok:false, reason:"mailbox-unavailable", exitCode:4}; ENOENT → reason:"mailbox-missing"
export function spawnPeerFromProvider({ cwd, kickoff, goal, source = "tool", parentSessionId, from }, { provider, env }): { ok:boolean, reason?:string, message?:string, sessionId?:string, pid?:number, source:"provider"|"cli" }
// provider = lookupSpawnProvider() 结果（F6）；无 provider ⇒ 退 CLI（runCli("pi-peer-agent", ["--cwd",cwd,"--kickoff-file",tmp,"--json",...])）
export function buildSubagentArgs({ tasks, goal }): { async: true, tasks: { agent:string, task:string, label:string, cwd?:string }[] }
export function buildTaskPrompt(task, goal, { ledgerRoot }): string
// 首行固定 `【pi:orch:task】 id=<taskId> attempt=<n> goal=<goalId>` + 第二行 briefPath + 正文 brief 全文 + 末行结果提交指令
export function notifyResult({ task, result, orchSessionId, env, runCli }): boolean
export function deliverDigest({ goal, seq, text, env, runCli }): { ok:boolean, reason?:string, message?:string }
```
- 这一层**不碰账本状态**（state 迁移由调用方 `orch_tick` 做），只做"发出去/怎么发"。
- **不直接写 `mailbox` 的 `inbox/`**（F9 + ownership 单写者）：投递只经 `mailbox-send`；peer 拉起只经 provider/CLI（F6/F7）；subagent 只经宿主 `ctx.executeTool`（§6.3）。

### 4.6 `src/recover.mjs`（依赖 `ledger`/`protocol`）

```js
export function recoverGoal(goalId, { env, now, actorSessionId }): { ok:boolean, reason?:string, message?:string, fixed: {taskId, from, to, reason}[], untouched: string[], unverified: string[] }
// 1) 扫 tasks/*/result.json：task.state ∈ {delivered,submitted} 且 result.attempt === task.dispatch.attempt
//    ⇒ 按 result.status 推进到 done|blocked|failed（写 audit reason:"recover"）；attempt 不符 ⇒ untouched + audit result.mismatch
// 2) 不重投任何已 delivered 的任务（只读，不 dispatch）
// 3) leased 且租约未过期 ⇒ untouched（不抢）
// 4) 幂等：重复跑返回 fixed:[] 
export function reconstructKickoff(goalId, { env }): string   // 新编排 peer 的 kickoff 正文：goal packet 摘要 + ledger 路径 + recover 指令
```

### 4.7 `src/reaper.mjs`（依赖 `ledger`/`budget`）

```js
export function reapGoal(goalId, { env, now, presence }): { ok:boolean, reason?:string, reaped: {taskId, from, to, reason}[], touched: string[] }
// leased & lease.expiresAt < now      ⇒ leased→queued(queueReason="retry_backoff", 不计 attempt)
// delivered & now > deliveredAt+deadlineMs ⇒ 见 §5.5 的超时裁决：
//     kind:subagent 且 attempts<maxAttempts 且 lastError 空 ⇒ delivered→queued(queueReason="retry_backoff")
//     否则 ⇒ delivered→timed_out（终态）
// peer 会话提前消失探测（P2，不在 M0）：无 presence 证据时一律等 deadline
export function expireLeases({ env, now }): number   // 跨 goal 便捷面（tick 用）
```

### 4.8 `src/cli.mjs`

```js
export async function main(argv, deps = {}): Promise<{ code: 0|2|3|4, stdout: string, stderr: string, json?: object }>
// deps = { env?, now?, exec?, runCli?, provider?, stdinText?, cwd? }   （全部可注入；测试不碰真实 inbox/名册）
```

- `bin/pi-orch.mjs` 只做 `process.exitCode = (await main(process.argv.slice(2))).code`，并把 `stdout`/`stderr` 写出。

---

## 5. 账本 schema、CAS、状态机与 P0 裁决

状态根（唯一写者：`pi-orchestrator`，见 §1 机检登记）：

```
<agentDir>/state/orchestrator/
  goals/<goalId>.json
  tasks/<taskId>.json
  tasks/<taskId>/result.json
  briefs/<taskId>.md
  digests/<goalId>/<seq:04d>.json
  orchestrators.json
  audit.log
  .<id>.lock/            # 目录锁（CAS 临界区；持锁即存在，5s 残留自愈）
```

`<agentDir>` = `pi-plugin-kit.agentDir(env)`（`PI_CODING_AGENT_DIR` 优先，F1）⇒ **测试隔离靠 env，不新增 env 开关**。

### 5.1 Goal 记录 `goals/<goalId>.json`

| 字段 | 类型 | 必填 | 校验 / 说明 |
|---|---|---|---|
| `protocolVersion` | `1` | ✓ | 必须严格 `=== 1`；读到别的版本 ⇒ `readGoal` 返回 `undefined` + audit `schema.unsupported` |
| `goalId` | string | ✓ | `^g-\d{8}-[a-z0-9]{8}$`；== 文件名去 `.json` |
| `main` | object | ✓ | `{ sessionId: string(非空) \| null, pid: number(正整数) \| null, cwd: string(绝对路径) }` |
| `objective` | string | ✓ | `1..2000` 字符（trim 后）；**落盘原文不截断**（超限即拒，见 §2.1） |
| `constraints` | string[] | ✓ | `0..12` 项，每项 `≤200` 字符（缺省 `[]`） |
| `acceptance` | string[] | ✓ | `0..8` 项，每项 `≤200` 字符（缺省 `[]`） |
| `budget` | object | ✓ | `{ maxMinutes:1..480, maxTasks:1..32, maxParallel:1..8, maxDigestLines:4..12 }`；缺省 `{60,16,4,12}`；`maxDigestLines` 上限 **12**（硬顶，DESIGN §3.3） |
| `createdAt` / `updatedAt` | ISO-8601 UTC(`…Z`) | ✓ | 毫秒精度（`pi-mailbox/contract.md` §3 口径） |
| `state` | enum | ✓ | `open \| running \| complete \| failed \| cancelled` |
| `lastDigestSeq` | integer | ✓ | 缺省 `0`；只增 |
| `revision` | integer | ✓ | 缺省 `1`；每次 `delegate_goal` 追加 +1（做 mailbox `--id` 的 `goal:<id>:<rev>` 后缀） |
| `source` | `"delegate_goal"\|"cli"` | ✓ | 审计用 |

Goal 状态白名单：`open → running`（首个 task 进入 proposed）；`running → complete | failed | cancelled`；`open → cancelled`。`complete/failed/cancelled` 为终态（不可回）。

### 5.2 Task 记录 `tasks/<taskId>.json`

`taskId` = `${goalId}-${id}`（例 `g-20261215-a1b2c3d4-t03`）；**续派**的新 task id 形如 `g-…-t03-r1`（见 §5.5，白名单正则 `^g-\d{8}-[a-z0-9]{8}-t\d{2}(-r\d+)?$`）。

| 字段 | 类型 | 必填 | 校验 / 说明 |
|---|---|---|---|
| `protocolVersion` | `1` | ✓ | 严格 `=== 1` |
| `taskId` | string | ✓ | 上述正则；== 文件名 |
| `goalId` | string | ✓ | 必须等于 `taskId` 的前缀 goal 部分，且对应 `goals/<goalId>.json` 存在 |
| `title` | string | ✓ | `1..80` 字符 |
| `kind` | `"subagent"\|"peer"` | ✓ | — |
| `role` | `"researcher"\|"worker"\|"reviewer"` | ✓ | 传给 `subagent.tasks[].agent`（§6.3） |
| `deps` | string[] | ✓ | 元素必须是**同 goal 已存在 taskId 或本批 taskId**；无自环；无环（写前 DFS）；深度 ≤2（`proposed` 时校验） |
| `priority` | integer | ✓ | `0..9`，缺省 5（大者优先） |
| `spec` | object | ✓ | `{ briefPath: string(绝对路径，必须 === briefFile(taskId)), briefSha256: hex64, acceptance: string[], writeScope: string[], justification?: string }` |
| `target` | object | ✓ | `{ cwd: string(绝对路径), transport: "subagent"\|"hub" }`；`kind:"peer"` ⇒ `transport:"hub"`；`kind:"subagent"` ⇒ `transport:"subagent"` |
| `dispatch` | object \| null | ✓ | 未派 ≈ `null`；派过则 `{ attempt:1..3, idempotencyKey: string(`<taskId>:a<attempt>`), deliverAs:"followUp"\|"kickoff", sentAt: ISO\|null, runId?: string\|null, sessionId?: string\|null, pid?: number\|null, mailboxFile?: string\|null }` |
| `budget` | object | ✓ | `{ deadlineMs:60000..43200000, maxAttempts:1..3, maxSummaryChars:200..600, maxDigestLines? 禁用 }`（无 `maxDigestLines`；摘要长度只由 `maxSummaryChars` 管） |
| `lease` | object \| null | ✓ | `{ holder: "orch:<sessionId>", acquiredAt: ISO, expiresAt: ISO }`；`expiresAt - acquiredAt = min(5min, deadlineMs)`（DESIGN §3.5） |
| `queueReason` | string \| null | ✓ | 仅 `state==="queued"` 时有值，取自 `QUEUE_REASONS`（§4.4） |
| `state` | enum(10) | ✓ | §5.3 |
| `result` | object \| null | ✓ | `{ path: resultFile(taskId), status: "done"\|"blocked"\|"failed", summary: string(≤600), sha256: hex64, verification: "worker-submitted"\|"auto-captured" }` |
| `lastError` | object \| null | ✓ | `{ class: "spawn"\|"delivery"\|"execution"\|"timeout"\|"invalid_result", reason: string(≤80), retryable: boolean, at: ISO }` |
| `resumedFrom` | string? | | 仅续派 task 有：被 `blocked` 的原 taskId（`spec` 外放，便于 `orch_status` 单行展示） |
| `timestamps` | object | ✓ | `{ proposedAt: ISO, queuedAt: ISO\|null, deliveredAt: ISO\|null, submittedAt: ISO\|null, finishedAt: ISO\|null }` |

**校验规则（写前 `writeTask` 内强制）**

1. 所有 ISO 时间戳必须匹配 `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`（`new Date().toISOString()` 形状）。
2. `state === "delivered"` ⇒ `dispatch.sentAt !== null && timestamps.deliveredAt !== null`。
3. `state ∈ TERMINAL` ⇒ `timestamps.finishedAt !== null`。
4. `state === "submitted"` ⇒ `result !== null`。
5. `kind:"peer"` 且 `target.cwd realpath === goal.main.cwd realpath` ⇒ `spec.justification` 非空。
6. 任何字段名 `model` **不允许存在**（本包不写模型字段；见 §8 风险 R7 的契约说明）。`writeTask` 遇未知顶层键 ⇒ 拒写（`reason:"unknown-field"`），避免 schema 漂移。

### 5.3 状态机（合法迁移白名单）

```js
export const TRANSITIONS = {
  proposed:  ["queued", "cancelled"],
  queued:    ["leased", "cancelled"],
  leased:    ["delivered", "queued", "failed", "cancelled"],
  delivered: ["submitted", "timed_out", "queued", "failed", "blocked", "cancelled"],
  submitted: ["done", "blocked", "failed"],
  done: [], blocked: [], failed: [], timed_out: [], cancelled: [],
};
```

- **迁移的触发者与前置**（等同 `ledger.transitionTask` 的调用点，逐一对应 DESIGN §3.2）：

| from → to | 触发 | 前置 / 副作用 |
|---|---|---|
| `proposed → queued` | `orch_tick` | deps 全 `done`；写 `queueReason:"deps"`（首写）或沿用 |
| `queued → leased` | `orch_tick` | `slot()` 允许 + `withLock` 成功；写 `lease`、`dispatch.attempt = (prev??0)+1`、`idempotencyKey` |
| `leased → delivered` | `orch_tick`（派发成功） | 写 `dispatch.sentAt/runId|sessionId|pid/mailboxFile`、`deliveredAt`；清 `lease`；清 `queueReason` |
| `leased → queued` | `orch_tick` / `reaper` | 租约过期（不计 attempt）**或**派发失败可重试（计 attempt）；写 `queueReason:"retry_backoff"` / 具体预算原因 |
| `leased → failed` | `orch_tick` | 派发失败 retryable=false 或 attempt 已耗尽；`lastError.class="spawn"|"delivery"` |
| `delivered → submitted` | `orch_tick` / `recover` | `result.json` 出现且 `result.attempt === dispatch.attempt` |
| `delivered → timed_out` | `reaper` | `now > deliveredAt + deadlineMs` **且**不可自动重试（见 §5.5） |
| `delivered → queued` | `reaper` | 超时但可安全重试：`kind:"subagent" && attempt < maxAttempts && !blocked-by-writeScope` |
| `delivered → blocked` | `reaper` 或 worker | worker 直接报 `blocked` 时走 `delivered→submitted→blocked`（统一路径）；本行仅用于"peer 会话已消失且需人裁"（`lastError.class="timeout"`，`reason:"peer-gone"`） |
| `submitted → done|blocked|failed` | `orch_tick` / `recover` | 按 `result.status` 映射；写 `result` 对象 + `submittedAt` + `finishedAt` |
| `* → cancelled` | 主会话 `delegate_goal` 取消（M0 仅 CLI `goal cancel` 预留，不入 M0 工具面） | 仅非终态可迁 |
| **非法** | — | `transitionTask` 返回 `{ok:false, reason:"illegal-transition"}` 并写 audit `transition.rejected`（**不改文件**） |

- **终态不可逆**：`TERMINAL` 集合内任何迁移都非法（`canTransition(done, anything) === false`）。
- **只有编排 peer 改 `tasks/<taskId>.json`**；worker 只能经 CAS 写 `result.json`（`writeResultCas`）；主会话只写 `goals/*.json`（且仅 `constraints/acceptance/budget/revision` 与取消）。

### 5.4 裁决 P0-2：`slot()` 公式（写死，不含糊）

记 `inFlight` 任务集合：`tasks.filter(t => t.state === "delivered" || t.state === "leased")`。
"占槽"与"不占槽"逐资源列死：

| 资源 key | 读数来源 | 占槽判定（**谁算**） | 不占槽（**谁不算**） | 可用量公式 | 缺槽时 `queueReason` |
|---|---|---|---|---|---|
| `hub live` | `maxLive`：`PI_HUB_MAX_LIVE` → hub `settings.json.maxLive` → 3；`liveSessions`：`pi-hub status --json .health.liveSessions` → 退 presence(boot/hub, heartbeat<90s) → `null`（F11） | ① 每个 `kind:"peer"` 且 `state ∈ {delivered}` 的 task 计 **1**；② `state === "leased"` 的 peer 任务也计 **1**（**预扣**，防两进程并发 tick 双发超 maxLive）；③ 本编排 peer 自身：**不额外加**——它若由 hub 拉起已含在 `liveSessions` 里；`liveSessions === null`（读数失败）时**保守取 `available = 0`** | `kind:"subagent"` 全部；peer 的终态任务；`state ∈ {proposed, queued}` | `available = maxLive - liveSessions - peerInFlight`（`peerInFlight` = 本编排各 goal 里 peer 的 `leased|delivered` 数，但**已被 `liveSessions` 计入的部分不重复扣**：取 `max(0, liveSessions - baselinePeers)`，其中 `baselinePeers = 本编排账本内 peer 的 leased|delivered 数`，实现为 `available = maxLive - max(liveSessions, peerInFlight)`） | `budget:hub_live` |
| `peer cwd` | `livePeersInCwd(cwd)` = presence 里同 cwd、`heartbeatAt<90s`、`pid !== selfPid` 的条目数 | 同 cwd 的 `kind:"peer"` 且 `state ∈ {leased, delivered}` 计 **1**（预扣含 leased） | subagent；终态 | `cap = min(PI_SPAWN_MAX_PEERS_PER_CWD ?? 2, 2) - 1 = 1`（**给主会话留 1**）；`available = cap - max(livePeersInCwd, peerInFlightInCwd)` | `budget:peer_cwd` |
| `peer hour` | `spawnsLastHour` = `state/session-spawn/spawns/*.json` 中 `reused!==true && at∈[now-1h,now]`（F8 同式）；`maxPerHour = PI_SPAWN_MAX_PER_HOUR ?? 4` | **每个 `kind:"peer"` 且 `dispatch.sentAt === null` 的 `leased` 任务计 1**（预扣；已 `delivered` 的 peer 已在 ledger 里，不重复扣） | `delivered` 的 peer（已由 ledger 计入）；subagent 全部 | `available = maxPerHour - spawnsLastHour - peerLeasedUnsent` | `budget:peer_hour` |
| `subagent conc` | 账本内派生（不依赖宿主内部计数） | 本 goal 内 `kind:"subagent" && state === "delivered"` 计 **1**（`leased` 未投出**不算**——它还没占宿主的并发） | `leased`；`submitted` 与终态 | `cap = min(3, goal.budget.maxParallel)`（**编排自限 3，给主会话留 1**）；`available = cap - subagentDeliveredInGoal` | `budget:subagent_conc` |
| `goal parallel` | 账本内派生 | 本 goal 内 `state ∈ {leased, delivered}` 全部计 **1**（跨 kind） | 终态 | `available = goal.budget.maxParallel - goalInFlight` | `budget:goal_parallel` |
| 队列硬顶 | 账本计数 | — | — | `tasks(goal) ≤ goal.budget.maxTasks`；每编排 peer `queued`（跨 goal）`≤ 32` | 超限：`orch_plan`/`delegate_goal` 直接拒（exit 3），不入队 |

**"一任务同时受多资源约束 ⇒ 全部 available ≥ 1 才准 `queued → leased`"**；`pickDispatchable` 按优先级遍历，每个候选从**局部剩余可用量**里扣，确保一次 tick 内不超发。

**额外硬规则（来自 RESEARCH 二·4 的 P1 裁决，写进 `pickDispatchable`）**：
- 同 cwd、`writeScope` 相交的两个**写任务**（`role === "worker"`）不得同时 `delivered`：若已有相交者 in-flight ⇒ 后者 `queueReason:"budget:goal_parallel"`（M0 用"串行化"实现，不做 worktree 隔离）。
- `orchestratorSelfReserve` 不加常量：编排 peer 自己是否占 hub 槽由 `liveSessions` 反映（避免双重计数导致永远 0 可用）。

### 5.5 裁决 P0-1：`blocked` 语义（终态 + 新 task 续派，方案 B）

**裁决：M0 把 `blocked` 保持为终态**（`TERMINAL` 含 `blocked`，不可迁回 `queued`）。理由（对齐 RESEARCH 二·1 的两案并选"改动小 + 状态机不发散"的一案）：

1. DESIGN §3.2 已写"终态：`done | blocked | failed | timed_out | cancelled`；终态不可逆"，用户的 §6 裁定没有否决这一条；
2. 恢复若允许 `blocked → queued`，会让一个 task 有两条"重启"入口（`leased→queued` 与 `blocked→queued`），且需要 `actor`/`decision` 审计字段与"人裁凭据"校验，M0 不引入新概念；
3. 方案 B 的可恢复性由 **续派 task** 承担，语义清晰：原 `blocked` 是「事实记录」，续派是「新决策」——两者各自独立 attempt、独立 result、独立 audit，不需要附加字段。

**恢复路径（M0 唯一合法路径）**

- 主的操作：主会话（或人）读完 digest 的 `- t02 blocked: 需要 <一件人事> | needs: <结构化>` 后，用 `pi-orch plan`（或 `orch_plan`）在同一 goal 下**追加一个续派 task**：
  - `id: "t02-r1"`（局部 id 形态；白名单 `^t\d{2}(-r\d+)?$`，由 §2.2 的 `id` 校验放宽为同正则）；
  - `taskId = g-…-t02-r1`；
  - 记录 `resumedFrom: "g-…-t02"`（task 顶层可选字段），`deps: []`（或原 `deps` 的最终态）；
  - 可选 `blockedNeeds` 由原 task `result.needs` 抄到新 task brief（brief 由编排/主会话重写，指向原 result 指针）；
  - audit 一行 `task.resumed`：`{ ts, goalId, taskId: 新 taskId, from: "blocked", resumedFrom: 原 taskId, reason: "human-decision", actorSessionId }`。
- **`blocked` 的 result 必须带 `needs`**：`result.status === "blocked"` ⇒ `summary` 首行必须是 `needs: <一句话需求>`（校验：缺失时自动前置 `needs: (worker did not state a need)` 并 `warnings:["needs_missing"]`；不拒写）。dim digest 的 `blocked` 行直接取该首行。
- 若主会话想**放弃**：不发续派 task，goal 在其它 task 终态后判 `complete`（有 `blocked` 且无 failed/timed_out ⇒ goal `state:"complete"`，digest 里 `state=complete(blocked) ` 明确标出）——**待裁 Q4**（见 §8）。

**与 `writeScope`/`sideEffects` 的联动**（RESEARCH 二·5/6 的 P1）：`result.sideEffects === "applied"` 且 `status === "failed"` ⇒ `reaper` 不得自动重派（只 `timed_out`/保持 `failed`），并在 digest 标 `needs: 人工确认副作用`。

### 5.6 Result 信封 `tasks/<taskId>/result.json`

| 字段 | 类型 | 必填 | 校验 |
|---|---|---|---|
| `protocolVersion` | `1` | ✓ | 严格 `=== 1` |
| `taskId` | string | ✓ | 必须 === 所在目录名 |
| `attempt` | integer | ✓ | `1..3`；**CAS 键**：只有 `attempt > existing.attempt`（或不存在）才写；相等 ⇒ `duplicate`（`ok:false`，不改文件） |
| `status` | `"done"\|"blocked"\|"failed"` | ✓ | 枚举 |
| `summary` | string | ✓ | 非空；`>600` 字符或 `>6` 行 ⇒ 截断 + `warnings:["summary_truncated"]`（不拒） |
| `evidence` | string[] | ✓ | `0..8` 项，每项 `≤200` 字符；缺省 `[]` |
| `artifacts` | string[] | ✓ | `0..8` 项，绝对路径字符串，`≤400` 字符；缺省 `[]` |
| `checks` | object | ✓ | `{ gate: "pass"\|"fail"\|"skip", cmd?: string(≤200) }`；缺省 `{ "gate": "skip" }` |
| `verification` | `"worker-submitted"\|"auto-captured"` | ✓ | 写入方自报；`auto-captured` 只能由扩展 `agent_end` 钩子写（工具/CLI 面强制 `worker-submitted`，传 `auto-captured` ⇒ 用法错 2） |
| `surfaces`（除 `sideEffects`/`needsResumeSchema` 外的键一律拒） | — | — | 见下 |
| `sideEffects` | `"none"\|"idempotent"\|"applied"` | ✓（可选字段，缺省 `"none"`） | **P1 加法字段**：写入方声明本次执行是否对外部产生了不可逆副作用；缺省 `none`（见 §7 裁决） |
| `needsResumeSchema` | object \| null | ✓（可选，缺省 `null`） | 仅 `status:"blocked"` 时有意义；`JSON.stringify().length ≤ 2048`；原样存（不解释、不校验内部结构） |
| `submittedBy` | string | ✓ | `"pi-orch@<pid>"` 或 `"pi-orch-auto@<pid>"`（auto-captured 用后者） |
| `submittedAt` | ISO | ✓ | `…Z` 毫秒 |

**CAS 与幂等规则（`writeResultCas`）**

1. 临界区 `withLock(lockFile(taskId))`；先在锁内 `readJson(resultFile)`。
2. 不存在 ⇒ `writeJsonAtomic` 写；返回 `{ok:true}`；audit `result.submitted`。
3. 存在且 `existing.attempt > incoming.attempt` ⇒ `{ok:false, reason:"stale-attempt"}`；audit `result.rejected`。
4. 存在且 `existing.attempt === incoming.attempt` ⇒ `{ok:false, reason:"duplicate"}`；audit `result.duplicate`（**保留首次**，DESIGN §5.3）。
5. 存在且 `existing.attempt < incoming.attempt` ⇒ 覆盖写（新 attempt 胜，旧 attempt 由 audit 留痕；旧 result 不备份——audit 里记 `previous:{attempt,status,sha256}`）。
6. 校验失败 ⇒ `{ok:false, reason}`；**零写盘**（阴性控制）。

### 5.7 `digests/<goalId>/<seq:04d>.json`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `protocolVersion` | `1` | ✓ | — |
| `goalId` | string | ✓ | — |
| `seq` | integer | ✓ | 从 1 起，**不等于** 文件名四位补零形式；`seq = goal.lastDigestSeq + 1` |
| `text` | string | ✓ | 已格式化正文（SSOT，可重发） |
| `lines` | integer | ✓ | `≤ 12` |
| `bytes` | integer | ✓ | `≤ 2560` |
| `state` | string | ✓ | 生成时 goal 状态（`open|running|complete|failed`） |
| `taskStates` | object | ✓ | `{ [taskId]: state }` 快照（重发/对账时不重算） |
| `unverified` | string[] | ✓ | `verification==="auto-captured"` 的 done taskId 列表 |
| `createdAt` | ISO | ✓ | — |
| `deliveredAt` | ISO \| null | ✓ | mailbox-send exit 0 后回填 |
| `deliveryError` | string \| null | ✓ | 失败原因（≤200 字符） |

**digest 触发条件**（`orch_tick` 第 6 步；全部条件满足才发，避免刷屏）：至少 1 个 task 在上次 digest 之后新入终态，**且** 满足任一：① 全部 task 终态；② `完成/阻塞` 中出现 `blocked`/`failed`/`timed_out`；③ 距上次 digest `≥ 5 分钟`；④ goal 首次有终态。**5 分钟内多个终态合并为一条**（测试点：断言 1 条）。

### 5.8 `orchestrators.json`（编排 peer 名册，仅恢复用）

```jsonc
{
  "protocolVersion": 1,
  "byCwd": {
    "/home/xuqianhui/pi-plugins": {
      "sessionId": "3f2a…c1",
      "pid": 4711,
      "goalIds": ["g-20261215-a1b2c3d4"],
      "lastSeenAt": "2026-12-15T10:11:12.345Z",
      "spawnedAt": "2026-12-15T10:00:00.000Z"
    }
  }
}
```

- 写者：`delegate_goal`（spawn 成功后 upsert）；`session_start`（role=orchestrator 时只更 `lastSeenAt`）；`orch_tick`（同步 `goalIds`）。
- 判活：`sessionId` 在 mailbox presence 里且 `heartbeatAt < 90s`（F9）；死条目在下次 `delegate_goal` 时被覆盖（不主动清理，M0 不做 GC）。
- `pid` 只作排障；**不**用它判活（pid 复用风险 → 以 `sessionId` + presence 心跳为准）。

### 5.9 `audit.log`（JSONL，一行一事件）

- 轮转：`rotateLogUnique(auditFile, 2 MiB, 7 天, now)`（F1，唯一名 + 保留期）。
- 行形状（每行 `ts` 在前，与 peer-agent 同风格）：
  - `{"ts":"…Z","event":"transition","goalId":"…","taskId":"…","from":"queued","to":"leased","attempt":1,"reason":"slot-ok","actorSessionId":"…"}`
  - `{"ts":"…Z","event":"transition.rejected","goalId":"…","taskId":"…","from":"queued","to":"submitted","reason":"illegal-transition","actorSessionId":"…"}`
  - `{"ts":"…Z","event":"plan.created"|"plan.rejected","goalId":"…","count":4,"reason?":"…"}`
  - `{"ts":"…Z","event":"dispatch","goalId":"…","taskId":"…","kind":"subagent"|"peer","attempt":1,"transport":"subagent"|"provider"|"cli"|"mailbox","idempotencyKey":"<taskId>:a1","ok":true|false,"reason?":"…"}`
  - `{"ts":"…Z","event":"result.submitted"|"result.duplicate"|"result.rejected","taskId":"…","attempt":1,"status?":"done","verification?":"auto-captured","previous?":{…}}`
  - `{"ts":"…Z","event":"result.resend","taskId":"…","attempt":1,"reason":"recover"}`（P2 幂等窗口用）
  - `{"ts":"…Z","event":"digest"|"digest.delivery_failed","goalId":"…","seq":2,"lines":12,"ok":true,"reason?":"…"}`
  - `{"ts":"…Z","event":"task.resumed","goalId":"…","taskId":"…","resumedFrom":"…","reason":"human-decision","actorSessionId":"…"}`
  - `{"ts":"…Z","event":"goal.state","goalId":"…","from":"running","to":"complete"}`
- 每行都必须有 `ts` + `event`；未知 `event` 值读侧容忍（人读）。

### 5.10 超时裁决（`reaper` 用，写死）

| 情形 | 结局 |
|---|---|
| `leased` 且租约过期 | `→ queued`，`queueReason:"retry_backoff"`，**不计 attempt**（还没发出去） |
| `delivered` 且超 `deadlineMs`；`kind:"subagent"`；`attempt < budget.maxAttempts`；`result.sideEffects !== "applied"`；无相交 writeScope 在飞行 | `→ queued`，`lastError:{class:"timeout",retryable:true}`，**下次 tick 用新 attempt 新 `--id`** |
| 其它 `delivered` 超时（peer / attempt 耗尽 / `sideEffects:"applied"` / 无法证明已停止） | `→ timed_out`（终态），`lastError:{class:"timeout",retryable:false}`；digest `blocked:`/`timed_out:` 行请人裁（**不自动重派**，DESIGN §3.5） |
| peer 会话已消失（presence 无该 sessionId）而 deadline 未到 | P2（heartbeat 提前探测），M0 只在 `recover` 里记 audit `peer.gone`，不改状态（等 deadline） |

`subagent` 重派的 `subagent_stop` 安全闸：宿主有 `subagent_stop({ids})`（F10），但 **M0 不自动调它**（`orch_tick` 的 ctx 在派发瞬间有 `executeTool`，停止时需要 runId 且需确认已停）；M0 策略 = **subagent 超时重派前必须 `subagent_stop` 成功**；拿不到 `runId` 或 stop 失败 ⇒ 只标 `timed_out`（DESIGN §3.5 的"拿不到就只标 timed_out"分支）。

---

## 6. 与既有包的集成边界（每条标来源或 `[假设]`）

### 6.1 `mailbox-send` argv（F9 核实）

**唯一投递形状**（`dispatch.mailboxSendArgv`）：

```
mailbox-send --session-id <sid> --id <idem> --from pi-orchestrator --follow-up --pin --attach? <text>
```

| 用途 | `--session-id` | `--id` | `text` |
|---|---|---|---|
| 任务投给已在账 peer | `task.dispatch.sessionId` 或名册 sid | `<taskId>:a<attempt>`（≤128：最长 `g-20261215-a1b2c3d4-t03-r1:a3` = 33 字符） | `buildTaskPrompt()` 全文（含 `【pi:orch:task】` 首行） |
| 结果通知给编排 peer | `orchestrators.json[cwd].sessionId` | `result:<taskId>:<attempt>` | `【pi:orch:result】 <taskId> a<n> <status> <≤200 字摘要>` |
| digest 回主会话 | `goal.main.sessionId` | `digest:<goalId>:<seq>` | digest 正文（≤12 行 / ≤2560 字节） |
| goal 投给编排 peer（已存在） | 名册 sid | `goal:<goalId>:<revision>` | `【pi:orch:goal】 goal=<id> ledger=<path> objective=<≤200 字>` |

规则（写进 `dispatch.mjs` 注释 + 测试断言）：
- **一律 `--follow-up`**（不裸用默认 `steer`，DESIGN §2 第 7 行）；`--pin` 显式带上（默认已开，显式写便于审计/测试断言 argv）。
- **不使用 `--to` / `--to-role` / `-C`**（peer 没有 labels 通道，DESIGN §6 裁定 9）；**不使用 `--all`**。
- **绝不直接写 `inbox/`**；不 import `pi-mailbox` 包内路径（不在其 `exports` 面）；`mailboxRoot()` 也不需要知道（CLI 自己解析）。
- 二进制解析：`env.PI_ORCH_MAILBOX_BIN ?? "mailbox-send"`（PATH 上 `~/.pi/agent/bin/mailbox-send` 是本仓软链，F14；测试注入 `PI_ORCH_MAILBOX_BIN` 指向桩脚本）。
- 退出码解释（F9）：`0` 成功 → `{ok:true}`；`3` ⇒ 分两类：`--session-id` 未命中（`no-recipient`）与实例已换（`wrong-instance`，由 presence 复核 `sessionId` 判定）→ 调用方按"会话已不在"处理（`delegate_goal` 走 spawn 分支；任务投递 ⇒ `delivery`/`retryable` 但**只在 next attempt 重找会话**）；`4` ⇒ `mailbox-unavailable`（不重试，记 audit）；`ENOENT` ⇒ `mailbox-missing`。
- **best-effort 语义**：结果通知/digest 投递失败**不影响** result 落盘与 digest 落盘（`digest.delivery_failed` audit + `deliveryError` 字段），下一轮 tick 用**同一 `--id`** 重发（读方 24h 去重，DESIGN §3.3）。

### 6.2 拉起 peer（`spawnPeerFromProvider`）

1. **首选进程内 provider**（F6，与 peer-agent 同进程 ⇒ 与 `/spawn` 工具同一条策略链、同一份落账）：
   ```js
   const found = globalThis[Symbol.for("pi.session.spawn.provider")];
   if (found && found.version === 1 && typeof found.spawn === "function") {
     const r = await found.spawn({ cwd, kickoff, goal, source: "tool", parentSessionId, from: env.PI_HUB === "1" ? sessionId : undefined, parentPid: pid });
   }
   ```
   - 不硬依赖 `pi-peer-agent` 包（不 import），只认**冻结符号**（`pi-peer-agent/src/spawn-api.mjs:48` + `README` 的 SPAWN_API_VERSION=1）。版本不符 ⇒ 当"无 provider"处理并写 audit `provider-version-mismatch`。
   - `source: "tool"` 固定（DESIGN §6 裁定 8）；`from` 只在 `PI_HUB==="1"` 时给（否则 hub 回 `404 from_not_found`，peer-agent 自己也是这个口径）。
   - **`reuseLive` 永不为 true**（DESIGN §6 裁定 5）。
2. **退化：CLI**（`lookup` 不到 provider 时，例如 CI/离线测试/非会话进程）：
   `pi-peer-agent --cwd <cwd> --kickoff-file <tmp> --goal <oneLineGoal> --source tool [--parent-session <sid>] --json`
   - `kickoff` 落临时文件（`<ledger>/briefs/.kickoff-<goalId>-<pid>.txt`，用后删除；避免 argv 长度上限；`pi-peer-agent` 支持 `--kickoff-file`，F7）。
   - 二进制：`env.PI_ORCH_PEER_AGENT_BIN ?? "pi-peer-agent"`；`--json` stdout 单行解析；退出码按 F7 映射（2/3/4）。
3. **错误类映射（写死到 `lastError.retryable`）**：

| peer-agent `reason`（F7/`policy.mjs`） | 归 `lastError.class` | `retryable` | 处置 |
|---|---|---|---|
| `too_many_live` | `spawn` | `true` | 回 `queued(budget:hub_live)`，退避 60s |
| `prompt_rejected` / `hub_unreachable` / `hub_too_old` | `spawn` | `true` | 回 `queued(retry_backoff)`，退避 60s（`too_old` 记 audit 告警） |
| `quota`（4/h） | `spawn` | `false` | 回 `queued(budget:peer_hour)`（**不是 failed**：配额是预算不是失败） |
| `too_many_peer`（同 cwd 满） | `spawn` | `false` | `queued(budget:peer_cwd)` |
| `depth_exceeded` | `spawn` | `false` | `failed` + digest `blocked:`（需要人裁） |
| `cwd_not_allowed` / `not_allowlisted` | `spawn` | `false` | `failed` |
| `invalid_input`（brief 太短/太长等） | `spawn` | `false` | `failed`（提示 `orch_plan` 闸有问题） |
| `internal` / 未知 | `spawn` | `false` | `failed` + audit |

（`quota`/`too_many_peer` 因为"预算是排队"而回 `queued`，与 DESIGN §3.4「背压语义」一致；`budget.mjs` 本应提前避开这些 reason，此表是双保险。）

### 6.3 同仓并行执行体：`subagent` 批量 `tasks[]`（F10 核实）

**调用形状**（`buildSubagentArgs`，在 `orch_tick` 的工具 ctx 内执行）：

```js
const outcome = await ctx.executeTool("subagent", {
  async: true,
  tasks: allowed.map((t) => ({
    agent: t.role,                                  // "researcher"|"worker"|"reviewer"（F10 agents 同名）
    task: buildTaskPrompt(t, goal, { ledgerRoot }), // 首行 `【pi:orch:task】 id=… attempt=…`
    label: t.taskId,                                // F10：tasks[].label（1..80 字符）；taskId ≤ 45 字符
    cwd: t.target.cwd,                              // 同仓任务 = goal.main.cwd
  })),
}, { signal });
```

- **硬约束（F10 核实）**：`tasks` 与顶层 `agent`/`task` **互斥**（`rejectMixedBatch` 会抛 `subagent: omit top-level ... when passing tasks`）⇒ 批量提交时**不得**再带顶层 `agent`/`task`。
- `tasks[].cwd` 存在且可选（`schemas.ts:286`）；`tasks[].label` 存在（`schemas.ts:290`）；`model` **不传**（本草案全文不出现模型字段；agent 的默认模型由 `settings.subagents` 决定，见 `~/.pi/agent/settings.json:21+`）。
- `async: true`：DESIGN §3.3 要求异步派发（否则 `orch_tick` 会被子代理完成阻塞）。异步完成会唤醒父（编排 peer），唤醒后编排 peer 调 `orch_tick` 收口。
- **`runId` 回填**：`AgentToolCallOutcome` 是 `{isError, result:{content, details}}`（F4）。`details` 里每个 task 的 runId 形状 `[假设]`（宿主返回 schema `LAUNCH_RESULT` 未逐字段核）。M0 处理：尝试从 `details`（`details.runs?[i].id` / `details.runId` / `details.id`）取；**取不到就 `dispatch.runId = null` + `details.warnings:["runId-unresolved"]`**，对账只靠 `label === taskId`（子代理结果文本里也带 taskId 首行）。风险 R3。
- `isError === true` ⇒ 整批视为派发失败：按 `content` 文本分类（`maxTasks`/`depth`/`validation` ⇒ 不可重试 `failed`；其它 ⇒ `queued(retry_backoff)`），**回滚本次已 write 的 `leased`**？—— 不单独回滚：`leased → queued/failed` 走同一迁移入口，逐个写 audit。
- **一次工具调用含多个 task 是硬要求**（DESIGN §5.3 测试点）：`orch_tick` 必须把 `allowed` 的全部 subagent 候选塞进**同一个** `tasks[]`；测试用假 `executeTool` 断言 `calls === 1 && args.tasks.length === allowed.length`（阴性对照：逐个派发触发告警）。
- `subagent_stop({ids})`（F10）只用于 §5.10 的超时重派安全闸，调用点仍在 `orch_tick` 的工具 ctx 内。

### 6.4 进程拓扑约束（从 F3/F4 直接推出，**这是本草案最硬的一条实现约束**）

| 动作 | 能发生在哪 | 依据 |
|---|---|---|
| 写账本 / 读账本 / 写 brief / 写 digest | 任何地方（工具、钩子、CLI） | 纯文件 IO |
| `mailbox-send` | 任何地方（工具、`agent_end` 钩子、CLI） | `execFileSync`，与 peer-agent `deliverViaMailboxSend` 同法 |
| `spawnPeer`（provider） | 工具 + `delegate_goal`/`orch_tick`；钩子里**不做** | provider 是全局符号，技术上钩子也能调，但钩子不能 await 派发策略 → 禁用 |
| **`subagent` 派发** | **只在工具 `execute` 里**（`orch_tick`） | F4：只有 `ExtensionToolContext` 有 `executeTool`；`agent_end`/`session_start` 的 ctx 是 `ExtensionContext` |
| 因此 CLI `pi-orch tick` | **只 reap/recover/digest，不派发** | `--no-dispatch` 隐含；`--json` 输出 `dispatched:[]` 且 `warnings:["dispatch-requires-tool"]`（当有 ready 候选时） |

- **推论**：定时唤醒必须**叫醒编排 peer 那个会话去调 `orch_tick` 工具**，而不是让 systemd 直接调 `pi-orch tick` 干活。M0 用 `pi-auto` 的 `auto_timer`（工具 `auto_timer` 在 `pi-auto/src/units/timer/index.ts:222`，F-verified）在编排 peer 的 kickoff 里让它在 goal 未终态期间挂一个 5 分钟周期唤醒；`pi-orch tick` 作为无宿主时的维护面（reap/recover/digest）。
- 主会话侧**不**需要定时器：它只靠 mailbox digest 唤醒。

### 6.5 只读外部面（不得写）

| 外部状态 | 本包怎么读 | 不得做什么 |
|---|---|---|
| `<agentDir>/state/session-spawn/spawns/*.json`、`audit.log` | `fs.readdirSync` + `kit.readJson`（`budget.readPeerAgentFacts`） | 不写、不删（唯一写者 `pi-peer-agent`，F12） |
| mailbox `presence/*.json` | `fs.readdirSync` + `kit.readJson`（`budget.readPresence`）；mailboxRoot 解析口径照 `pi-peer-agent/src/state.mjs:58`（`PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`） | 不写 presence、不写 `inbox/`、不写 `state/delivered-ids.json`（读方专属，F9） |
| hub 状态 | `pi-hub status --json`（只读 CLI，超时 1.5s）；`settings.json` 只读 `maxLive` | 不 POST `/v1/*`、不改 hub settings（`--max-live` 由人/Hub 运维做，DESIGN §7 第 0 步） |
| 宿主 tools | `ctx.executeTool("subagent", …)` / `executeTool("subagent_stop", …)` | 不 import `pi-subagents` 包内路径；不假设其内部 API 稳定 |

---

## 7. 功能覆盖矩阵（M0 vs M1/P2，逐项对 DESIGN §5.1/§5.2/§5.3）

### 7.1 DESIGN §5.1（M0 最小可交付）逐项落位

| DESIGN §5.1 条目 | M0 落位（文件 / 符号） | 对应测试（§5.3） |
|---|---|---|
| 包骨架 3 文件 | `package.json` / `tsconfig.json` / `LICENSE`（§1） | `pack:dry` + `typecheck`（`test/extension.test.mjs` 里 import 冒烟） |
| 扩展薄适配：`inChildProcess()` 不注册重工具 | `extensions/pi-orchestrator.ts` 首行 `if (inChildProcess()) return;` | `extension.test.mjs`：子进程 env 下 `registerTool` 调用数 0 |
| 工具 `delegate_goal`（主会话侧） | §2.1 | `cli.test.mjs` + `dispatch-idempotency.test.mjs`（`goal:<id>:<rev>` 幂等） |
| 工具 `orch_plan` / `orch_tick` / `orch_submit_result` / `orch_status` | §2.2–2.5 | `state-machine.test.mjs` / `budget.test.mjs` / `digest.test.mjs` |
| 命令 `/orch` | §2.6（`status`/`task`/`tick`/`recover`/`plan`） | `extension.test.mjs`（命令 tokenizer + notify 文案） |
| 主会话侧 `session_start` 维护角色标记 | §2.0/§2.7 | `extension.test.mjs`（三态 role 判定表） |
| worker 侧 `agent_end` 兜底捕获 | §2.7（`verification:"auto-captured"`、不覆盖已有 submit） | `extension.test.mjs`：无 submit ⇒ 写 `auto-captured`；已有 ⇒ 不覆盖；子进程 ⇒ 不动作 |
| `src/ledger.mjs`（schema/原子/CAS/状态机/audit） | §4.3 + §5.1–5.10 | `state-machine.test.mjs`、`ledger-cas.test.mjs`、`negative-controls.test.mjs` |
| `src/protocol.mjs`（版本/标签/digest 格式化/result 校验） | §4.2 | `protocol.test.mjs`、`digest.test.mjs` |
| `src/budget.mjs` + `src/dispatch.mjs` | §4.4/§4.5 + §5.4 + §6.1–6.3 | `budget.test.mjs`、`dispatch-idempotency.test.mjs` |
| `src/recover.mjs` + `src/reaper.mjs` | §4.6/§4.7 + §5.10 | `recover-reaper.test.mjs` |
| `bin/pi-orch.mjs`（全部子命令 + `--json` + 0/2/3/4） | §3 | `cli.test.mjs`（逐子命令 exit code 与单行 JSON 断言） |
| 安装接线（settings/软链/registry/ownership） | §1「M0 接线清单」 | 不由 `npm test` 覆盖；`node pi-mailbox/bin/contract-check.mjs` + 仓根 `npm run typecheck` 作回归门 |
| `test/*.test.mjs`（§5.3 全 10 组） | §1 文件清单 | 自身 |
| M0 不改既有包 | 全草案零改 `pi-mailbox`/`pi-peer-agent`/`pi-subagents`/`pi-auto` 源码 | 既有测试 + `contract-check.mjs` |

### 7.2 DESIGN §5.2（M1/P2）与 RESEARCH「结论」的 P1/P2 逐项裁决

| # | 项（来源） | 裁决 | M0 做什么 | M1/P2 触发条件 |
|---|---|---|---|---|
| 1 | `pi-peer-agent` `capability()` 加 `limits.maxLive`/`hubSessionsAvailable`（DESIGN §5.2-1） | **不进 M0** | `budget.readHubFacts` 自己读 env/settings/`pi-hub status --json`（F11） | 父会话同意改 peer-agent 后再加（加法不改 `SPAWN_API_VERSION`） |
| 2 | hub `GET /v1/sessions/:id/state|events` 事件订阅（DESIGN §5.2-2） | **不进 M0** | mailbox `--follow-up` 唤醒 + `orch_tick` 扫盘兜底 | hub 侧提供只读事件接口后 |
| 3 | hybrid env 注入（`PI_ORCH_TASK_ID` 取代正文标签）/ depth 继承修复（DESIGN §5.2-3） | **不进 M0** | 正文标签 `【pi:orch:task】`（`parseOrchTags`）；depth 修复转交 `~/pi-hub-suite` | peer-agent `envInjection` 放开后 |
| 4 | mailbox 读侧 `status --id`（DESIGN §5.2-4） | **不进 M0** | 确认真实"已消费"只能靠 `result.json`（无 result 即未 ack） | `contractVersion 3` 或只读子命令 |
| 5 | 常驻 reaper（systemd timer）（DESIGN §5.2-5） | **不进 M0** | `pi-orch tick` / `pi-orch recover --goal` 可手动/由人挂 timer | 编排 peer 会全挂且无人值守时才需要 |
| 6 | 多编排 peer / 按仓常驻调度台（DESIGN §5.2-6） | **不进 M0** | 单 `orchestrators.json` byCwd（每 cwd 1 个编排 peer） | hub `maxLive` 抬高并观测到排队 |
| 7 | npm 发布 + catalog 收录（DESIGN §5.2-7） | **不进 M0** | 包内 `validate`/`pack:dry` 可跑 | 用户点头发布时 |
| 8 | **P1**：`writeScope` 非隔离 | **采纳为文档口径** | ① task/brief 里写清「`writeScope` 是互斥域提示，**不是**隔离边界」；② `pickDispatchable` 对同 cwd 且 `writeScope` 相交的写任务**串行化**（后者 `queueReason:"budget:goal_parallel"`）；③ `orch_plan` 对相交 scope 返回 `warnings`（不拒）；④ 测试：两个相交写任务不同时 in-flight | M1 若宿主 `subagent` 支持 `worktree:true` 透传，可作为可选任务字段（不默认开） |
| 9 | **P1**：result 加法字段 `sideEffects`/`needsResumeSchema` | **采纳（M0 落字段，缺省值不改变既有语义）** | §5.6：`sideEffects` 缺省 `"none"`；`needsResumeSchema` 缺省 `null`；`sideEffects==="applied"` 且 `status==="failed"` ⇒ 不自动重派 | 若 `subagent` 侧 brief 不填，字段仍落，不会坏 |
| 10 | **P1**：`checks.gate=fail` 的重试策略 | **采纳为明确规则** | `checks.gate==="fail"` ⇒ 归 `failed`（**不**自动重试，不占 attempt）；`invalid_result`（schema 不符）同样不自动重试。只有 `timeout` 与「派发失败 retryable」会重试（§5.10 / §6.2 表） | — |
| 11 | **P1**：digest 对 `auto-captured` 强制 `unverified` 前缀 + `orch_status --json` 单列未复核数 | **采纳（M0 做）** | `formatDigest`：`- tNN done? (unverified): …`；`digests/*.json.unverified[]`；`orch_status.details.goals[].unverified`；`status --json` 同样给 | — |
| 12 | **P2**：24h 之外补投（幂等窗口） | **不进 M0** | 规则写明：重试必换 attempt（§5.10）；`recover` 只在 audit 记 `result.resend`，不补投超时件 | 出现跨天重试需求 |
| 13 | **P2**：peer 会话消失的提前探测（heartbeat/presence tick） | **不进 M0** | `recover` 里记 audit `peer.gone`，状态仍等 deadline（§5.10） | M1：`reaper` 用 presence 心跳提前判 `delivered → blocked(peer-gone)` |
| 14 | **P2**：plan 生成下游 brief 时引用上游 result 指针 | **不进 M0**（人工写） | `orch_plan` 不做模板展开；编排 peer 的 promptGuidelines 提示"下游 brief 只写上游 `result.json` 路径 + ≤600 字摘要，不贴全文" | M1 可在 `orch_plan` 加 `injectUpstream:true` |

### 7.3 DESIGN §5.3 测试点 → 测试文件映射（M0 验收）

| §5.3 测试点 | 测试文件 | 关键断言 |
|---|---|---|
| **状态机**：合法迁移通过；非法（`queued→submitted`）拒绝并写 audit；终态不可逆 | `state-machine.test.mjs` | `canTransition` 全表枚举；非法 → `{ok:false}` + `audit.log` 有 `transition.rejected`；`TERMINAL.each → canTransition(x, *) === false` |
| **幂等/关联**：同 task/attempt 重复 dispatch 只产生一个 mailbox `--id`；重复 result 保首次；attempt 不符被拒；`/new` 换实例被 `wrong-instance` 扣件 | `dispatch-idempotency.test.mjs`、`ledger-cas.test.mjs` | 假 `mailbox-send` 桩断言 argv 恰含一次 `--id <taskId>:a1`（`--follow-up`、`--pin`、`--session-id`）；重复 submit ⇒ `duplicate` 且文件未变；`attempt=1` 对 `dispatch.attempt=2` ⇒ `stale-attempt`；`wrong-instance` 路径引用 `pi-mailbox/test` 既有夹具做一次契约级单测（M0 只读引用，不改其文件） |
| **预算/背压**：`too_many_live`/`quota`/同 cwd 满/subagent 槽满 ⇒ 保持 `queued` + `queueReason` 正确；并发 ≤3；`tasks[]` 批量 | `budget.test.mjs`、`dispatch-idempotency.test.mjs` | 假 provider 返回各 reason ⇒ 状态/`queueReason` 对照表（§6.2）；`slot()` 逐资源公式断言（含 leased 预扣、subagent delivered 计）；假 `executeTool` 断言 1 次调用含 N task（阴性对照：逐个派发 ⇒ 断言抛"not batched"） |
| **重试/超时**：假时钟推租约过期回槽；`timed_out` 后不可重试类不重派；peer 仍活不重派；新 attempt 用新 `--id` | `recover-reaper.test.mjs` | 假 `now` 推进：`lease.expiresAt < now` ⇒ `leased→queued` 且 `dispatch.attempt` 不变；`delivered` 超时 subagent ⇒ 新 attempt 且 `--id` 带 `:a2`；peer 超时 ⇒ `timed_out`；`sideEffects:"applied"` ⇒ 不重派 |
| **digest**：行数 ≤N、单行 ≤140、总 ≤2.5 KiB；5 分钟内多终态合并 1 条；空夹具/无终态不发 | `digest.test.mjs` | 12 行/140 字符/2560 字节边界（构造超长 summary+artifact 路径）；两次 tick 间隔 <5min 只发 1 条；无终态 ⇒ `formatDigest().text === ""` 且不发 mailbox |
| **兜底捕获**：未 submit 时 `agent_end` 写 `auto-captured`；已有结果不覆盖 | `extension.test.mjs` | 假 `event.messages` + 假 ctx；断言 result 文件 `verification:"auto-captured"`、`checks.gate==="skip"`；已有 `attempt>=n` ⇒ 不写；digest 行前缀 `done? (unverified)` |
| **恢复**：编排 peer 消失后 `recover --goal` 不重投已 `delivered`；租约未过期不抢 | `recover-reaper.test.mjs` | `recoverGoal` 返回 `fixed` 只含"有新 result 的 delivered/submitted"；`untouched` 含未过期 leased；**零 mailbox 调用**（假桩断言 0 次） |
| **阴性控制**：spawn 失败不写 `spawns/`；mailbox 通知失败不影响 result 落盘；缺 result 不算 done；空/超长 brief 被 plan 闸拒 | `negative-controls.test.mjs` | spawn 被拒 ⇒ `state/spawns/` 无新文件（本包本来就不写它，断言无写调用）；`mailbox-send` 桩 exit 4 ⇒ result 文件存在 + audit `digest.delivery_failed`/`notify.failed`；`delivered` 无 result ⇒ 不等价 done；`brief:""`/超 12 KiB/32 KiB ⇒ `orch_plan` `ok:false` 零写盘 |
| **契约回归**：`pi-mailbox/bin/contract-check.mjs` 全绿；`pi-peer-agent` 既有测试全绿；新包 `npm test` + `tsc --noEmit` | 仓根命令（§8 验证清单） | 见 §8 |

### 7.4 测试隔离手法（必须做到"离线可跑全绿"，DESIGN §7）

- 每个用例：`PI_CODING_AGENT_DIR = <tmp>/agent`（决定 `state/orchestrator` 与 `state/session-spawn` 落点）；`PI_MAILBOX_DIR = <tmp>/mailbox`（决定 presence 读数）；`PI_ORCH_MAILBOX_BIN = <tmp>/bin/mailbox-send`（桩脚本：把 argv 写成 JSONL 到 `<tmp>/mailbox-calls.jsonl`，按 `FAKE_MAILBOX_EXIT` 控制退出码）；`PI_ORCH_PEER_AGENT_BIN` 同理。
- 假 provider：测试直接往 `globalThis[Symbol.for("pi.session.spawn.provider")]` 塞 `{version:1, capability:()=>..., spawn: async(input)=>...}`，用例结束删掉。
- 假 `executeTool`：直接构造 `ExtensionToolContext` 桩（`{executeTool: async (name,args)=>{...}}`）传给 `orch_tick` 的共享实现，断言调用次数与 `args` 形状。
- 时钟：全部 `now` 参数注入（模块内不直接 `Date.now()` 除默认值）。

---

## 8. 实现顺序（commit 切分）与待裁问题

### 8.1 实现顺序（B2 的 8 个 commit；每个 commit 自带测试且 `npm test` 绿）

| # | commit 标题 | 内容（文件） | 完成判据 |
|---|---|---|---|
| C1 | `chore(pi-orchestrator): package skeleton (no behaviour)` | `package.json`、`tsconfig.json`、`LICENSE`、`README.md`（一页）、`CHANGELOG.md`、`extensions/pi-orchestrator.ts`（只 `if (inChildProcess()) return;` + 空注册）、`src/paths.mjs`、`test/helpers.mjs`、`test/extension.test.mjs`（子进程零注册冒烟） | `npm test` 绿；`npm run typecheck` 绿；`npm run pack:dry` 列出 `src/ bin/ extensions/` |
| C2 | `feat(pi-orchestrator): ledger + protocol (schema, CAS, transitions)` | `src/protocol.mjs`、`src/ledger.mjs`、`test/protocol.test.mjs`、`test/state-machine.test.mjs`、`test/ledger-cas.test.mjs` | 状态机白名单全表枚举绿；CAS 五条判据绿；非法迁移写 audit 绿；零宿主 import（`node --input-type=module -e import` 冒烟） |
| C3 | `feat(pi-orchestrator): budget slots (read-only facts)` | `src/budget.mjs`、`test/budget.test.mjs`（假 presence/假 ledger/假 `pi-hub status --json` 桩） | §5.4 六条资源公式逐条断言；固定返回 `queued`+`queueReason`；writeScope 相交串行化绿 |
| C4 | `feat(pi-orchestrator): dispatch (mailbox argv / peer spawn / subagent batch)` | `src/dispatch.mjs`、`test/dispatch-idempotency.test.mjs`（假 mailbox 桩 + 假 provider + 假 executeTool） | mailbox argv 逐 flag 断言；`tasks[]` 批量 1 次调用断言 + 阴性对照；错误类 → retryable 表逐行断言 |
| C5 | `feat(pi-orchestrator): recover + reaper (idempotent maintenance)` | `src/recover.mjs`、`src/reaper.mjs`、`test/recover-reaper.test.mjs` | 假时钟租约过期/超时/重试路径绿；`recover` 零 mailbox 调用；重复跑 `fixed:[]` |
| C6 | `feat(pi-orchestrator): CLI pi-orch (0/2/3/4 + --json)` | `src/cli.mjs`、`bin/pi-orch.mjs`、`test/cli.test.mjs`、`test/digest.test.mjs` | 每子命令 exit code 与单行 JSON 断言；digest 12 行/140 字符/2560 字节边界绿 |
| C7 | `feat(pi-orchestrator): extension tools + /orch + agent_end capture` | `extensions/pi-orchestrator.ts`（5 工具 + 命令 + 3 钩子）、`test/extension.test.mjs` | 工具参数 schema 冒烟（typebox 校验）；agent_end 兜底三条（写/不覆盖/子进程不动作）；unverified 前缀 |
| C8 | `chore(pi-orchestrator): register state root + wiring docs` | `docs/ownership.md` §2 一行、`tools/boundary-gates.mjs` `STATE_ROOTS` 一项、仓根 `package.json` workspaces、仓根 `tsconfig.json` include、`registry.tsv` 一行 | `node tools/boundary-gates.mjs`（G2）绿；仓根 `npm run typecheck` 绿；`node pi-mailbox/bin/contract-check.mjs` 绿 |

- **不做**的事（明确写进 C8 的 commit body）：不动 `pi-mailbox`/`pi-peer-agent`/`pi-subagents`/`pi-auto` 源码；不改 `~/.pi/agent/settings.json`（用户态，发布/安装流程）；不改 hub 配置（`--max-live` 由人做，DESIGN §7 第 0 步）。
- 资源槽：无重构建，Node 测试单线程（PLAN B2 口径）。
- 验证清单（B2 gate，逐条跑）：
  1. `cd pi-orchestrator && npm test && npm run typecheck`
  2. `cd pi-plugins && npm run typecheck`
  3. `node pi-mailbox/bin/contract-check.mjs`
  4. `node tools/boundary-gates.mjs`（G2）
  5. `cd pi-peer-agent && npm test`（M0 零改动 ⇒ 应保持全绿）

### 8.2 待裁问题清单（每条：最小决策 + 推荐选项）

| Q | 问题 | 最小决策 | 推荐选项（本草案默认） | 若选另一项的影响 |
|---|---|---|---|---|
| **Q1** | `blocked` 是否可恢复？（P0） | 「终态 blocked + 续派新 task」还是「非终态可 `blocked→queued`」 | **终态阻塞 + 续派新 task（§5.5）**：`state` 机不动，恢复路径是 `tNN-r1` + `resumedFrom` + audit `task.resumed` | 若选"可恢复"：`TRANSITIONS.blocked=["queued"]`、task 加 `blocked:{needs,actor,at}`、每次迁移要校验 `actor` 权限（工具/CLI 都得带 actor） |
| **Q2** | `slot()` 公式（P0） | 是否接受 §5.4 表（leased 预扣、peer delivered 计 hub/peer_cwd、subagent 只计 delivered、cap 3/min(PER_CWD,2)-1） | **接受 §5.4**（写死在 `budget.mjs` 注释 + 测试） | 若希望 `leased` 不预扣任何资源：并发 tick 会超发（两进程各读 `available=1` 各发 1 个） |
| **Q3** | `delegate_goal` 是否能取消 goal（`goal cancel`） | M0 要不要 CLI `goal cancel` + 工具取消 | **M0 不做取消面**（`cancelled` 状态与 `*→cancelled` 留在白名单，但不暴露操作；需要时人可 `pi-orch` 手改账本 + audit） | 若 M0 要有取消：加 `pi-orch goal cancel <id>`（exit 0/3），并让 `reaper` 跳过 cancelled |
| **Q4** | goal 含 `blocked`（无 failed/timed_out）时的最终 `state` | `complete` 还是 `failed` | **`complete` 且在 digest 标 `state=complete(blocked)`**（不做事实推断为失败） | 若选 `failed`：goal 终态会被主会话误读成"整件事失败" |
| **Q5** | `orch_tick` 里 subagent 派发失败后的回滚粒度 | 整批失败 vs 逐 task 失败 | **逐 task**：按 `content` 文本分类；能判定的 task 单独 `leased→failed`，其余回 `queued` | 整批失败更简单但会惩罚已能派的任务 |
| **Q6** | `unverified` 是否默认开（auto-captured） | 开/关 | **默认开（peer 侧）**，子代理侧不开（无钩子）——DESIGN §6 裁定 7 已定 | 关掉则 worker 忘记 submit ⇒ 只能等 timeout |
| **Q7** | digest 每行 140 字符 / 12 行 / 2560 字节三闸是否都由 `budget.maxDigestLines` 调 | 只调行数 vs 三个都放开 | **只调行数（4..12），字符/字节硬顶不动** | 放开字节顶会让主会话上下文上限失控（违背 §4 目的） |
| **Q8** | `pi-orch tick` 不派发是否可接受（宿主约束，§6.4） | 接受"必须由编排 peer 调 `orch_tick` 工具" vs 找别路 | **接受**（M0 唯一正确）；若未来要"无会话也能派发"，需要 hub 侧或宿主提供 subagent 的对外 provider（当前不存在） | 另一条路是 CLI 里 `execFile` 起 `pi` 子进程，但那是全新通道、审计与权限链都要重做 |
| **Q9** | 是否把 `PI_ORCH_MAILBOX_BIN` / `PI_ORCH_PEER_AGENT_BIN` 两个 env 写进 README | 写 env 还是只用 PATH | **写进 README 的「测试与排障」小节**（grep 友好），并保持一致：未设即走 PATH | 只走 PATH 会让测试必须改 PATH（污染宿主环境） |
| **Q10** | M0 是否同时做 `registry.tsv` 与 `docs/ownership.md`（C8） | 随 M0 一起还是留给发布 | **随 M0 一起（C8）**（DESIGN §6 裁定 10 已定） | 分开做会让 G2 机检在这段时间里把 `state/orchestrator` 判成越界写 |

### 8.3 假设与风险清单（每条：`[假设]` → 缓解）

| R | 假设/风险 | 出处 | 缓解（M0 内） |
|---|---|---|---|
| R1 | `pi-hub status --json` 的 `.health.liveSessions` 字段存在且是"当前 live 会话数"（**未在本轮逐行核与其语义边界**） | F11 | 读不到就退化 presence 计数；再读不到 ⇒ `available=0`（保守，宁可排队不乱发）；写进 `budget.test.mjs` 三档用例 |
| R2 | `subagent` 工具的 `tasks[]` 在 `async:true` 下的 `details` 里含每个 task 的 runId（**未核** `LAUNCH_RESULT` schema） | F10 | `runId` 允许 `null` + `warnings`；对账靠 `label === taskId`（`label` 已核实存在）与任务文本首行 taskId |
| R3 | `pi-subagents` 的 agents 名（`researcher`/`worker`/`reviewer`）在本机 `settings.subagents.agentOverrides` 里存在（已看到 `researcher`/`reviewer`/`worker` 三条，**未见全部枚举**） | `~/.pi/agent/settings.json:21+` | `orch_plan` 不硬编码校验 agent 名存在（只校验在 `{researcher,worker,reviewer}` 内）；`executeTool` 报错时按 §6.3 分类 |
| R4 | `subagent_stop({ids})` 接受 runId 数组并能在 `orch_tick` 的工具 ctx 内被调用（**未实跑**） | F10（工具名存在） | M0 只在超时重派前置调用；失败 ⇒ `timed_out`（DESIGN §3.5 允许的退化） |
| R5 | 编排 peer 由 hub 拉起后，`orchestrators.json` 的 `sessionId` 能在 mailbox presence 里看到（依赖 `pi-mailbox` 在该会话加载且写 presence） | F9 | 判活退化为：`sessionId` 不在 presence ⇒ 视为"不在"⇒ 下次 `delegate_goal` 重拉一个编排 peer（kickoff 带 `goalId`，新 peer 第一步 `recover`）；`audit` 记 `orch-instance-gone` |
| R6 | peer worker 会话一定加载了本扩展（否则 `agent_end` 兜底不生效，也不注册 `orch_submit_result`） | F3 | 无：兜底失效 ⇒ 任务等 `deadline` 判 `timed_out`（DESIGN §5.1 已声明"子代理侧无扩展钩子，靠 brief 指令 + tick 超时兜底"）。风险只影响 peer 侧体验 |
| R7 | 本包任何位置都不写 `model` 字段：`subagent` 的 `tasks[].model` 不传；`pi-peer-agent` v1 本来就拒 `--model`（F7）；账本/result/digest 里没有模型字段 | 用户约束 + F7 | `ledger.writeTask` 遇未知顶层键拒写（§5.2 规则 6）；测试断言序列化的 task/goal/result JSON 里不出现 `"model"` |
| R8 | `pi-plugin-kit@0.6.1` 提供的 `rotateLogUnique(file, maxBytes, keepMs, now)` 签名/行为与 F1 所述一致（**本轮只 grep 到导出名与注释首行**） | F1 | 调用处容错：返回 `false` 不抛；`appendAudit` 的写入座标仅依赖 `fs.appendFileSync` |
| R9 | 宿主把 `orch_*` 工具在 worker 会话里也暴露给模型，可能被误用（如 worker 自己 `orch_tick`） | §2.0 | `orch_tick`/`orch_plan` 入口校验 `role === "orchestrator"`（或调用者 `sessionId === orchestrators.json[cwd].sessionId`）；否则 `isError`（`reason:"not-orchestrator"`），不写盘。**这条要落代码，不要只写在 prompt 里** |

### 8.4 与 DESIGN 的偏差登记（本草案对 DESIGN 的**具体化/收窄**，请父会话核对）

| # | DESIGN 原文 | 本草案取法 | 为什么 |
|---|---|---|---|
| D1 | `subagent({async:true, tasks:[{agent, task, label, cwd?}]})` | 同形，但**额外**核实了 `tasks` 与顶层 `agent/task` 互斥、`tasks[].label` 允许 1..80 字符、`async` 走顶层 | F10 |
| D2 | "CLI `pi-orch ... tick`"（未区分阻塞） | CLI `tick` **只 reap/recover/digest**；派发只在工具 `orch_tick` | F3/F4（`executeTool` 只在 tool ctx） |
| D3 | `taskId` 正则 `tNN` | 放宽为 `t\d{2}(-r\d+)?` 以承载 `blocked` 续派 | Q1 裁决 |
| D4 | digest `N` 行默认 12 | 硬顶 12，`budget.maxDigestLines` 只能往下调（4..12） | §7 Q7 |
| D5 | `slot()` "hub 槽 = liveHubSessions" | 精确为 §5.4 的 `available = maxLive - max(liveSessions, peerInFlight)` + leased 预扣 | 防并发 tick 超发；RESEARCH P0-2 要求写死 |
| D6 | `checks.gate=fail` 未定重试 | 归 `failed`、不自动重试 | RESEARCH P1-4 |
| D7 | `result.verification` 两个值 | 追加 `submittedBy` 用 `pi-orch-auto@<pid>` 区分 auto 路径 | 可在 `status` 里一眼看出谁写的 |

---

## 9. 附：一页速查（给 B2 实现者 / 复核者）

- 状态根：`<agentDir>/state/orchestrator/{goals,tasks,briefs,digests,orchestrators.json,audit.log}`；唯一写者 `pi-orchestrator`（C8 登记 G2）。
- 五工具：`delegate_goal`（主）· `orch_plan` / `orch_tick` / `orch_submit_result` / `orch_status`（编排/worker）；`/orch status|task|tick|recover|plan`。
- CLI：`pi-orch {goal,plan,task,result,digest,tick,recover,status}`，`--json` **单行** stdout，退出码 `0/2/3/4`。
- 状态机：`proposed→queued→leased→delivered→submitted→{done|blocked|failed}`（+ `timed_out`/`cancelled`；终态不可逆；`blocked` 是终态，恢复=续派 `tNN-r1`）。
- 关键不变量：**投递成功 ≠ 完成**（`delivered` 只代表发出）；**`result.json` 是唯一结果真源**（attempt CAS，先写胜，旧 attempt 拒）；**非终态无 result = 没 ack**；**派发只在 `orch_tick` 工具里**（宿主 `executeTool` 只在 tool ctx）。
- 记忆点：`slot()` 六条资源公式（§5.4）、mailbox argv 四字段（`--session-id`/`--id`/`--from`/`--follow-up`+`--pin`）、digest 三闸（12 行/140 字符/2560 字节）。
