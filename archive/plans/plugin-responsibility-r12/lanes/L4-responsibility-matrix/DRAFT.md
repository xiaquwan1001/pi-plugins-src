# L4 职责矩阵草案（plugin-responsibility-r12）

- 状态：**草案（只读调查，未改任何代码、未提交、未发消息）**
- 仓：`/home/xuqianhui/pi-plugins`，基线 commit `c2d42f4`（`fix(test): 隔离宿主 PI_HUB* env`）
- 覆盖 13 个 workspace 包：pi-auto / pi-mailbox / pi-agent-handoff / pi-hub-status / pi-session-integrity /
  pi-reload-queue / pi-file-write-guard / context-meter / pi-undo / web-search / pi-wechat-gateway /
  mcp-stdio-server / pi-plugin-kit
- 取证方式：`grep -n` + 逐文件通读源码（不含 test 目录，除标注处）。所有 `file:line` 均为本次实测。
- 标记：[D] 直接证据（源码/文件原文）· [I] 解释（对直接证据的语义归纳）· [N] 推断（未直接读到生产者/消费方）

---

## 1 注册面矩阵（file:line）

### 1.1 入口面（`package.json` 的 `pi` 字段 / settings.packages / 非 pi 入口）

| 包（npm 名@版本） | `pi.extensions` / `pi.skills` | settings.packages | 其它入口 |
|---|---|---|---|
| pi-auto（`pi-auto-unattended@3.1.3`） | `./extensions/pi-auto.ts` [D] | ✅ `~/.pi/agent/settings.json:10` | — |
| pi-mailbox（`pi-mailbox@0.9.1`） | `./index.ts` [D] | ✅ `:12` | `bin/mailbox-send`（CLI 写方）+ `./contract` 导出（`package.json exports`） |
| pi-agent-handoff（`pi-agent-handoff@0.9.2`） | `./extensions/pi-agent-handoff.ts` + `skills/` | ✅ `:9` | `exports["./handoff-api"] → src/handoff-api.ts`（跨包 API 面） |
| pi-hub-status（`pi-hub-status@0.1.0`） | `./extensions/pi-hub-status.ts` + `skills/` | ❌ **未登记**（`registry.tsv:74` 明说「本机不吃这一口」） | `exports["./status"] → src/status.ts` |
| pi-session-integrity（`pi-session-integrity@0.5.4`） | `./extensions/session-guard.ts` | ✅ `:15` | `bin/pi-session-integrity.mjs`（CLI）+ `exports["."] → core.mjs` |
| pi-reload-queue（`pi-reload-queue@0.1.4`） | `./extensions/pi-reload-queue.ts` | ✅ `:17` | `exports["./queue"]` |
| pi-file-write-guard（`pi-file-write-guard@0.4.1`） | `./extensions/write-guard.ts` | ✅ `:14` | — |
| context-meter（`pi-context-readout@0.1.7`） | `./extensions/pi-context-readout.ts` | ✅ `:8` | — |
| pi-undo（`pi-undo-stack@0.1.5`） | `./extensions/undo.ts` | ✅ `:11` | — |
| web-search（`pi-web-search-local@0.3.5`） | `./index.ts` | ✅ `:13` | `bin/` CLI + `mcp-server.mjs`（MCP 面，供 mcp-stdio-server 复用） |
| pi-wechat-gateway（`@0.8.2`） | 只有 `skills/`（**无扩展**） | ❌ | systemd user unit + MCP `mcp.json` 的 `wechat`（`registry.tsv:54`） |
| mcp-stdio-server（`@0.2.2`） | 无 | ❌ | 纯 stdio MCP 骨架（`index.mjs`） |
| pi-plugin-kit（`@0.3.0`） | 无 | ❌ | 纯叶子库（`index.mjs`），`workspace 内部依赖`（`registry.tsv:71`） |

`settings.packages` 原文（`~/.pi/agent/settings.json`，仓外文件，机检需 SKIP 兜底）：
`context-meter`(8) / `pi-agent-handoff`(9) / `pi-auto`(10) / `pi-undo`(11) / `pi-mailbox`(12) / `web-search`(13) /
`pi-file-write-guard`(14) / `pi-session-integrity`(15) / `npm:@pi-archimedes/sudo@2.16.0`(16) / `pi-reload-queue`(17) [D]

### 1.2 注册面（tool / command / event / provider）

| 包 | registerTool | registerCommand | `pi.on(...)` | provider / globalThis |
|---|---|---|---|---|
| pi-auto | `auto_bg` `src/units/bg/index.ts:191`（name:192）· `auto_switch` `src/units/session/switch.ts:60`（name:61）· `auto_timer` `src/units/timer/index.ts:135`（name:136） | `/auto` `switch.ts:216` · `/timer` `timer/index.ts:255` | `agent_before_settle` ext:67 · `agent_settled` :68 · `agent_end` :71 · `turn_end` :75 · `tool_execution_start` :84 · `session_start` :88 · `session_shutdown` :119（均在 `extensions/pi-auto.ts`） | **只消费** `globalThis[Symbol.for("pi.handoff.provider")]`（`src/units/session/handoff-bridge.ts:21`），不注册 |
| pi-mailbox | 无 | `/mailbox` `index.ts:257` | `session_start` :190 · `session_info_changed` :247 · `session_shutdown` :254 | 无（用文件名册 `/presence/<pid>.json` 当注册面）[I] |
| pi-agent-handoff | `session_handoff` `extensions/pi-agent-handoff.ts:168`（name:169） | `/handoff-new` :221 | `agent_settled` :396 · `before_agent_start` :405 · `session_shutdown` :412 · `session_start` :417 | **注册** `globalThis[Symbol.for("pi.handoff.provider")]` → `registerHandoffProvider(provider)` `:166`；实现 `src/provider.ts:374`（键 `:31`） |
| pi-hub-status | 无 | `/hub` `extensions/pi-hub-status.ts:46` | 无 | 无 |
| pi-session-integrity | 无 | 5 组命令 × 2 名（`session-integrity{,‑check,‑fork,‑conflicts,‑legacy}` + `session-guard*` 别名，`src/commands.mjs:119,124,157,164,187`）+ `/session-audit`：注册循环 `src/commands.mjs:33` → `:214`，audit 单独 `:238` | `session_start` `src/guard.mjs:338` · `agent_start` :369 · `agent_settled` :379 · `session_compact` :389 · `session_before_switch` :396 · `session_shutdown` :427 | 无（owner 协议走文件 `owner.mjs`/`claim.mjs`）[I] |
| pi-reload-queue | `reload_runtime` `extensions/pi-reload-queue.ts:122`（name:123） | `/reload-later` :104 · `/rl` :108 | `agent_settled` :160 · `session_start` :208 · `session_shutdown` :209 | 无 |
| pi-file-write-guard | 无 | 无 | `session_start` `extensions/write-guard.ts:195` · `session_tree` :196 · `session_compact` :197 · `tool_call` :199 · `tool_result` :312 | 无 |
| context-meter | `context_usage` `extensions/pi-context-readout.ts:149`（name:150） | `/context` :171 | `agent_end` :181 · `session_start` :185 | 无 |
| pi-undo | 无 | `/undo` `extensions/undo.ts:127` | `before_agent_start` :151 · `session_start` :155 · `session_shutdown` :165 | 无 |
| web-search | `web_search` `index.ts:73`（name:74）· `web_fetch` :96（name:97）· `web_providers` :113（name:114） | `/websearch` :130 | `session_start` :223 | 无（另有 MCP 面 `mcp-server.mjs`） |
| pi-wechat-gateway / mcp-stdio-server / pi-plugin-kit | 无 | 无 | 无 | 无（非 pi 扩展包） |

**注册面汇总（机检基数，逐包相加）** [D]

| 面 | pi-auto | mailbox | handoff | hub-status | session-int. | reload-q | write-guard | ctx-meter | undo | web-search | 合计 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| tool | 3 | 0 | 1 | 0 | 0 | 1 | 0 | 1 | 0 | 3 | **9** |
| command（名字数，含别名） | 2 | 1 | 1 | 1 | 11 | 2 | 0 | 1 | 1 | 1 | **21** |
| `pi.on` 订阅 | 7 | 3 | 4 | 0 | 6 | 3 | 5 | 2 | 3 | 1 | **34** |
| provider / globalThis | 0（只消费） | 0 | 1（`pi.handoff.provider`） | 0 | 0 | 0 | 0 | 0 | 0 | 0 | **1** |

> 说明：本表合计是我逐行相加的结果，`pi-session-integrity` 的命令数是**注册名**（5 组 × 2 别名 + `/session-audit`），
> 不是「组」数——`extensions/session-guard.ts:19` 的注释写的是「6 条命令」，与代码实测 11 个名字不一致（**先记矛盾，不擅改注释**）。
> 汇总数只作起步基数：正式基数由 §4 脚本生成，文档不再手写合计（手工合计已在本轮出现过一次自相矛盾）。

**更正（L4 加法第二批实测，`scripts/check-registration-matrix.mjs --write` 生成基数）**：
`pi-session-integrity` 的命令名是 **12** 个不是 11 —— `/session-integrity-audit` 自身也有别名 `/session-guard-audit`
（`src/commands.mjs:237-238`），所以 command 总数是 **22** 不是 21。其余逐包数字与上表一致：
tool 9 / event 34 / provider 1 / skill 3 / cli 5 / none 2（`pi-plugin-kit`、`mcp-stdio-server` 零注册面）= 台账 76 行 / 13 包。
注：`extensions/session-guard.ts:19` 的「6 条命令」注释仍是旧口径（§5.5 已记），以代码为准、留待下轮修。
行号也随本轮代码变动：上表 `file:line` 已被 `registration.tsv` 取代为真源（表内数字不再维护）。

---

## 2 语义重叠（a–e 共 21 项）

### a) 「叫醒 / 投递」——3 项

**a1. 三个「让某个会话动起来」的出口共存。** [D]
- `pi-auto/src/kit/wake.ts`（进程内 `pi.sendUserMessage`，50ms 合并窗；头注释明确「跨进程投递仍是 pi-mailbox 的职责」）
- `pi-mailbox/src/delivery.ts:620-656`（磁盘 `inbox/<pid>/*.json` → `sendUserMessage`，4s 轮询 `index.ts:79 POLL_MS=4000`）
- `pi-agent-handoff/src/hub-provider.ts`（`POST /v1/handoff`，由 hub 侧建新会话 + 投 kickoff；`kickoff:"posted"` 见 `:16-20` 契约注释）
- 判定：**边界靠注释与契约文档，不靠机检**。现有门只有 C7（`pi-auto 不再是信箱写方`）+ C24（mergeBatch 单点）。
- 置信：高（代码/注释一致）。
- 建议 owner：pi-auto=进程内叫醒；pi-mailbox=跨进程投递；pi-agent-handoff=交接（含 rpc 侧 kickoff）。三者都**不该**再长出第四种。

**a2. `deliverAs` 口径两份兜底。** [D]
- `pi-auto/src/kit/wake.ts:47-58`（`mergeWakes`：缺省 `"steer"`）
- `pi-mailbox/src/delivery.ts:82-87`（`resolveDeliverAs`：消息字段 > `PI_MAILBOX_DELIVER` > `"steer"`）
- 同一语义（steer vs followUp），两个默认来源、两个 env 覆盖点。合并规则本身已单点（C24），**时机解析未单点**。
- 置信：高。

**a3. 合并窗/节流两份策略。** [I]
- pi-auto：`PI_AUTO_WAKE_MS` 默认 50ms（`wake.ts:45-52`）；pi-mailbox：固定 4s 轮询 + 15s heartbeat（`index.ts:79`）。
- 不是重复实现（一个是窗口、一个是轮询），但「多久算同一批」有两个答案，跨通道同时投递时会出现
  「进程内已合并、信箱侧又合并一次」的二次包装风险（`tagMessage` 幂等、`mergeBatch` 抬头相同 ⇒ 用户可能看到两层
  `【pi:batch】`，因为 `tagMessage` 只防标签套娃，不防抬头套娃）[N，未实测]。

### b) 「交接」——3 项

**b1. 「到线了没」与「能不能交」分居两包（边界基本干净，但有一处重叠）。** [D]
- 何时：`pi-auto/src/policy/handoff-policy.ts:9`（`HANDOFF_DEFAULT_AT=35`）· `:19-22`（`PI_AUTO_HANDOFF_AT`）·
  `:22-25`（`PI_AUTO_HANDOFF` mode）· `:33`（冷却 10min）· `:47-52`（stage 1/2）
- 能不能：`pi-agent-handoff/src/provider.ts:141`（`createHandoffProvider`）→ `handoff-api.ts` 的 `capability/submit`
- 重叠点：**「有没有人在看」判了两次** —— `pi-auto/src/policy/handoff-policy.ts` 用 `PI_AUTO_HANDOFF=auto` 推「无人值守」，
  `pi-agent-handoff/src/config.ts:81-107` 又用 `PI_AUTO_HANDOFF=auto` + boot 名单独立判 `unattended()`。
- 置信：高（两处都读同一个 env，各写一份判据，注释 `config.ts:82` 自称 "mirrors pi-auto's handoffMode()"）。

**b2. 「换手成功／还是同一个会话」判据两份。** [D]
- pi-agent-handoff：`src/last-handoff.ts:124-140`（`sameSessionAt` / `consume`，按 `fromSessionId` 比）+ `src/confirm.ts:17-33`
- pi-mailbox：`index.ts:216-218`（`SESSION_REPLACEMENT_REASONS` → `state.replacedAt`）+ `src/gc.ts:dropStaleHandoffs`
  （按 `session_start` 的 `reason` 词表扣下「上一会话残留的交接件」）
- 两套「换会话」定义：一套按 id，一套按事件 reason 词表。当前无判据要求两者同口径。
- 置信：高（源码直接可读）；后果 [N]：`/resume` 在 mailbox 里不算换会话、在 handoff 里 sessionId 会变 ⇒
  「交接件该不该投」与「交棒成功没」可能给出相反结论。

**b3. provider 接口两个实现，契约字段不一致。** [D]
- TUI 实现 `src/provider.ts:141-372`；hub 实现 `src/hub-provider.ts:139-211`（`hubCapability` / `hubSubmit`），
  由 `provider.ts:141+` 内部分派（`hubManaged` / `resolveHubEndpoint`）。
- 字段不一致：`HubCapability`（`:41-48`）**没有 `reason`**；`HubSubmitResult`（`:64-66`）**没有 `briefFile` / `queued`**；
  而 `pi-auto/src/units/session/handoff-bridge.ts:40-41` 的 duck 类型假设它们存在。
- 这是**有意**的策略模式（同一包内），但跨包消费方只能靠结构化鸭子类型（`handoff-bridge.ts:26-56` 自写了一份 30 行接口），
  → 契约字段缺失，见 §3。

### c) 「会话身份」（pid / sessionId / cwd 取法与落盘命名）——4 项

**c1. `getSessionId()` 4 处取用、3 种空值兜底。** [D]
- `pi-mailbox/index.ts:133`（原值直写名册）
- `pi-agent-handoff/extensions/pi-agent-handoff.ts:420`（`?? ""`）
- `pi-undo/extensions/undo.ts:38-40`（`?? "__global__"`）
- `pi-agent-handoff/src/provider.ts:103-108`（`sessionManager?.getSessionId?.()`，可选链）
- 置信：高。风险：`__global__` 这类兜底只在本包成立，跨包比较（例如 handoff 的 `fromSessionId` vs mailbox 的 presence.sessionId）没有统一规范化。

**c2. `cwd` 两套取法。** [D]
- `pi-mailbox/index.ts:135`：`ctx.sessionManager.getCwd() || ctx.cwd`
- 其它：`ctx.cwd`（handoff `:420`）/ `process.cwd()`（session-integrity `src/guard.mjs:147`）
- [N] 会话内 `cd` 之后，presence 里的 cwd 与 handoff/last-handoff 的 cwd 可能是不同目录，于是 `sameSessionAt(cwd, sid)` 与
  `dropStaleHandoffs` 的 cwd 口径不一致（未实测到具体事故）。

**c3. 落盘命名 5 套，无单一 owner。** [D]
- `mailbox/presence/<pid>.json`（`index.ts:218`）· `mailbox/inbox/<pid>/`（`:219`）
- `state/auto/session-<pid>.json`（`pi-auto/src/kit/paths.ts:51`）· `state/auto/next/<cwdTag8>.json`（`:69`，sha256 前 8）
- `state/agent-handoff/last-handoff.json`（`pi-agent-handoff/extensions/pi-agent-handoff.ts:76`；主键是 `fromPid`+`fromSessionId`+cwd，不是 pid 文件名）
- `session-integrity/`（`src/core-loader.mjs:25-28`）+ `src/paths.mjs:93`（claim 目录按 pid）
- 共用只有「原子写」这一层（kit `writeJsonAtomic`），**路径与命名规则没有共享叶子**。

**c4. 环境读在 import 时固化。** [D]
- `pi-agent-handoff/extensions/pi-agent-handoff.ts:72-76`：`const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || agentDirFromEnv()`（模块级 const）
- 对照 kit 的 `agentDir(env)` 是纯函数（每次现取），pi-mailbox `src/paths.mjs:29-36` 也明确「调用点现取 env」。
- 后果 [I]：同进程内改 `PI_CODING_AGENT_DIR`（测试/多 agent 目录切换）对 handoff 不生效——这就是 c2d42f4 类「测试假红/假绿」的温床。

### d) 共享叶子是否真只在 pi-plugin-kit —— 6 处仍手抄

| # | 手抄点 | 行数 | kit 是否有 | 分歧 |
|---|---|---|---|---|
| d1 | `pi-mailbox/src/presence.mjs:36-50` `pidAlive` | 15 | ✅ `pidAlive(pid,start)` | **语义退化**：只 `kill(pid,0)`+EPERM，无 starttime、无 `/proc` 缺失回退 ⇒ 判不出 pid 复用 [D] |
| d2 | `pi-mailbox/src/log.mjs:18,37-56,63-82`（`ROTATED_KEEP_MS`+`rotateLog`+`pruneRotated`） | ~41 | ✅ `rotateLog(file,max)` | **能力不足**：kit 只做单代 `.1`；mailbox 需要 `<file>.<pid>` 多代 + 7 天保留 [D] |
| d3 | `pi-session-integrity/src/paths.mjs:125-131` `readJson` | 7 | ✅ `readJson` | 返回值 `null` vs `undefined` [D] |
| d4 | `pi-agent-handoff/src/hub-provider.ts:69-75` `readJsonFile` | 7 | ✅ `readJson` | 无 |
| d5 | `web-search/config.ts:285-293` `readJsonFile` | 9 | ✅ `readJson`（`JSON.parse("")` 同样抛 ⇒ 行为等价） | 多一个 `existsSync` 前置 [D] |
| d6 | `pi-session-integrity/src/core-loader.mjs:25-28` 内联 `agentDir`；`pi-agent-handoff/extensions/pi-subagents-support.ts:57-61` `agentDirFromEnv` | 4 + 5 | ✅ `agentDir` | core-loader 版**无 trim、无 HOME 回退**；subagents 版**多处理 `"~"`** ⇒ kit 需补 `~` 才能删 [D] |
| d7（补） | `inChildProcess` 逐字两份：`pi-auto/src/kit/paths.ts:92-102` vs `pi-agent-handoff/src/config.ts:69-81` | 11 + 13 | ❌ **kit 里没有** | [D] 两份当前逐条一致（6 个 env，逐条比对）；`config.ts:64` 注释称「`gate.sh` 做两处 env 名单的文本对拍」，实测：`scripts/gate.sh` **不存在**（`git log --diff-filter=D` 无记录），`scripts/`+`tools/` 里也没有任何 `PI_SUBAGENT_CHILD` 类文本对拍 ⇒ **声称的机检是空的** |
| d8（补） | boot/无人值守名单：`pi-agent-handoff/src/config.ts:93-107`（5 名 + `PI_HUB_BOOT` 开关位）、`pi-mailbox/index.ts:138-147`（4 名 + 固定名 `hub-boot`）、`pi-auto/src/units/boot/index.ts:77-81`（只看 `PI_HUB_BOOT`） | 15 + 10 + 5 | ❌ | **三份**「被自动化拉起」判据 [D] |

> 说明：`pi-auto/src/kit/paths.ts:35-42` 的 `readJson`（转 `null`）/`writeJsonAtomic` 是**两行薄包装**（`:37`/`:41`），
> 属可接受的适配层，不计入手抄；但它是 `pi-auto/src/contract.ts:10` 的导出面，删改要走契约。

### e) 环境变量命名空间跨包误读 —— 5 项

**e1. 任务前提需更正：不存在 `PI_HANDOFF_*` 命名空间。** [D]
真实命名是 `PI_AGENT_HANDOFF_{CONFIG,WAIT_MS,PENDING_MS,SAME_SESSION_MS}`（`pi-agent-handoff/src/provider.ts:117-167`、
`last-handoff.ts`、`wait.ts`、`extensions/pi-agent-handoff.ts:75`），全部只在本包读/写 ⇒ 该命名空间**干净**。

**e2. `PI_HUB_*` 由 hub 生产、被 4 个包读，没有任何一处声明 owner。** [D]
- `pi-auto/src/units/boot/index.ts:79-80`（`PI_HUB_BOOT`，并读 `PI_HUB` 记审计）
- `pi-mailbox/index.ts:143-147`（`PI_HUB_BOOT`）、`src/attachments.ts:51`（`PI_HUB_UPLOAD_DIR`）
- `pi-agent-handoff/src/config.ts:93`（`PI_HUB_BOOT`）、`src/hub-provider.ts:69-78,118-133`（`PI_HUB_CONFIG_DIR`/`PI_HUB_URL`/`PI_HUB_TOKEN`/`PI_HUB`）
- `pi-hub-status/src/status.ts:60-61`（`PI_HUB_HOST`/`PI_HUB_PORT`）、`extensions/pi-hub-status.ts:20`（`PI_HUB_CONFIG_DIR`）
- c2d42f4 修的就是「宿主 hub 会话里跑测试，`PI_HUB_*` 泄漏进 handoff/hub-status 用例 ⇒ 假红」。当前靠各包 test harness
  自己清 env（`pi-agent-handoff/test/harness.mjs:253`、`pi-mailbox/test/handoff-seam.test.mjs:43`），**没有生产侧机检**。
- 置信：高。

**e3. `PI_AUTO_HANDOFF` 跨包双读（同一语义两份判据）。** [D]
- 客户端：`pi-auto/src/policy/handoff-policy.ts:22-25`（mode：off/remind/manual/auto）
- 服务端：`pi-agent-handoff/src/config.ts:82-85`（只判 `=== "auto"`）
- 两侧都从 env 重建「谁在盯着」，无对拍。

**e4. 旧名跨包仍被读（且各自维护一份名单）。** [D]
- `PI_AUTO_MAILBOX_DIR`：`pi-mailbox/src/paths.mjs:39` 与 `pi-wechat-gateway/src/config.ts:56-57` 各读一次（后者还读 `PI_WECHAT_MAILBOX`）
- `PI_AUTO_SESSION_ID` / `PI_BOOT_SESSION_ID` / `PI_RUN_DIR` / `PI_GUARD_DIR`：`pi-agent-handoff/src/config.ts:93` 与
  `pi-mailbox/index.ts:143-146` 各自维护名单。生产者：仓内**零**（`pi-auto/CHANGELOG.md:311`「自 1.0 起没有设置者」；
  仅测试在设）。⇒ 两处读侧白名单在等一个不存在的写侧。

**e5. 包内命名空间分裂（需白名单，不是跨包误读）。** [D]
- `pi-session-integrity`：`PI_SESSION_GUARD_*`（`PI_SESSION_GUARD_BEAT_MS/FRESH_MS`）与 `PI_SESSION_INTEGRITY_*` 并存
- `pi-auto`：`PI_AUTO_STATE_DIR` / `PI_AUTO_DAEMON_STATE` / `PI_AUTO_PLUGIN` / `PI_AUTO_SKIP_DAEMON_CHECK` 等 legacy 仍在读
- ⇒ 命名空间「owner = 包」这条规则成立，但机检必须允许**包内别名**，否则第一版就红一片。

---

## 3 单一 owner 表 + 需新增的 kit 叶子/契约字段 + 应删重复

### 3.1 推荐单一 owner（只列，不实现）

| 语义 | 唯一 owner | 其它包的角色（允许的行为） | 现有判据 |
|---|---|---|---|
| 进程内叫醒（合并/去重/时机） | `pi-auto/src/kit/wake.ts` | mailbox 只能投磁盘件，不得直调 `sendUserMessage` 做叫醒 | C7 + C24 |
| 跨进程投递（信箱→注入） | `pi-mailbox/src/delivery.ts` | pi-auto 不得写信箱 | C7 |
| 交接能力/提交/pending/换手确认 | `pi-agent-handoff/src/provider.ts`（+`hub-provider.ts` 为 rpc 策略） | pi-auto 只经 `handoff-bridge` 问 provider | 无（新增） |
| 何时交棒（阈值/冷却/升级） | `pi-auto/src/policy/handoff-policy.ts` | handoff 不得再判上下文百分比 | 无（新增） |
| 「有没有人在看」（unattended/boot） | **新增 kit 叶子** `bootMarker()`，`pi-agent-handoff` 与 `pi-mailbox` 都只调它 | — | 无（新增） |
| 会话身份取法（pid/sessionId/cwd/`procStart`） | **新增 kit 叶子** `sessionIdentity(ctx)` | 各包落盘规则各自不同（允许），但**取法**统一 | 无（新增） |
| 名册（presence）落盘 | `pi-mailbox/src/presence.mjs` | session-integrity 的 owner/claim 是另一件事（会话锁），不合并 | C20 |
| 来源标签 | `pi-plugin-kit` `notifyTag/parseNotifyTag/tagMessage` | 所有注入方必须用 | 无（新增） |
| 批合并/同 key 去重 | `pi-plugin-kit` `mergeBatch` | pi-auto、mailbox 各调一次 | **C24** |
| 子进程判定 | **新增 kit 叶子** `inChildProcess(env)` | handoff/pi-auto 都只调它 | 无（新增，替代失效的 gate.sh 注释） |
| 日志轮转 | `pi-plugin-kit` `rotateLogUnique()`（新增）+ 保留 `rotateLog()` | mailbox/pi-auto 都只调 kit | 无（新增） |

### 3.2 需要新增的 kit 叶子 / 契约字段（只列清单）

kit 新增（`pi-plugin-kit/index.mjs`，零宿主 import、纯函数、失败不抛的既有纪律）：
1. `inChildProcess(env)` —— 6 个 marker（替代 d7 两份）
2. `bootMarker(env) → { boot: boolean, bootSession: string|null }` —— 5 名白名单 + `PI_HUB_BOOT==="1"` 开关位（替代 d8 三份）
3. `rotateLogUnique(file, { maxBytes, keepMs, now })` —— `<file>.<pid>` 多代 + 保留期（mailbox 现状口径）
4. `deliverAsOf(message, env)` —— steer/followUp 单一解析（替代 a2）
5. `sessionIdentity(ctx) → { pid, sessionId, sessionFile, cwd, boot, bootSession }` —— 取法统一（替代 c1/c2）
6. `agentDir(env)` **补 `"~"` 展开**（不改签名；补齐后 d6 的 subagents 副本才能删）

契约字段：
7. presence 记录新增 `procStart`（配合 kit `pidAlive(pid,start)` 判 pid 复用）⇒ `contractVersion` 必须升版，
   C2（contract.md↔读方版本）+ C20（presence 必填集 doc⊇code）会红一轮，属预期代价。
8. `pi-agent-handoff` 增加 `exports["./provider-types"]`，把 `HandoffCapability`/`HandoffSubmitResult` 导出；
   `pi-auto/src/units/session/handoff-bridge.ts:26-56` 的 duck 类型改成 import/`satisfies`（删 ~30 行）。
9. `HubCapability` 补 `reason`、`HubSubmitResult` 补 `briefFile`/`queued`（否则 b3 的鸭子类型永远对不齐）。
10. 职责矩阵不进 `registry.tsv`：`build.py:53` 只读前 9 列、`scripts/check-release-face.sh:52,84,106,129` 用 `NF>=c`，
    加第 10 列**技术上安全**，但会让 registry 变成两个 SSOT ⇒ 建议独立文件 `.pi/responsibility/registration.tsv`
    （`.pi/` 已在 `UNREGISTERED_WHITELIST`，`build.py:40-44`）。

### 3.3 应删的重复实现（含行数，按收益排序）

| # | 删除对象 | 行数 | 前置条件 |
|---|---|---|---|
| 1 | `pi-mailbox/src/log.mjs:18,37-56,63-82`（`ROTATED_KEEP_MS`+`rotateLog`+`pruneRotated`） | **~41** | 先加 kit `rotateLogUnique` |
| 2 | `pi-agent-handoff/src/config.ts:64-107`（`inChildProcess` + `BOOT_ENV`/`isBootMarker`，保留 `unattended()` 一行委托） | **~44** | 先加 kit `inChildProcess` + `bootMarker` |
| 3 | ~~`pi-mailbox/src/presence.mjs:36-50`（`pidAlive`）~~ | ~~15~~ | **2026-12-11 裁定不迁**：presence 在 contract 模块图内（`contract.mjs` → 本文件 → `bin/mailbox-send`，外部仓还直接 import `pi-mailbox/contract`），禁止引入 kit 运行时依赖；判据改动同步改 kit 那份 |
| 4 | `pi-session-integrity/src/paths.mjs:125-131`（`readJson`，改 `(readJsonLeaf(file) ?? null)` 两行） | 7 | 无 |
| 5 | `pi-agent-handoff/src/hub-provider.ts:69-75` + `web-search/config.ts:285-293`（`readJsonFile`） | 16 | 无 |
| 6 | `pi-session-integrity/src/core-loader.mjs:25-28` + `pi-agent-handoff/extensions/pi-subagents-support.ts:57-61`（agentDir 变体） | 9 | 先给 kit `agentDir` 补 `~` |
| 7 | `pi-auto/src/units/session/handoff-bridge.ts:26-56`（自写 duck 类型） | ~30 | 先加 `./provider-types` 导出 |
| 8 | `pi-mailbox/index.ts:138-147`（boot 判据内联） | 10 | 同 #2 |

合计 **约 172 行**（不含 #1 之外顺带删的注释；按「净删除」而非「净重写」计）。

---

## 4 机检判据草案（三态退出）

### 4.1 入口

```
node tools/registration-face.mjs            # 人类可读：PASS|FAIL <id> <证据>，末行 SUMMARY pass=N fail=N
node tools/registration-face.mjs --json     # lane 报告用
node tools/registration-face.mjs --update-snapshot   # 唯一允许写仓内文件的显式路径（只写 .pi/responsibility/*）
```

- 由 `tools/verify.sh` 作为**第四条腿**接入（现有 3 腿 + `--tests`；`tools/verify.sh:60-68` 的 `run()` 已实现 0/77/其它 三态收口）。
- 复用 `pi-mailbox/bin/contract-check.mjs` 的纪律（`:1-14`）：只读源码、临时目录 `mkdtemp`+finally、不联网、
  拿不到前提一律 FAIL（唯一 SKIP 是「不在 monorepo 检出里」）、`--update-snapshot` 是唯一写入口。

### 4.2 真源与发现算法

- 真源：`.pi/responsibility/registration.tsv`
  列：`package · kind(tool|command|event|provider|global|skills|settings|mcp|cli) · name · file · semantic_owner · dup_of · notes`
  （表头行 + 注释行以 `#` 开头，与 `registry.tsv` 同风格）
- 发现：对每个 workspace 包
  1. 从 `package.json` 的 `pi.extensions` / `pi.skills` / `exports` 入口出发，按相对 import 走 **1 层**（扩展入口的
     `src/*` 装配层），排除 `test/`、`node_modules/`
  2. 正则抓：`registerTool({ name: "X"` / `registerCommand("x"` / `pi.on("ev"` / `registerProvider(` /
     `globalThis[Symbol.for("pi.X")]` / `case "cmd"` 形式的命令循环（`commands.mjs:214` 这种）
  3. 另抓外部注册面：`settings.packages`（`~/.pi/agent/settings.json`）、`mcp.json`（wechat）、systemd unit
- 四类漂移：
  - `missing`：真源有、代码里抓不到 ⇒ FAIL（登记了但没实现）
  - `extra`：代码里有、真源没有 ⇒ FAIL（偷偷长出新注册面 / 未知注册）
  - `unknown-kind`：抓到 `registerTool` 之外的新 API（例如将来出现 `registerProvider`）而真源模型没有该 kind ⇒ FAIL
  - `location-drift`：`package+kind+name` 对得上但 `file` 变了 ⇒ **WARN**（不红；行号只做提示，不作为判据，否则每次重构都红）

### 4.3 重复实现白名单化（第二条）

```
DUP_OWNER = {
  pidAlive: "pi-plugin-kit", procStart: "pi-plugin-kit", writeJsonAtomic: "pi-plugin-kit",
  rotateLog: "pi-plugin-kit", agentDir: "pi-plugin-kit", readJson: "pi-plugin-kit",
  mergeBatch: "pi-plugin-kit", notifyTag: "pi-plugin-kit", tagMessage: "pi-plugin-kit",
  inChildProcess: "pi-plugin-kit", bootMarker: "pi-plugin-kit",
}
DUP_ALLOW = [ { pkg: "pi-session-integrity", symbol: "readJson", reason: "null 契约", expires: "r13" }, … ]
```
- 判据：源码里出现 `function <symbol>(` / `const <symbol> =` 的定义，且所在包 ≠ `DUP_OWNER[symbol]`，且不在
  `DUP_ALLOW` ⇒ FAIL（带 `file:line` 与首次出现行）。
- `DUP_ALLOW` 必须带 `expires`（轮次号），过期即 FAIL —— 防止白名单变成永久豁免（对齐仓里
  `scripts/private-patterns.local.mjs` 的 local 覆盖思路）。
- 阴性控制：脚本自带 `--self-test`，故意喂一条伪定义必须红（`tools/verify.sh` 已有「阴性控制读数」惯例，见 commit 477fba7）。

### 4.4 环境变量命名空间（第三条）

```
NS_OWNER = { PI_AUTO_: "pi-auto", PI_MAILBOX_: "pi-mailbox", PI_SESSION_: "pi-session-integrity",
             PI_AGENT_HANDOFF_: "pi-agent-handoff", PI_HUB_: "<external:pi-hub>" }
ENV_ALLOW = [ {pkg:"pi-agent-handoff", ns:"PI_HUB_", reason:"hub 客户端要 URL/TOKEN/CONFIG_DIR", expires:"—"},
              {pkg:"pi-auto", ns:"PI_HUB_", reason:"boot 标记只读", expires:"—"}, … ]
```
- 判据：包内出现的 `PI_*_` token；前缀属他人命名空间且不在 `ENV_ALLOW` ⇒ FAIL。
- 包内别名（`PI_SESSION_GUARD_*` vs `PI_SESSION_INTEGRITY_*`、`PI_AUTO_STATE_DIR` 等 legacy）按「owner=本包」放行，
  但要进 `ENV_ALLOW` 的 `legacy: true` 段，供后续轮次清理。

### 4.5 三态退出（与 `scripts/gate-lib.sh`/`tools/verify.sh` 同口径）

| 退出码 | 含义 | 触发 |
|---|---|---|
| `0` | 全过 | 注册面无 missing/extra/unknown；无未白名单重复；无跨命名空间误读（location-drift 只 WARN） |
| `1` | 有 FAIL | 上述任一 FAIL |
| `77` | 诚实 SKIP | 前置不成立：不是 monorepo 检出（无 `registry.tsv` + `workspaces` 不含 `pi-agent-handoff`）／`~/.pi/agent/settings.json` 不可读／某 workspace 包目录缺失 ⇒ **不假绿也不假红**，与 C25 的公开快照仓 SKIP 同例 |
| `2` | 用法错误 | 未知参数（与 `tools/verify.sh:29` 一致） |

红线：`77` 只在「没有可比对象」时出现；文件存在但解析不出注册面 ⇒ `1`（对齐 contract-check 的「拿不到前提一律 FAIL」）。

---

## 5 矛盾 / 缺失证据

1. **[矛盾]** `pi-agent-handoff/src/config.ts:64` 声称「`gate.sh` 做两处 env 名单的文本对拍」，但 `scripts/gate.sh` 不存在
   （`git log --diff-filter=D -- scripts/gate.sh` 无记录），`scripts/` 与 `tools/` 也无任何同类检查 ⇒ 同步机制是**注释**，不是判据。
2. **[矛盾]** 任务前提 `PI_HANDOFF_*` 不存在；真实为 `PI_AGENT_HANDOFF_*`（且该空间是本仓最干净的一个）。
3. **[缺失]** 注册面没有任何机检：`contract-check.mjs` 的 C1–C26（`:1062-1090` 的 checks 列表）里没有一条覆盖
   「哪个包注册了哪些 tool/command/event」；C14 只对拍了 `/handoff-new` 一个名字。
4. **[缺失]** `settings.packages` 是仓外文件（`~/.pi/agent/settings.json`），任何机检读它都必须能 SKIP；
   且 4 个包（pi-hub-status / pi-wechat-gateway / mcp-stdio-server / pi-plugin-kit）**本机不登记**，不算漂移。
5. **[矛盾]** `pi-session-integrity/extensions/session-guard.ts:19` 注释写「6 条命令」，代码实测注册 **11 个命令名**
   （5 组 × 2 别名 + `/session-audit`，`src/commands.mjs:119,124,157,164,187,238`）。以代码为准，注释待下轮修。
6. **[未核实]** hub 服务端（`~/pi-hub-suite`，`pi-hub/src/handoff.mjs`）的 kickoff 投递是否与 wake/delivery 存在第三份
   重复实现——不在本仓，未读。
7. **[未核实]** a3 的「`【pi:batch】` 抬头二次包装」只是读代码的推断，未写用例实测。
8. **[范围限制]** 全部行号为 commit `c2d42f4` 工作树状态；`git status` 未检查是否有未提交改动影响行号（只读调查，未动仓）。

---

## 6 本轮未做（明确边界）

- 未改任何代码、未运行 `npm test` / `tools/verify.sh`（只读调查，避免副作用与长耗时）。
- 未写脚本原型（§4 只是判据草案，按任务要求「只列，不实现」）。
- 未评价各包 README/CHANGELOG 与实现的偏差（属另一条 lane）。
