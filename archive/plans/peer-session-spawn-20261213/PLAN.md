# pi-session-spawn：「拉起一个平级会话」成为共享服务（2026-12-13）

状态：**草案 → 已冻结接口（§2）**；实施按 §6 lane 表推进。
仓：`~/pi-plugins`（monorepo，每子目录一个 npm 包）。消费方在仓外（`~/pi-hub-suite/pi-hub`、`~/.pi/agent/bin/handoff-watch`）。

## 0. 需求与现状（实测，不是推测）

用户要的四件事：

1. 需要**平级会话**（项目内另一个 pi 进程），不是 subagent：subagent 的上下文与 `contact_supervisor` 的
   「need a decision」把调度负担推回父会话；平级会话自己跑、自己收工、可被 `pi --resume` / hub attach 找到。
2. **「拉起一个会话」要成为多个插件的统一调用点**，不是每个包各写一份：今天至少 4 个地方在干这件事 ——
   `pi-hub boot`（`boot-sessions.json` 白名单 + systemd timer）、`handoff-watch`（`POST /v1/handoff`）、
   `pi-agent-handoff` 的 hub provider（同上）、`pi-auto` 的 `off next` marker（交 `handoff-watch` 消费）。
3. **mailbox 投递的前置是「目标项目已有 agent」**：`mailbox-send -C <dir>` 在目标目录没有名册条目时 exit 3，
   于是跨项目协调必须人工先拉一个会话（用户今天就在一个个手拉）。
4. 拉起动作的**白名单/配额**今天分散在 hub（`kickoffsPerDay`/`costPerDayUsd`/`maxAgeHours`/`MAX_LIVE`）与
   `handoff-watch`（`takeover/allow.json`，默认关）。新服务不许造第三份名单。

现状读数：hub 在跑（`systemctl --user is-active pi-hub.service` = active，MainPID 2290）；
`boot-sessions.json` 5 条；`pi-mailbox` presence 里已有 hub 拉起的 rpc 会话与桌面 TUI 会话两类。

## 1. 边界决定（含被否方案）

| 决定 | 理由 |
|---|---|
| 新包 **`pi-session-spawn`**（不是塞进 kit / hub / mailbox） | kit 是零依赖叶子、不碰进程；hub 是另一仓的独立服务；mailbox 是投递通道。新包只回答「谁、在哪、什么时候、怎么拉」。 |
| 进程内接口 = **provider 符号**，与 `pi.handoff.provider` 同形 | 已有先例（`pi-agent-handoff/src/provider.ts`、`pi-auto/src/units/session/handoff-bridge.ts`），调用方不需要硬依赖。 |
| 进程外接口 = **CLI `pi-session-spawn`（JSON）** | 仓外调用方（`handoff-watch` 是 python、`mailbox-send` 是纯 Node bin、systemd）不该 import 我们的 TS。 |
| 传输面 **v1 只做 hub**，`hub` 不可达 ⇒ 明确 `no-transport` 失败 | hub 已经拥有 rpc 生命周期、写保护（owner 指针）、attach、`MAX_LIVE`、幂等；插件里再养一套 supervisor 就是第二套会话主人。 |
| 本地传输（tmux/自养 rpc supervisor）**P2，v1 不做** | 1.x 的 tmux 托管已退役（记忆 `pi-hub-boot-launch-20261208`），不复活；真要脱离 hub 再单独立项。 |
| 白名单**不新造**：无值守来源读 `handoff-watch` 的 `takeover/allow.json`（只读），显式 `--allow` 可逐次放行 | 已有唯一真源 + fail-closed 语义（缺文件=全关），与 §0-4 一致。 |
| 同 cwd 默认**允许**新 peer（`--reuse-live` 才复用），但 (cwd, kickoffHash) 10 min 幂等 + 配额 | 「分担活」与「重复拉一个」是不同意图；防重靠幂等键而不是靠「同 cwd 只能一个」。 |
| 平级会话的**写冲突**不靠锁，靠 brief 约定工作域 | `pi-session-integrity` 的 owner 是**会话文件**级，不是 cwd 级；同 cwd 多会话是合法现状（pi-hub cwd 现存 5 个）。 |

被否：① 让 `mailbox-send` 直接 import 新包（bin 与包强耦合，且 npm 装出来不一定同层）——改为 CLI + fail-soft；
② 在插件侧再实现一套 hub HTTP 客户端给 handoff（本轮不动 handoff，见 §5）；③ 新造 `targets.json` 名单（第三份真源）。

## 2. 冻结接口 v1（改它要改本节 + 用例 + DOC）

### 2.1 进程内 provider

```ts
const KEY = Symbol.for("pi.session.spawn.provider");

interface SpawnProvider {
  version: 1;
  capability(input?: { cwd?: string; source?: Source }): SpawnCapability | Promise<SpawnCapability>;
  spawn(input: SpawnInput): SpawnResult | Promise<SpawnResult>;
}
```

`SpawnInput`：

| 字段 | 必填 | 语义 |
|---|---|---|
| `cwd` | ✓ | 目标项目根（绝对或 `~`，realpath 归一后匹配） |
| `kickoff` | ✓ | 新会话的首条用户消息（自包含；≤32 KB UTF-8，短于 1 字符拒收） |
| `goal` | | ≤200 字符，进审计与 kickoff 标题行 |
| `source` | ✓ | `tool` \| `cli` \| `mailbox` \| `auto` \| `handoff`（决定白名单口径与审计 `via`） |
| `name`/`model`/`boot` | | **v1 不支持**（hub 的 handoff 不带 name/model）。给了 ⇒ `invalid_input`，指向 P2；不做静默忽略 |
| `dedupeKey` | | 缺省 `sha256(realpath(cwd) + "\n" + kickoff)`；同键 10 min 内重放回原 sessionId |
| `reuseLive` | | 默认 `false`。`true` 且该 cwd 已有活会话 ⇒ 不发新会话，改投该会话（返回 `reused:true`） |
| `boot` | | `true` ⇒ 给子进程 `PI_HUB_BOOT=1`（pi-auto 的 boot-brief 只认这个位） |
| `labels`/`role` | | 透传 `PI_MAILBOX_LABELS`（`role:<role>`、`project:<basename>`、`spawned-by:<sessionId8>`，上限 4 条） |
| `workScope` | | 可选一行「工作域」，写进 kickoff 尾注（例：`pi-auto/src/**`）；不解析、不校验 |
| `depth` | | 调用方不传；从 env `PI_SESSION_SPAWN_DEPTH` 继承 +1，超过 `PI_SPAWN_MAX_DEPTH`（默认 2）拒收 |

`SpawnResult`：

```ts
{ ok: true, sessionId: string, transport: "hub", reused: boolean, dedupe: boolean,
  kickoff: "posted" | "delivered", pid?: number, url?: string, depth: number }
| { ok: false, reason: SpawnReason, message: string, retryable?: boolean, candidates?: Array<{id, cwd, pid}> }
```

`reason` 词表（**冻结，调用方只写日志不按字符串分支**）：
`invalid_input` / `cwd_missing` / `cwd_not_allowed` / `no-transport` / `too_many_peer` / `quota`
/ `depth_exceeded` / `dedupe` / `too_many_live` / `prompt_rejected` / `session_locked` / `hub_unreachable`
/ `hub_too_old` / `internal`。

`capability()` 返回 `{available, transport, transports:[{id,available,reason?}], reasons:[], limits:{...}, live:{cwdPeers, hubsessions}}`；
**不产生副作用、不 spawn、不写盘**（可以探测 hub `GET /v1/handoff`）。

### 2.2 CLI（`bin/pi-session-spawn.mjs`，纯 node，无 strip loader）

```
pi-session-spawn --cwd DIR --kickoff TEXT | --kickoff-file PATH [--goal G] [--name N] [--model M]
                 [--source tool|cli|mailbox|auto|handoff] [--dedupe-key K] [--reuse-live]
                 [--boot] [--role R] [--labels a,b] [--work-scope TEXT] [--allow]
                 [--depth N] [--parent-goal G] [--parent-session ID]
                 [--dry-run] [--json]
pi-session-spawn --capability [--cwd DIR] [--json]
pi-session-spawn --list [--json]       # 本服务拉起过且记录在 ledger 的会话（含 ledger 里 hub id 是否还活）
```

退出码沿用 `mailbox-send` 的分层：`0` 成功 / `2` 用法 / `3` 前置不满足（白名单、配额、深度、dedupe 命中且
没有 `--accept-dedupe`）/ `4` 环境不可用（hub 不可达、hub 太老、写不进 state）。
`--json` 恒定输出 `SpawnResult` 一行（stdout 只有它，日志进 stderr）。

**provenance 参数（2026-12-13 与 pi-auto 消费方约定，冻结）**：进程外调用方（`handoff-watch` 是 python）
拿不到被拉起会话的 env，所以 `--depth N` / `--parent-goal G` / `--parent-session ID` 是显式透传口：
`--depth` 传的是**调用链当前深度**，spawn 动作再 +1（与 env `PI_SESSION_SPAWN_DEPTH` 同义，二者都给以较大者计）；
`--parent-goal` 只进审计与子进程 env，不参与判据；`--source` 仍按**本服务被谁调用**报（watcher 调就报 `handoff`）。
深度只在「真的 spawn 一次」时 +1，marker/env 透传不 +1（pi-auto 侧注释同口径）。

### 2.3 子进程 env（新会话可自识别，供 pi-auto/pi-mailbox/hub 消费）

`PI_SESSION_SPAWN=1`、`PI_SESSION_SPAWN_SOURCE=<source>`、`PI_SESSION_SPAWN_DEPTH=<n>`、
`PI_SESSION_SPAWN_PARENT=<调用方 sessionId 或 "cli">`、`PI_SESSION_SPAWN_GOAL=<goal>`；
`boot:true` 时另有 `PI_HUB_BOOT=1`；`labels/role` 走 `PI_MAILBOX_LABELS`。
这些位**只加不解析项目文法**；pi-auto 的 boot-brief 继续只认 `PI_HUB_BOOT`（不改它的判据）。

### 2.4 kickoff 形状（**v1 由 hub 生成头，不再自带标签**）

hub-handoff-r1 冻结点：`POST /v1/handoff` 自己拼 `【pi:handoff:kickoff】 # <goal>` + 空行 + `<brief>`。
所以 v1 的 kickoff = **调用方给的 brief 原文**（自包含，40 字符～32 KB），provenance 不进正文：
- 标签：接受 `【pi:handoff:kickoff】`（消费者一条正则就能分类，与 `【pi:auto:takeover】` 同族）；
- provenance：`source`/`depth`/`parentGoal` 只进审计、ledger 与子进程 env（§2.3），不写进用户消息；
- `workScope`：v1 由调用方自己写进 brief（本服务不做尾部拼接：hub 的 brief 字节上限按原文计）；
- P2（本地传输）才需要自己拼 `【pi:session-spawn:<source>】` 头。

**入参闸修正（hub 契约）**：`kickoff.trim().length >= 40` 且 UTF-8 ≤ 32768 字节；不满足 ⇒ `invalid_input`
（不偷偷 padding，也不截断：让调用方自己把 brief 写够）。

## 3. 判定链（一次 `spawn` 的固定顺序，纯函数 + 副作用分离）

1. **入参闸**：cwd 非空且 realpath 存在 ⇒ 否则 `cwd_missing`；kickoff 非空 ⇒ `invalid_input`；深度 ≤ 上限。
2. **来源闸**：`source ∈ {mailbox, auto, handoff}`（无值守）⇒ 必须 `--allow` 或该 realpath 在
   `allow.json` 里 `enabled`（`defaultEnabled` 同样生效）；`tool`/`cli` 默认放行。
3. **反重闸**：`(cwd,dedupeKey)` 10 min 内命中 ⇒ `dedupe` + 回原 id（`--accept-dedupe` 视为成功）。
4. **复用闸**：`reuseLive:true` 且 presence/hub 里该 cwd 有活会话且 `busy!=true` ⇒ 投 mailbox 消息，
   返回 `reused:true, kickoff:"delivered"`；没有活会话 ⇒ 继续。
5. **配额闸**：同 cwd 活 peer 数（presence 计数，排除调用方自己）≥ `PI_SPAWN_MAX_PEERS_PER_CWD`（默认 2）
   ⇒ `too_many_peer`；本小时全局 spawn 数 ≥ `PI_SPAWN_MAX_PER_HOUR`（默认 4）⇒ `quota`。
6. **传输闸**：hub 可达（`GET /v1/handoff` 200）⇒ 建会话 + 投 kickoff；否则 `hub_unreachable` / `hub_too_old`。
7. **落账**：`state/session-spawn/spawns/<sessionId>.json`（ledger）+ `audit.log` 一行。
   审计字段：`ts source cwd goal depth dedupeKey transport sessionId reused kickoff ms rc reason`。

所有阈值都有 env 覆盖，且**读不到/非法值回落默认**（不 fail-open 到无限）。

## 4. 传输实现（v1 = hub 的 `POST /v1/handoff`，2026-12-13 hub owner 定稿）

hub owner 回复要点：**不新开 `/v1/spawn`**；`POST /v1/handoff` 已经是「建平级会话 + 投 kickoff +
10 min 幂等 + 可选停旧会话」，且已在 `src/session-token.mjs` 的 `SESSION_TOKEN_ROUTES` 里（窄令牌可用）。
代价（已接受）：kickoff 必带冻结前缀 `【pi:handoff:kickoff】 # <goal>`；brief 40 字符下限 / 32 KB 上限；
`kind ∈ {auto,tool,renew}`；必建新会话、没有 name/model、没有 reuseLive。要通用化时走「给 `/v1/handoff`
只增字段」（`name?`/`model?`/`prefix?`），不做第二套幂等/血缘/广播。

`src/transports/hub.mjs`：

- 端点解析：`PI_HUB_URL` > `~/.config/pi-hub/listen.json`（`0.0.0.0` → `127.0.0.1`）；token：
  `PI_HUB_TOKEN`（窄令牌）> `~/.config/pi-hub/token`。与 `pi-agent-handoff/src/providers/hub.ts` 同口径（本轮不合并）。
- 一次调用：`POST /v1/handoff {cwd, brief, goal?, kind, stopOld:false, from?}`；
  `201` = 新建，`200` = 命中 hub 幂等（`dedupe:true`，回同一 id）。
- `from`：只在调用方是 hub 代管会话时给（`PI_HUB=1` + `PI_SESSION_ID`，或 CLI `--from`）；否则省略
  （hub 用 `unattached` 当键）——桌面 TUI 会话不 hub 注册，给了只会 404 `from_not_found`。
- `kind` 映射：`source ∈ {auto,handoff}` ⇒ `"auto"`；`source ∈ {tool,cli,mailbox}` ⇒ `"tool"`。
- 幂等：**完全交给 hub**（`(from, sha256(brief))` 10 min，进程内表，重启失效）；插件不建第二张表。
  插件本地只记 ledger（上次调用结果），不做第二层「会不会建出第二个会话」的判据。
- 错误映射（hub owner 给的口径）：`429 too_many_live` ⇒ `too_many_live` + `retryable:true`；
  `409 session_locked` ⇒ `session_locked`（**不重试**，「别抢」）；`409 old_busy|prompt_rejected` ⇒ 原样保留，
  `retryable` 按码；`400 brief_too_short|brief_too_large|cwd_missing` ⇒ `invalid_input`/`cwd_missing`；
  `404 from_not_found` ⇒ 不带 `from` 重试一次；连不上/401/坏 JSON ⇒ `hub_unreachable`；
  `/v1/handoff` 404（老 hub）⇒ `hub_too_old`。
- 不做：不 abort 别的会话（`stopOld` 恒 false）、不改 hub 设置、不读 boot-state、不广播。

`src/transports/local.mjs`（P2 占位）：`capability` 报 `available:false, reason:"not-implemented"`，
CLI 明确输出「本地传输未实现，请起 hub」。**不要**在 P2 之前偷偷 spawn 裸 `pi --mode rpc`。

## 5. 消费方接线（v1 范围）

| 消费方 | 改动 | 文件 | 语义 |
|---|---|---|---|
| **pi-mailbox**（投递） | `mailbox-send` 新增 `--spawn-if-missing`（+ `--spawn-goal/--spawn-role/--spawn-labels/--spawn-allow`） | `pi-mailbox/bin/mailbox-send` | 目前「无匹配会话 ⇒ exit 3」的路径上，先调 CLI 拉平级会话，再按返回 sessionId 投递（`--spawn-if-missing` 隐含 `--session-id <new>`）；CLI 不存在/失败 ⇒ 保持原 exit 3 并在 stderr 给出 `session-spawn` 的原因，不伪成功 |
| **handoff-watch**（收工接手） | 把直接 `POST /v1/handoff` 换成 `pi-session-spawn --json --source handoff --kickoff <brief> --goal <next> --depth <marker.spawn.depth|0> --parent-goal <next> --parent-session <marker.sessionId>`；CLI 缺失/`no-transport` 回退旧 hub 直连 | `~/.pi/agent/bin/handoff-watch`（仓外，单独一拍） | 白名单/claim/退避仍归 handoff-watch，服务只负责「拉」。**删除 marker 的判据（消费方要求，冻结）**：只有 `ok:true`（或 dedupe 视为成功）才删 marker；`ok:false` 且 `retryable:true` ⇒ **保留 marker**、只落审计（不加自己的一层去抖，避免与 marker 的 24h TTL/冷却打架）；`ok:false` 且非 retryable ⇒ 按失败退避，marker 到期自然失效 |
| **pi-agent-handoff** | 本轮不改（hub provider 继续走 `/v1/handoff`，语义是「交接 + 停旧会话」，不是「拉平级」） | — | 未来若 hub 的 `/v1/spawn` 稳定，可把「建新会话」那段收敛到本包；本轮不做 |
| **pi-auto** | 本轮不改 `off next` marker；仅**读** `PI_SESSION_SPAWN_*` 做审计字段（可选 P2） | — | marker → handoff-watch → session-spawn 已是完整链路；pi-auto 不成为第二个拉起点 |
| **pi-hub boot** | 不改；`boot-sessions.json` 继续是 hub 的名单 | — | 名单消费见 §3-2（只读 allow.json，不读 boot-sessions.json，避免跨仓字段未定就耦合） |
| **pi-hub-status** | P2：`/hub` 增加一行 `spawn:` 能力读数（capability 的 transports/limits） | `pi-hub-status/src/status.ts` | 只读 |

`pi-auto` 的 agent 面另有一个天然入口：本包注册的工具 `spawn_peer_session`（§6 lane A），
任何会话（含平级会话自己）都能直接拉下一个 peer，depth 闸防递归风暴。

## 6. lane 表（实施口径；文件域互斥）

| lane | 边界（只写这些） | 内容 | gate | 依赖 |
|---|---|---|---|---|
| **A**（worker） | `pi-session-spawn/**`、`package.json`（workspaces 行） | 新包骨架：`src/{core,policy,spawn-api,state}.mjs` + `src/transports/hub.mjs` + `bin/pi-session-spawn.mjs` + `extensions/pi-session-spawn.ts`（tool `spawn_peer_session`、命令 `/spawn`、provider 注册）+ `test/*.test.mjs` | `npm test -w pi-session-spawn` + `npm run typecheck` | 无（本 PLAN §2/§3/§4 是冻结规格） |
| **B**（worker，与 A 并行） | `pi-mailbox/bin/mailbox-send`、`pi-mailbox/test/*`（**只加一个 test 文件**）、`pi-mailbox/README.md`、`pi-mailbox/contract.md`（只加 §「spawn-on-miss」） | `--spawn-if-missing` 与 fail-soft 回退；用假 CLI（临时 dir 里放 stub）测，不起真 hub | `npm test -w pi-mailbox` + `node pi-mailbox/bin/contract-check.mjs` | 规格 §2.2（不依赖 A 的代码，测试用 stub） |
| **C**（父会话） | `handoff-watch`（仓外） | 切到 CLI + 旧 hub 直连回退（改 `~/.pi/agent/bin/handoff-watch`，`--selftest` 必须仍绿） | `handoff-watch --selftest` + `--dry` 真读数 | A 落地后 |
| **D**（父会话/文档 worker） | `registry.tsv`、`.pi/responsibility/registration.tsv`、`README.md`、`docs/ownership.md`、`pi-session-spawn/{README,CHANGELOG}.md` | 登记面 + 状态根 owner（`state/session-spawn/**` 新写者）+ 两处工具名/事件表 | `bash tools/verify.sh --tests` | A+B |
| **E**（reviewer，独立） | 只读 | 复跑 A/B/D 的 gate，独立验证 §7 的阴性控制（不吃 worker 自报） | 同各 lane | A+B+D |

并发纪律：A 与 B 文件域不相交；C/D 在 A/B 之后；同一包不许双写者。

## 7. 验收（含阴性控制；数字必须能指回命令）

A 包用例（`node --test pi-session-spawn/test/*.test.mjs`）至少覆盖：

1. 正路：假 hub（本地 http server）返回 200 ⇒ `ok,transport:hub,kickoff:posted`，两次调用（建/投）顺序正确。
2. **阴性**：hub 不可达（端口关）⇒ `hub_unreachable` 且 **零写盘**（ledger/audit 都不新增）。
3. **阴性**：`cwd_missing`（不存在目录）⇒ 拒绝且不调用 hub（假 server 零请求计数）。
4. **阴性**：无值守来源 + allow.json 缺文件 ⇒ `cwd_not_allowed`；`enabled:true` 后才放行（fail-closed 对拍）。
5. **阴性**：depth 超过上限 ⇒ `depth_exceeded`，且**不**把 `PI_SESSION_SPAWN_DEPTH` 传给任何进程。
6. 幂等：同 `(cwd,kickoff)` 10 min 内第二次 ⇒ `dedupe:true` 同 id，hub 只建一次（请求计数=1）。
7. `reuseLive:true` + presence 有活会话 ⇒ `reused:true`，走 mailbox 投递，不建会话。
8. 配额：同 cwd 活 peer 达上限 ⇒ `too_many_peer`；全局小时配额 ⇒ `quota`。
9. `too_many_live` 从 hub 映射保留 code；建了会话但 prompt 409 ⇒ `prompt_rejected` + `DELETE` 被调用。
10. env 注入表：子进程 env 形状（用假 transport 截获 env dict 断言 5 个键 + labels 上限 4 条）。
11. kickoff 形状：标签行 + goal + 原文 + 可选工作域行（逐字断言）。
12. 空/坏 env 阈值回落默认（`PI_SPAWN_MAX_PER_HOUR=abc` ⇒ 4）。

B 包用例：`--spawn-if-missing` 在无匹配会话时调 stub CLI（断言 argv 含 `--cwd/--kickoff/--source mailbox`）、
stub 失败 ⇒ 原 exit 3 + stderr 原因、`--dry-run` 不调 CLI、有匹配会话时**不**调 CLI（阴性控制）。

C：`handoff-watch --selftest` 全绿 + `--dry` 输出 plan 不动作。

D：`bash tools/verify.sh --tests` 全 PASS/SKIP 合计与 `registry.tsv` 一致（用例数写进 status 列）。

真机 smoke（人工确认后做，不默认烧额度）：临时目录 `/tmp/spawn-smoke-$$` 下 `--source cli` 拉一个 peer，
`GET /v1/sessions?live=1` 能看到新 id、首条 user text 带 `【pi:session-spawn:cli】`，随后 `DELETE` 收掉；
读数落 `lanes/A/SMOKE.md`。

## 8. 与 hub / pi-auto 两个消费方的共识（2026-12-13，已通过 mailbox 回复）

| 问题 | hub owner 结论 | 本计划落地 |
|---|---|---|
| `POST /v1/spawn` | **不做**；用 `POST /v1/handoff`（窄令牌已放行） | §4 已改 |
| 幂等 | 放 hub（进程内 10 min，重启失效；真正防重复靠 reuseLive/presence） | 插件不建第二张表 |
| `reuseLive` | 想放 hub，但要显式 `reuseLive:true`、命中不广播 session_added | v1 先用 presence 判定后走 mailbox 投递（§3-4），P2 再提给 hub |
| `boot-sessions.json` 扩 `labels/role` | 可以（`labels[]` ≤8 项 × ≤32 字符，`role` 词表由插件给、hub 只透传；未知字段原样保留） | v1 不依赖，P2 再提 |
| 两层闸 | hub `MAX_LIVE` 缺省 **3**（现网 5 来自 settings 覆盖），满额 = **429 `too_many_live`**；`session_locked` 不重试 | §4 错误映射已按此改 |
| handoff-watch 改调 CLI + 回退 | 可以，hub 契约不动；回退安全（同 `(from,briefHash)` 10 min 回 200 同一 id） | §5 不变 |

pi-auto 消费方结论：

- 拉起只归 `handoff-watch`（进程外触发）；pi-auto **不新增 spawn 工具面、不在 `off` 里 spawn**
  （会话内 spawn 会与 watcher 抢同一 marker；`off+next` 的判定只有 watcher 能做）。
- marker 删除判据：只有 `ok:true`（dedupe 视为成功）才删；`retryable:true` **保留 marker**、只落审计；不加去抖。
- CLI 必须支持 `--depth/--parent-goal/--parent-session` provenance 参数（进程外拿不到 env），`--source` 仍报 `handoff`。
- depth 只在真 spawn 时 +1；marker/env 透传不 +1。
- `PI_HUB_BOOT=1` 仍是 boot-brief 的**唯一判据**；`PI_SESSION_SPAWN_*` 只做审计字段（缺省不写）。

## 9. 发布与文档（D lane）

- npm 名 `pi-session-spawn@0.1.0`，`files` 只含 `src bin extensions README CHANGELOG LICENSE`；先 `npm pack --dry-run`。
- `registry.tsv` 新增一行（group=自研插件，install 段：`settings.json: ../../pi-plugins/pi-session-spawn ; npm:pi-session-spawn@0.1.0 ; CLI: bin/pi-session-spawn.mjs`），
  `pi-plugins refresh` 重建 README。
- `.pi/responsibility/registration.tsv` 三个注册面（tool `spawn_peer_session`、command `spawn`、provider `pi.session.spawn.provider`、cli `pi-session-spawn`）；
  `scripts/check-registration-matrix.mjs --write` 后跑 `--check`。
- `docs/ownership.md` §2 加状态根 `state/session-spawn/**`（唯一写者本包，读者人/hub-status）、
  §1 不加事件（本包不挂 settle 派发；`tool_call` 也不挂）。
- `~/.pi/agent/settings.json` 的 `packages` 加本包（D lane 收口时做，先 `pi -p --no-session` 冒烟）。
- 发布面：先发 `pi-session-spawn`（它依赖 `pi-plugin-kit` 已发），再动 `pi-mailbox`（它**不**加依赖）。

## 10. 本轮不做

- 本地传输（tmux / 自养 rpc supervisor）；hub 掉线时就是明确失败。
- 合并 `pi-agent-handoff/src/providers/hub.ts` 与 `pi-session-spawn/src/transports/hub.mjs`（两包独立发布，重复面已用「只读端点解析」隔离）。
- 改 hub 的 boot / MAX_LIVE / 名单语义；改 pi-auto 的 `off next` marker。
- 自动清理别的会话（`--stop` 只对本地传输有意义；hub 会话归 hub 删）。
- 把 mailbox 的寻址扩成「按项目自动发现目录」（v1 只接受显式 `--cwd`/`-C`）。
- **pi-auto 侧不新增任何 spawn 工具面 / 不走进程内 spawn**（2026-12-13 消费方回复，已采纳）：
  `off+next` 的触发点本来就是「原进程已死」，只有 watcher 能判（pid/procStart/owner/claim/TTL/allow/冷却）；
  会话内直接 spawn 会与 watcher 抢同一个 marker。平级会话的决策权留在会话内 agent（用本包工具），不放插件层自动发。
  pi-auto 未来只接 provider 符号做能力探测 + 失败文案（同 `handoff-bridge` 口径），不实现传输。

## 11. 风险

| 风险 | 处理 |
|---|---|
| 递归拉会话把机器拉满 | depth 上限 2（env 继承，不可伪造绕过：服务自己算 depth 不读命令行） + 同 cwd 2 + 每小时 4 + 审计 |
| 平级会话写坏同一批文件 | brief 里的 `workScope` 约定；不引入新锁（owner 是会话级已有的） |
| 与 hub boot 撞车（同 cwd 两个 kickoff） | hub boot 的 `live` 判定 + 我们的 presence 判定；`source:auto` 走同一份 `allow.json` |
| hub 版本旧（无 `/v1/spawn`） | 两步回退 + `hub_too_old` 审计；不假装成功 |
| mailbox 的 fail-soft 让「投递失败」变得不可见 | stderr 必带 session-spawn 的 `reason` + 保留 exit 3；`--json` 里给 `spawn:{}` |

## 12. 实施记录（2026-12-13）

| lane | 结果 | 读数（可复跑） |
|---|---|---|
| A（包骨架） | `pi-session-spawn@0.1.0`：`src/{env,policy,state,spawn-api}.mjs` + `src/transports/{hub,local}.mjs` + `bin/pi-session-spawn.mjs` + `extensions/pi-session-spawn.ts` + 11 个测试文件 | `npm test -w pi-session-spawn` → **45 pass / 0 fail / 0 skip**；`npm run typecheck` 0；`npm run pack:dry` 12 文件 |
| A 收敛 | hub owner 定稿后重写传输面：单次 `POST /v1/handoff`（删 `/v1/spawn`、两步回退、`DELETE` 回滚、本地幂等闸、v1 兑现不了的 `--name/--model/--boot/--role/--labels/--work-scope`、env 注入承诺） | 同上；`--capability` 真机读数：`{"available":true,"transport":"hub","envInjection":false,…}` |
| B（mailbox） | `mailbox-send --spawn-if-missing`（+`--spawn-goal/--spawn-allow/--spawn-bin`）：只挂在旧 exit 3 那条路；成功即「kickoff 已送达」，不写第二份 inbox；CLI 缺失/失败保留 exit 3 + `spawn: <reason>` | `npm test -w pi-mailbox` → **132 pass / 0 fail**；`contract-check` **30/30** |
| C（handoff-watch） | 接手动作为「先调 CLI，`no-transport|hub_unreachable|hub_too_old`/CLI 缺失/非 0 ⇒ 回退旧 `POST /v1/handoff`」；marker 只在 `ok:true`/dedupe 时删，retryable 保留只落审计；不加去抖 | `handoff-watch --selftest` → **30/30 PASS**（原 21 + 新增 9）；`--dry --json` 真读数可跑 |
| D（登记/文档） | registry.tsv 新行、registration.tsv 重生成（83 行 / 14 包）、docs/ownership.md（新状态根 + tool/command + session_shutdown）、G2 白名单（`state/session-spawn` owner；`state/auto`/mailbox 根只读读者）、CI matrix 加包、README 重建、settings.packages 装包 | `bash tools/verify.sh --tests` → **11 腿全 PASS**；`pi -p --no-session` 冒烟 `ok` |
| E（复核） | 独立 reviewer 复跑（见 `REVIEW.md`） | — |

与草案的偏差（都以「诚实、不假绿」为准）：

1. **不再有 `PI_SESSION_SPAWN_*` / `PI_MAILBOX_LABELS` 注入**：hub 的 handoff 没有 env 通道，capability 如实报
   `envInjection:false`；provenance（source/depth/parentGoal/parentSession/from）只进 ledger/audit。P2 本地传输才谈 env。
2. **复用投递只经 `mailbox-send` CLI**：不自己写 `mailbox/inbox/`（mailbox 根唯一写者是 pi-mailbox，G2 机检）；
   失败码 `mailbox_missing` / `mailbox_failed`，**不**退化成「新建一个会话」。
3. **幂等只有 hub 一张表**：插件拿 `200 dedupe:true` 当「已消费」；本地不再有 dedupe 判据（避免 TTL 漂移与「ledger 说成功、会话已死」）。
4. **`--role/--labels` 从 CLI 与 mailbox 选项里删掉**（v1 无法兑现，不做静默忽略）；`boot-sessions.json` 的
   `labels/role` 留 P2，按 hub owner 给的固定维度做。
5. **两条 pre-existing 发布面 block 顺手修掉了**（都不是本包的）：`pi-wechat-gateway/README.md` 的 `~/pi-plugins`
   绝对路径改 `<repo>/…`；`pi-agent-handoff/extensions/pi-subagents-support.ts` 注释里的 `git:git@github.com`
   SSH URL 改成 `git:git@<host>`（原被 email 规则误报）。修完 `prepublish-scan` block=0（仍 118 advisory，属既有基线）。
6. **用例数基线同步**：`pi-agent-handoff 127` / `pi-mailbox 132` / `pi-auto 170` / `pi-wechat-gateway 93` /
   `pi-session-spawn 45`（前四个是本轮之前别的 lane 加的用例没回写 registry，release-face --tests 一并修红）。

未做（按 §10）：本地传输、reuseLive 上 hub、boot-sessions labels/role、pi-auto 侧 spawn 面、真机 smoke
（会烧一轮额度，需人工点头；`--capability`/`--list` 已对真 hub 跑过）。

收口读数：`pi-plugins` 仓 `c32c203`（GitHub + USTC 双远端已推）；`~/.pi/agent` 仓 `4486820`（handoff-watch +
settings.packages，已推）；复核发现 P0=0 / P1=2 / P2=5 已全部处理（见 `REVIEW.md`「处理记录」）；
`bash tools/verify.sh --tests` = pass 11 / skip 0 / fail 0。

## 13. 真机 smoke + 发布（2026-12-13，用户当场授权）

### 13.1 真机 smoke（真 hub，三个场景，读数均为当场输出）

| 场景 | 命令 | 读数 |
|---|---|---|
| A CLI 拉起 | `pi-session-spawn --cwd /tmp/spawn-smoke-A --source cli --goal … --kickoff … --json` | `{"ok":true,"sessionId":"45589e52-…","transport":"hub","reused":false,"dedupe":false,"kickoff":"posted","depth":1,"persisted":true}`，rc=0，耗时 585 ms；hub `?live=1` 看到该会话 `status=idle`，`firstUserText` 以**冻结前缀** `【pi:handoff:kickoff】 # spawn smoke A` 开头；ledger + audit 各一条；平级会话自己回了 `smoke-ok` 并 `auto_switch off`（证据：其会话文末 `smoke-ok 已收工`） |
| B mailbox 拉起 | `mailbox-send -C /tmp/spawn-smoke-B --spawn-if-missing "…"` | 未给 `--spawn-allow` ⇒ `spawn: cwd_not_allowed` + exit 3（**fail-closed 真机成立**）；加 `--spawn-allow` ⇒ `spawned 28260d8a-… (kickoff=delivered)`，rc=0；ledger `source:"mailbox"`；平级会话回 `smoke-b-ok` 并 off |
| C 复用不建会话 | 伪造一份活 presence（真 sleep pid + 正确 procStart）+ `mailbox-send -C /tmp/spawn-smoke-C --spawn-if-missing` 与 `pi-session-spawn --reuse-live --json` | mailbox 直接投给该 pid（rc=0）；CLI 返回 `{"ok":true,"sessionId":"smoke-reuse-fake","reused":true,"kickoff":"delivered","pid":256456}`；hub 该 cwd 新会话数 **0**；`inbox/<pid>/` 落的 2 条均被 `mailbox-send` 写（本包未自写） |

清理：A/B 两个 hub 会话 `DELETE /v1/sessions/:id` 均 **200**，`?live=1` 筛 `/tmp/spawn-smoke*` = **0**；伪造 presence 与 inbox 已删；本机 `~/.pi/agent/bin/pi-session-spawn` 软链已建（smoke B 第一次报 `spawnSync pi-session-spawn ENOENT` 就是缺这个入口，已补并有 registry 记录）。

### 13.2 npm 发布

- `npm-pub whoami` = `xuqianhui`；`~/.npmrc` 是 `_authToken=${NPM_TOKEN}` 模板（无字面 token）。
- `npm-pub publish -w pi-session-spawn --access public` ⇒ `+ pi-session-spawn@0.1.0`（回显 `being processed`）。
- registry 实测：`04:36:55` 只有 `0.0.0-stage` 占位 → `04:38:11` `0.1.0` 生效，`dist-tags.latest = 0.1.0`（**无需** `npm stage approve`，也没有 EOTP）。
- 公开源码快照：`scripts/export-public-snapshot.sh`（新增 pi-session-spawn 到 PKGS）导出 334 文件 4.4M，scan-dir `block=0`；同步到 `pi-plugins-src` 仓 commit `af6ada1` 已推；`check-release-face --verify-snapshot` = **14/14 一致**。
- 顺手修了一个 scanner 误报（`private-patterns.mjs` 的 email 规则吃掉 `git:git@github.com:…` 这类 SSH 端点）：加 `(?!git@)(?<!g)(?<!gi)(?<!git)`，`--self-test` 49 例仍 0 fail，全仓 scan block=0。
