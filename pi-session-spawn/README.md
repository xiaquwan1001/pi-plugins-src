# pi-session-spawn

**把「在一个项目里拉起一个平级 pi 会话」做成一个共享调用点**：一个进程内 provider
（`globalThis[Symbol.for("pi.session.spawn.provider")]`，version 1）、一个 JSON CLI
（`pi-session-spawn`）、一个 agent 工具（`spawn_peer_session`）和一个命令（`/spawn`）。

平级会话是**另一个 pi 进程**，不是 subagent：它自己跑、自己收工，可被 `pi --resume` / hub attach 找到，
也不把「need a decision」推回调用方。本包只负责「谁、在哪、什么时候、怎么拉」。

**跨仓派活用它，别用 `subagent` 带外部 `cwd`**：子代理的会话永远归档在**父项目**的会话目录下
（`sessions/<父项目>/<父会话>/<runId>/run-0/session.jsonl`，带 `parentSession` 链接），`cwd` 只改子进程
工作目录、不改归档位置 —— 目标项目拿不到可 resume 的 agent（2026-12-13 P40pro → kirin-tool 就是这么丢的）。

```bash
pi-session-spawn --cwd ~/some/project --kickoff-file brief.md --goal "一句话目标" --json
pi-session-spawn --capability --json
pi-session-spawn --list --json
```

## v1 的传输面（一句话：hub 的 `POST /v1/handoff`）

v1 **只有一条路**：`POST /v1/handoff {cwd, brief, goal?, kind, stopOld:false, from?}`（PLAN §4）。
hub 自己建会话、投 brief、做 10 min 幂等、可选停旧会话；本包只发一次请求。

- probe = `GET /v1/handoff`；`201` = 新建，`200` = 命中 hub 幂等（`dedupe:true`，回同一个 `id`）。
- `kind`：`source ∈ {auto,handoff}` ⇒ `auto`；其余（`tool`/`cli`/`mailbox`）⇒ `tool`。
- `stopOld` 恒 `false`：**本包不 abort 别人的会话**，hub 会话归 hub 删。
- `from`：只在调用方显式给时带（扩展在 `PI_HUB=1` 时传本会话 id；CLI 用 `--from`）。
  桌面 TUI 会话没在 hub 注册，给了只会让 hub 回 `404 from_not_found`（本包会自动去掉 `from` 重试一次）。
  hub 把 `from` 同时当成「要被换手的旧会话」：本会话正在这一轮里调工具 ⇒ `409 old_busy`，本包同样会
  去掉 `from` 重投一次（平级 spawn 不换手；代价是 `handoffs.json` 少一条 `parentId` 血缘，结果里
  `lineage:"dropped:old_busy"` 明说）。
- **幂等完全归 hub**（`(from, sha256(brief))` 10 min，进程内表，重启失效）。本包**不建第二张表**：
  本地 ledger 只给 `--list` 与配额读数用，命中它不能当成功凭证。
- **brief 至少 40 字符**、至多 32 KiB（hub 契约）。短于 40 字符 ⇒ `invalid_input`，不偷偷 padding。
- `【pi:handoff:kickoff】 # <goal>` 这个头**由 hub 拼**：本包传的是 brief **原文**，不拼标签、不拼工作域。

## v1 明确**没有**的能力（别当成漏了，这是冻结口径）

| 能力 | v1 | 原因 |
|---|---|---|
| `name` / `model` | ❌ ⇒ `invalid_input` | hub 的 handoff 请求体没有这两个字段 |
| `boot`（`PI_HUB_BOOT=1`） | ❌ ⇒ `invalid_input` | 同上：没有 env/位通道 |
| `labels` / `role`（`PI_MAILBOX_LABELS`） | ❌ ⇒ `invalid_input` | 同上 |
| `workScope`（kickoff 尾注） | ❌ ⇒ `invalid_input` | 头/尾注由 hub 决定；请把工作域写进 brief 正文 |
| 子进程 env 注入（`PI_SESSION_SPAWN_*`） | ❌ `capability().envInjection === false` | hub 拉起的子进程不接受调用方 env（真话，不是假绿） |
| 本地传输（tmux / 自养 rpc supervisor） | ❌ `not-implemented` | 退役方案不复活；P2 |
| 本地幂等闸（`--dedupe-key` / `--accept-dedupe`） | ❌ 已删 | 幂等归 hub，插件不做第二层判据 |

给了被禁参数就是**用法错**（exit 2），文案是「v1 不支持（hub handoff 无此通道），见 PLAN §10 P2」。
不做静默忽略——静默忽略会让调用方以为 `name`/`labels` 生效了。

## 判定链（一次 `spawn` 的固定顺序，纯函数）

1. **入参闸**：`cwd` realpath 存在（否则 `cwd_missing`）、brief 非空且 ≤32 KiB、
   depth = `max(env 继承, 显式 --depth) + 1` ≤ `PI_SPAWN_MAX_DEPTH`（默认 2）。
2. **来源闸**：无值守来源（`mailbox`/`auto`/`handoff`）要 `--allow` 或该 realpath 在 handoff-watch 的
   `allow.json` 里 `enabled`（缺文件 = 全关，fail-closed）；`tool`/`cli` 默认放行。
3. **复用闸**：`reuseLive:true` 且该 cwd 有**不忙**的活会话 ⇒ 经 `mailbox-send --pid <pid>` 把 brief
   **原文**投给它（mailbox 根的唯一写者是 pi-mailbox，本包不写 inbox），返回 `reused:true,
   kickoff:"delivered"`（不建会话）。CLI 缺失/失败 ⇒ `mailbox_missing`/`mailbox_failed`，**不**退化成新建。
4. **配额闸**：同 cwd 活 peer ≥ `PI_SPAWN_MAX_PEERS_PER_CWD`（默认 2）⇒ `too_many_peer`；
   本小时全局 spawn ≥ `PI_SPAWN_MAX_PER_HOUR`（默认 4）⇒ `quota`。
5. **传输闸**：hub 可达 ⇒ 一次 `POST /v1/handoff`；不可达 ⇒ `hub_unreachable` / `hub_too_old`。
6. **落账**：成功才写 `state/session-spawn/spawns/<sessionId>.json` + `audit.log` 一行。
   **失败路径零写盘**（阴性控制：hub 不可达时连状态目录都不出现）。

所有阈值都有 env 覆盖，读不到 / 非法值回落默认（不会 fail-open 到无限，也不会静默变 0）。

## hub 错误 → 本包 `reason`

| hub | reason | `retryable` |
|---|---|---|
| `429 too_many_live`（`MAX_LIVE` 满额） | `too_many_live` | `true` |
| `409 session_locked` | `session_locked` | `false`（「别抢」） |
| `409 old_busy`（带了 `from`） | 不带 `from` 重试一次（成功时结果带 `lineage:"dropped:old_busy"`） | — |
| `409 old_busy`（没带 `from`）/ `409 prompt_rejected` | 原码保留 | `true`（对端暂时忙） |
| `400 brief_too_short` / `brief_too_large` | `invalid_input` | `false` |
| `400 cwd_missing` | `cwd_missing` | `false` |
| `404 from_not_found` | 不带 `from` 重试一次 | — |
| `404`/`405`（`/v1/handoff` 不存在） | `hub_too_old` | — |
| 连不上 / `401` / 坏 JSON | `hub_unreachable` | `true` |

## CLI

```
pi-session-spawn --cwd DIR --kickoff TEXT | --kickoff-file PATH [--goal G]
                 [--source tool|cli|mailbox|auto|handoff] [--reuse-live] [--allow]
                 [--depth N] [--parent-goal G] [--parent-session ID] [--from ID]
                 [--dry-run] [--json]
pi-session-spawn --capability [--cwd DIR] [--json]
pi-session-spawn --list [--json]
```

- `--json` 时 stdout **只有一行** `JSON.stringify(result)`，其余日志进 stderr。
- `--dry-run` 只跑判定链，返回 `{ok:true, dryRun:true, plan, depth}`，不探测传输、不建会话、不写盘。
- 退出码：`0` 成功（含 hub 幂等命中）/ `2` 用法 / `3` 前置不满足（白名单、配额、深度）/
  `4` 环境不可用（hub 不可达、hub 太老、internal）。
- `--list` 的 `live` 是「presence 里还能看到这个 sessionId」的只读读数，不额外发请求。

**provenance 参数**（进程外调用方是 python，拿不到被拉起会话的 env）：`--depth` 传的是**调用链当前深度**
（本次 spawn 再 +1，与 env `PI_SESSION_SPAWN_DEPTH` 取较大者）；`--parent-goal` / `--parent-session`
只进审计与 ledger，不参与判据；`--source` 按**本服务被谁调用**报。depth 只在真的 spawn 一次时 +1。

`SpawnResult`：

```jsonc
{ "ok": true, "sessionId": "…", "transport": "hub", "reused": false, "dedupe": false,
  "kickoff": "posted", "pid": 1234, "url": "…", "depth": 1 }
// 失败
{ "ok": false, "reason": "hub_unreachable", "message": "…", "retryable": true }
```

`reason` 词表冻结（调用方只写日志、不按字符串分支）：`invalid_input` / `cwd_missing` /
`cwd_not_allowed` / `no-transport` / `too_many_peer` / `quota` / `depth_exceeded` / `dedupe` /
`too_many_live` / `prompt_rejected` / `session_locked` / `hub_unreachable` / `hub_too_old` / `internal`。
（`dedupe` 留在词表里兼容旧调用方，v1 不再产生它：幂等命中是 `ok:true, dedupe:true`。）

## 进程内 provider

```ts
const KEY = Symbol.for("pi.session.spawn.provider");
interface SpawnProvider {
  version: 1;
  capability(input?: { cwd?: string; source?: string }): Promise<SpawnCapability>;
  spawn(input: SpawnInput): Promise<SpawnResult>;
}
```

`capability()` **不产生副作用**（不 spawn、不写盘；只允许探 hub），返回
`{available, transport, envInjection, transports:[{id,available,reason?}], reasons, limits, live:{cwdPeers,hubsessions}}`。
`envInjection:false` 是 v1 的实话：hub 拉起的子进程不接受调用方 env。
`version` 的常量是 `SPAWN_API_VERSION`（旧名 `SPAWN_PROVIDER_VERSION` 是同值 alias）。
查找失败分两种：`no-provider`（没装/已注销）与 `version-mismatch:<got>:<want>`（装了但版本不认）——
`resolveSpawnProvider()` 返回结构化原因，`lookupSpawnProvider()` 只是兼容封装（都返回 `undefined`）。
没装本包 = 没有这个能力，调用方退化成自己的路径。

本包的 `exports` 只有 `"."`（0.2.0 起 `./api` 已摘掉：外部零 import 命中）。跨进程消费方走 provider
符号或 CLI（`pi-session-spawn --json`），不需要 import 本包源码。

## 输入 / 输出

`SpawnInput` 的必填只有 `cwd` 与 `kickoff`（brief 原文）；可选 `goal`、`source`、`reuseLive`、`allow`、
`dryRun`，以及 provenance 的 `depth` / `parentGoal` / `parentSessionId` / `from`。
`depth` **不是**「子会话深度」：它是调用链当前深度，服务 +1 后判上限。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `PI_SESSION_SPAWN_DEPTH` | `0` | 调用链当前深度（服务 +1 后判上限；坏值当 0） |
| `PI_SPAWN_MAX_DEPTH` | `2` | 递归拉起上限 |
| `PI_SPAWN_MAX_PEERS_PER_CWD` | `2` | 同 cwd 活平级会话上限（不含调用方） |
| `PI_SPAWN_MAX_PER_HOUR` | `4` | 全局每小时 spawn 次数上限（读 ledger） |
| `PI_SPAWN_ALLOW_FILE` | — | 差路：直接指定 `allow.json` |
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | allow.json 的根（与 handoff-watch 同口径） |
| `PI_HUB_URL` / `PI_HUB_TOKEN` / `PI_HUB_CONFIG_DIR` | — | 与 `pi-agent-handoff` 的 hub provider 同口径 |
| `PI_HUB` | — | `=1` 表示本会话由 hub 代管 ⇒ 工具面才会带 `from` |
| `PI_MAILBOX_DIR` | `<home>/.pi/agent/mailbox` | presence 只读（与 pi-mailbox 契约 D1 同口径）；投递不直接写根 |
| `PI_SESSION_SPAWN_MAILBOX_BIN` | `mailbox-send`（PATH） | 复用路径投递用的 CLI（测试/换路径） |

## 状态与所有权

本包是 `<agentDir>/state/session-spawn/**` 的**唯一写者**：

```
state/session-spawn/
  spawns/<sessionId>.json   # ledger：cwd/at/source/goal/depth/parentGoal/parentSession/transport/kickoff
  audit.log                 # JSONL：ts source cwd goal depth parentGoal parentSession transport sessionId reused dedupe kickoff ms rc reason
```

ledger 只服务 `--list` 与配额读数，**不参与幂等判定**（幂等归 hub）。
presence 与 `allow.json` 都是**只读**；复用路径的投递**只经 `mailbox-send` CLI**（不自己写
`mailbox/inbox/`：那个根的唯一写者是 pi-mailbox，`docs/ownership.md` §2 / G2 机检）。

## P2（本轮不做，等 hub 契约只增字段）

1. **本地传输**（tmux / 自养 rpc supervisor）——hub 掉线时不再是唯一失败面。
2. **`reuseLive` 上 hub**（显式 `reuseLive:true`，命中不广播 `session_added`）——现在的复用是本地
   presence 判定 + `mailbox-send` 投递。
3. **`boot-sessions.json` 扩 `labels`/`role`** 与 `name`/`model`/`prefix` 字段——v1 的 handoff 没有这些通道。
4. **子进程 env 注入**（`PI_SESSION_SPAWN_*` / `PI_HUB_BOOT` / `PI_MAILBOX_LABELS`）——
   `src/env.mjs` 的 `buildChildEnv()` 已写好形状，v1 **不调用**它。

## 安装

```bash
pi install npm:pi-session-spawn
# 或本地检出：settings.json 的 packages 指向本仓库的 pi-session-spawn
```

依赖 `pi-plugin-kit@0.6.0`；peer 是宿主 `@earendil-works/pi-coding-agent`（≥1.8.0）与 `typebox`。
