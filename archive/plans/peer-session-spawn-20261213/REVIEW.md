# lane E 独立复核 — pi-session-spawn / mailbox spawn-on-miss / handoff-watch

复核对象：本轮新增/改动（`pi-session-spawn/**`、`pi-mailbox/bin/mailbox-send --spawn-if-missing` +
其 test/README/contract、仓外 `~/.pi/agent/bin/handoff-watch`、登记面 registry/registration/ownership/
boundary-gates/ci.yml/README）。
规格真源：`.pi/plans/peer-session-spawn-20261213/PLAN.md`（以「代码 ↔ §4/§8 定稿口径」对拍，§12 记偏差）。
方式：全部读数由本 reviewer 本人跑出，未引用任何 worker 自报数字；未改任何仓库文件（只写本文件）；
未跑真 spawn；对真 hub 只做 `GET /v1/handoff`（`--capability`）与只读 `--dry/--list`。

## Verdict

PASS-WITH-FINDINGS

P0 = 0，P1 = 2，P2 = 5。判定链、传输面、fail-closed 语义、三份文档口径与 §4/§8 对拍**一致**，
所有 gate 本地复跑全绿；两条 P1 都不是「假绿」性质的错（不误报会话成功），但一条让落账失败变静默、
一条是登记面文档声明了不存在的 env，都应在发布前修掉。

## 读数

全部为本机实跑尾行（2026-12-13，仓 `/home/xuqianhui/pi-plugins`）：

| # | 命令 | 真实尾行 |
|---|---|---|
| 1 | `npm test -w pi-session-spawn` | `ℹ tests 42` / `ℹ pass 42` / `ℹ fail 0` / `ℹ skipped 0` / `ℹ duration_ms 991.83` |
| 2 | `npm test -w pi-mailbox` | `ℹ tests 132` / `ℹ pass 132` / `ℹ fail 0` / `ℹ skipped 0` / `ℹ duration_ms 841.43` |
| 3 | `node pi-mailbox/bin/contract-check.mjs` | `PASS C28 …` / `SUMMARY pass=30 fail=0` |
| 4 | `npm run typecheck` | `> tsc --noEmit -p tsconfig.json` 之后**无输出**（0 error，rc=0） |
| 5 | `bash tools/verify.sh --tests` | `SUMMARY pass=11 skip=0 fail=0 mode=full`（单腿：G2 `roots=6 violations=0`、contract `pass=30`、release-face `pass=18`、prepublish-scan `block=0 advisory=118`、registration-matrix `rows=83 packages=14`、release-face --tests `pass=14`、G3 `checked=14 declared=8 violations=0`） |
| 6 | `~/.pi/agent/bin/handoff-watch --selftest` | `selftest: 30/30 PASS` |
| 7 | `npm pack --dry-run`（pi-session-spawn） | `npm notice total files: 12`、`package size: 32.7 kB`（未落 tgz） |

手工阴性控制（本人自造，未复用 worker 测试夹具）：

| # | 场景（真实输出） | 结论 |
|---|---|---|
| a1 | `PI_HUB_URL=http://127.0.0.1:1 … --cwd /tmp --kickoff <50 字符> --json` | `{"ok":false,"reason":"hub_unreachable","message":"TypeError: fetch failed","retryable":true}`，`exit=4` |
| a2 | 同上 + `PI_CODING_AGENT_DIR=<tmp>`（用**代码真正认的**隔离变量复查零写盘） | 同上输出；`find <tmp> -mindepth 1` = **空**（连 `state/` 都不出现）✓ |
| a3 | 同上但只给 `PI_SESSION_SPAWN_STATE=<tmp>` | 该目录**空**；与此同时 `~/.pi/agent/state/session-spawn` **不存在**（真盘也未写）✓ —— 但见 P1-2：这个 env 代码根本不读 |
| b1 | `PI_SPAWN_ALLOW_FILE=<不存在的文件>` + `--source mailbox` | `{"ok":false,"reason":"cwd_not_allowed",…}`，`exit=3` ✓ |
| b2 | `{"version":1,"defaultEnabled":false,"workspaces":[]}` | `cwd_not_allowed`，`exit=3` ✓ |
| b3 | `{"version":1,"defaultEnabled":true,"workspaces":[]}` | 放行 ⇒ 进传输闸 `hub_unreachable`，`exit=4`（fail-closed 对拍成立）✓ |
| b4 | 坏文件（`not json at all {{`） | `cwd_not_allowed`（不 fail-open）✓ |
| b5 | `workspaces:[{"path":"/tmp","enabled":true}]`（realpath 精确匹配） | 放行 ⇒ `hub_unreachable` ✓ |
| b6 | 真 `~/.pi/agent/state/auto/takeover/allow.json` + `--cwd /home/xuqianhui/y700-elden` | `{"ok":false,"reason":"too_many_peer","message":"2 live peer session(s) in this cwd (max 2)"}` —— 真白名单真 presence 都读到了 ✓ |
| b7 | 同上 + `--cwd /tmp`（不在白名单） | `cwd_not_allowed` ✓ |
| c1 | `PI_SPAWN_MAX_DEPTH=0` | **不是** `depth_exceeded`，是 `hub_unreachable`（0 被当非法值回落默认 2）→ 见 P2-3 |
| c2 | `PI_SPAWN_MAX_DEPTH=1` | `hub_unreachable`（depth=1 ≤ 1，正确放行）✓ |
| c3 | `PI_SESSION_SPAWN_DEPTH=2`（默认上限 2） | `{"ok":false,"reason":"depth_exceeded","message":"spawn depth 3 exceeds PI_SPAWN_MAX_DEPTH=2","retryable":false}`，`exit=3` ✓ |
| c4 | 显式 `--depth 2` | 同 c3 ✓ |
| c5 | `--depth abc` | stderr `--depth must be a non-negative integer` + 用法，`exit=2` ✓ |
| c6 | `PI_SPAWN_MAX_DEPTH=abc` + `PI_SESSION_SPAWN_DEPTH=2` | `depth_exceeded`（坏值回落 2，不 fail-open 到无限）✓ |
| d | `grep -Rn "v1/spawn\|/v1/sessions" pi-session-spawn/src pi-session-spawn/bin` | 唯一命中 `src/transports/hub.mjs:4` 的**注释**（「不新开 `/v1/spawn`」）；无旧两条路、无回滚 `DELETE` ✓ |
| e | `grep -Rn "inbox" pi-session-spawn/src` | 唯一命中 `src/state.mjs:213` 的**注释**（解释为什么不自己写 inbox）；投递只经 `mailbox-send` ✓ |

我另外自造的独立正路（我自己的假 hub，回环监听，未碰真 hub 写端点）：

| # | 场景 | 结果 |
|---|---|---|
| p1 | 假 hub 201 ⇒ `--cwd /tmp --kickoff <中文 brief>` | `{"ok":true,"sessionId":"review-sess-…","transport":"hub","reused":false,"dedupe":false,"kickoff":"posted","depth":1}`，`exit=0`；ledger/audit 按 §3-7 字段落盘（`source/cwd/at/goal/depth/parentGoal/parentSession/from/transport/kickoff/reused/dedupe/kickoffBytes/pid/url`）✓ |
| p2 | 假 hub 抓原始请求体 | `{"cwd":"/tmp","brief":"reviewer passthrough brief: 第一行中文 /tmp 路径 / 40+ 字符 1234567890","goal":"g2","kind":"tool","stopOld":false,"from":"parent-abc"}` —— brief **字节原样**、无标签、无工作域、`stopOld:false` ✓ |
| p3 | `--source handoff` | 同 brief，`"kind":"auto"`，且**不带** `from`（未给）✓ 与 §4 kind 映射一致 |
| p4 | 假 hub 401 | `{"ok":false,"reason":"hub_unreachable","message":"bad token","retryable":true}`，`exit=4` ✓ |
| p5 | brief 9 字符 | `{"ok":false,"reason":"invalid_input","message":"brief is shorter than the hub handoff contract minimum (9 < 40 chars)…","retryable":false}`，`exit=2` ✓（不 padding、不截断） |
| p6 | 假 hub 先 404 `from_not_found` 再 201 | `{"ok":true,"sessionId":"review-retry-ok",…}` —— 去掉 `from` 重试一次生效 ✓（§4 口径） |
| p7 | 每次 spawn 的请求序列 | `GET /v1/handoff` 探活 + `POST /v1/handoff` 一次，均带 `Bearer` token；无第二条路、无 DELETE ✓ |
| p8 | ledger 写不进（`state/` chmod 555） | `{"ok":true,…}`、`exit=0`、**stderr 为空**、目录里零文件 → 见 P1-1 |
| p9 | `--dry-run` | `{"ok":true,"dryRun":true,"plan":"spawn","transport":"hub","depth":1}`，隔离目录零写盘 ✓ |
| p10 | `mailbox-send -n -C <空目录> --spawn-if-missing --spawn-goal …` | `[dry-run] 没有匹配的在线会话，会 spawn: pi-session-spawn --cwd <realpath> --source mailbox --kickoff '<正文>' --goal '<g>' --json`，`exit=0`（不调 CLI）✓ |
| p11 | mailbox 用法门（无 `-C` / 与 `--pid` 同给 / `--spawn-goal` 未开 `--spawn-if-missing`） | 三条都 exit 2 且文案点名原因 ✓ |
| p12 | `handoff-watch --dry --json` | 输出 plan（`armed:false`、`allowFile`、逐 marker 的 `skip/reason`），零动作 |

## 发现

### P1-1 落账写失败被静默吞掉，与 PLAN §2.2「写不进 state ⇒ exit 4」不符

`path: pi-session-spawn/src/spawn-api.mjs:340-345`（`recordSpawn(...)` 返回值未用）与 `:361-383`
（`appendAudit(...)` 返回值未用）；`state.mjs:112-121` / `:124-136` 在写失败时 `return false`。

证据（本人自造复现，p8）：把 `PI_CODING_AGENT_DIR` 指到 `<tmp>` 且 `chmod 555 <tmp>/state`，
假 hub 回 201 后：

```
{"ok":true,"sessionId":"review-sess-n5gs3t","transport":"hub","reused":false,"dedupe":false,"kickoff":"posted","depth":1}
exit=0
=== 状态目录内容 ===
  /tmp/rev-ro-45sS/state          # 只有这个，spawns/ 与 audit.log 都不存在；stderr 为空
```

后果不是「误报会话成功」（会话确实起来了），而是**配额记账静默丢失**：§3-5 的小时配额读 ledger
（`state.mjs:97-105`），写不进就永远数不到这次 spawn ⇒ 小时闸 fail-open（可以超出 `PI_SPAWN_MAX_PER_HOUR`），
而调用方拿到的 `ok:true` 里也没有任何「未落账」信号。同时 PLAN §2.2 把「写不进 state」列为 exit 4
的成因，代码里不存在这条路径（README 的退出码行与 bin 的 `HELP` 已悄悄把它删成 `internal`，但 §12 偏差表
没记这条，属于「规格 ↔ 代码 ↔ 文档」三处不一致）。

最小修法（不改判定链、不改成功语义）：`recordSpawn` / `appendAudit` 的返回值为 false 时向 stderr 打一行
（例：`spawn-api: ledger write failed (state root not writable): <path>`），并在结果里加 `accounted:false`；
同时把 PLAN §2.2 那句「写不进 state」改成「落账失败只告警、不改 ok」，并在 §12 记一行。

### P1-2 登记面文档声明了代码里不存在的 `PI_SESSION_SPAWN_STATE`（且该行表格列数错位）

`path: docs/ownership.md:64`

```
| `<agentDir>/state/session-spawn/**`（…） | **pi-session-spawn** | 人（`pi-session-spawn --list`） | `pi-session-spawn/src/state.mjs`（`PI_SESSION_SPAWN_STATE` > `<agentDir>/state/session-spawn`） | 单 owner（…） | `pi-session-integrity/src/claim.mjs` | 单 owner |
```

证据：`grep -rn PI_SESSION_SPAWN_STATE --include=*.mjs --include=*.ts --include=*.md .` 只命中这一行文档，
**零命中代码**；`pi-session-spawn/src/state.mjs:31-33` 的 `stateRoot()` 只有 `path.join(agentDir(env), "state", "session-spawn")`
（`agentDir` 只认 `PI_CODING_AGENT_DIR`，见 `pi-plugin-kit/index.mjs:22-26`）；`pi-session-spawn/README.md:131-146`
的环境变量表里也**没有**这个变量。表里其它行的「解析入口」列都是如实写的（`state/auto` 行写 `PI_AUTO_AGENT_STATE`，
代码里真有），所以这一行是唯一的假声明。

后果：照文档设 `PI_SESSION_SPAWN_STATE` 的运维脚本/隔离测试不会隔离，写入会落到**真** `~/.pi/agent/state/session-spawn`
（本机该目录当前不存在，一旦首次成功 spawn 就会创建）；我第一条阴性控制（a3）用这个变量做的隔离就是无效的，
第二次改用 `PI_CODING_AGENT_DIR`（a2）才真正证明零写盘。

同一行还有列数问题：该表头是 5 列（`docs/ownership.md:56`），第 64 行有 **7** 个单元格（`awk` 计数 pipes=8），
多出来的 `pi-session-integrity/src/claim.mjs | 单 owner` 会溢出/被丢；第 63 行（`session-integrity`）只有 3 个单元格。
最小修法：把第 64 行改成 5 列、删掉 `PI_SESSION_SPAWN_STATE >`（或在 `state.mjs:stateRoot()` 真加上这条覆盖并补一条用例），
顺手把第 63 行补齐。

### P2-1 `pi-mailbox/README.md:185` 重复 `--goal`（typo）

`path: pi-mailbox/README.md:184-185`：`（+ `--goal` / `--goal` / `--allow`，CLI 路径可用 `--spawn-bin` 覆盖…）`。
实际 flag 是 `--spawn-goal` / `--spawn-allow`（`bin/mailbox-send:249-270`，contract.md:354 写对了）。
最小修法：把两个 `--goal`/`--allow` 改成 `--spawn-goal` / `--spawn-allow`。

### P2-2 `capability().live.hubsessions` 在本机恒 0（用 `boot===true` 当「hub 会话」统计）

`path: pi-session-spawn/src/spawn-api.mjs:415`（`presence.filter((entry) => entry.boot === true).length`）。

证据（真机只读读数，我本人跑的 `--capability`）：
`{"available":true,…,"live":{"cwdPeers":1,"hubsessions":0}}`，而 `~/.pi/agent/mailbox/presence` 里
有 10 条 `mode:"rpc"` 的 hub 代管会话、`boot:true` 的**一条也没有**（我另外统计：`entries 10 boot:true 0 modes {rpc:10}`）。
`boot` 的语义是「由 hub boot-sessions 拉起」（pi-mailbox 侧 `boot:true` 才叫自动化托管），拿它当
「hub 上有几个会话」会让读数永远偏小。PLAN §2.1 没冻结这个字段的语义、用例也只断言 `0`（`test/cli.test.mjs:189`），
所以不算违约，但作为给消费方看的能力读数会误导。
最小修法：改名为 `bootSessions`，或改成 `mode === "rpc"` 计数并同步 README:123。

### P2-3 没有「关掉 spawn」的合法阈值：`PI_SPAWN_MAX_DEPTH=0` 回落 2

`path: pi-session-spawn/src/env.mjs:35`（`min` 默认 1）→ `intFromEnv` 把 `0` 当非法值回落 `DEFAULTS.maxDepth=2`。

证据（c1）：`PI_SPAWN_MAX_DEPTH=0` 的结果是 `hub_unreachable`（即 depth=1 被放行），**不是** `depth_exceeded`。
README:60 已声明「非法值回落默认（不会 fail-open 到无限，也不会静默变 0）」，所以这是**有意**的 fail-closed 回落，
但运维想用 `0` 表达「禁止拉起」时会静默获得 depth≤2 的放行。`PI_SPAWN_MAX_PER_HOUR=0` / `PI_SPAWN_MAX_PEERS_PER_CWD=0` 同理。
最小修法：README 显式写「`0` 不是关闭开关，要关请用白名单/`PI_SPAWN_MAX_PER_HOUR` 无法关闭」，
或允许 `min:0` 并让 0 表示「一律拒」。

### P2-4 传输层 fetch 没有超时/AbortSignal；进程内 tool 路径无外层兜底

`path: pi-session-spawn/src/transports/hub.mjs:175`（probe GET）与 `:227`（POST），`grep -n "signal\|AbortSignal\|timeout"` 该文件**零命中**。
CLI 的两个仓内调用方都有外壳超时（`pi-mailbox/bin/mailbox-send:74` 60 s、`handoff-watch:59` 60 s），
但扩展里的 `spawn_peer_session` 工具（`extensions/pi-session-spawn.ts:340` 附近 `await spawnSession(...)`）
是进程内直调，hub 处于「accept 但不回」状态时会挂住整个 agent turn。
最小修法：`fetchImpl(url, {..., signal: AbortSignal.timeout(ms)})`，超时映射成 `hub_unreachable, retryable:true`。

### P2-5 失败 `message` 直接透 JS 异常字符串

`path: pi-session-spawn/src/transports/hub.mjs:177` / `:239`（`message: String(error)`）⇒ 实测
`{"ok":false,"reason":"hub_unreachable","message":"TypeError: fetch failed",…}`。
对机器面无害（调用方只读 `reason`/`retryable`），但给人看时既不稳定也不指出端点。最小修法：包一层
`hub unreachable at ${endpoint.url}: ${error?.cause?.code ?? error}`。

## 未能验证

1. **真机 spawn smoke**（PLAN §7 末尾、§12「未做」）：按约定不消耗额度，未拉起真对等会话，因此以下三点只有
   代码/假 hub 证据，没有真 hub 201 的端到端证据：「hub 是否真的把 brief 作为首条 user message 投出」、
   「`200 dedupe:true` 的真回包形状」、「`429 too_many_live` / `409 session_locked` 在真 hub 上的实际状态码」。
2. **对真 hub 的写端点**（`POST /v1/handoff`、`DELETE`）未触碰；`429/409/400` 的映射只做了代码审读 + 他们的假 hub 用例，
   我没有自造这三类回包（时间/收益考虑），故 §4 错误映射表属「读代码确认，未独立复现」。
3. **`pi -p --no-session` 冒烟 / settings.json 装包后的真实宿主加载**（§12 D 行声称做过）：未复跑，属宿主侧，
   需要真实 prof集；`registration.tsv` 的 `--check` 已由 `verify.sh` 覆盖（pass=1）。
4. **仓外 `handoff-watch` 的真实 interacting**（真 marker → 真 CLI → 真 hub）：只跑了 `--selftest`（30/30）与
   `--dry --json`，真投递路径未跑（会烧额度）；其 `hub_live_owner` 仍读 `/v1/sessions?live=1`（仅 GET，属既有代码）。
5. **并发/竞态**：`reuseLive` 与 presence 计数在「会话正在启动」窗口内的行为未压测（代码上 presence 只在启动后出现，
   属已知窗口，非本轮改动引入）。
6. `docs/ownership.md:63-64` 的表格错位究竟是本 lane 引入还是既有行的时序问题，我未能用 diff 确认
   （本复核按约束未取 git 范围）；结论只基于当前文件内容。

—— E lane reviewer，只读复核，未改仓库任何文件（本文件除外）。

## 处理记录（父会话，2026-12-13，逐条）

| 发现 | 处理 | 证据 |
|---|---|---|
| P1-1 落账失败静默（配额 fail-open） | `spawn()` 现在把 `recordSpawn`/`appendAudit` 的布尔结果并进返回值：成功仍 `ok:true`（会话已建，不能误导重试），但带 `persisted:false` + `warning:"state write failed: …"`；CLI `--json` 原样透出，tool/命令面在摘要里显示。新增 2 条回归用例（写失败 ⇒ persisted:false；正路 persisted:true） | `pi-session-spawn/test/persisted.test.mjs`；`npm test -w pi-session-spawn` → **45 pass / 0 fail** |
| P1-2 ownership 行声明不存在的 env + 表格错位 | 该行改成 5 列，并写明真实口径：`agentDir(PI_CODING_AGENT_DIR)` 拼 `state/session-spawn`，**没有** `PI_SESSION_SPAWN_STATE` | `docs/ownership.md` §2（第 64 行） |
| P2-1 README 重复 `--goal` | 改为 `--spawn-goal` / `--spawn-allow`（并去掉示例里的 `~/pi-plugins` 绝对路径，发布面 block 归零） | `pi-mailbox/README.md:185`；`node scripts/prepublish-scan.mjs` → `block=0` |
| P2-2 `hubsessions` 按 `boot` 计数 | 改成按 presence 的 `mode === "rpc"` 计数（hub 只起 rpc；boot 位只有开机会话才有） | `pi-session-spawn/src/spawn-api.mjs`（capability） |
| P2-3 `PI_SPAWN_MAX_DEPTH=0` 回落默认 | `intFromEnv` 传 `{min:0}`：0 是合法「关掉」取值（任何 spawn 都 `depth_exceeded`），新增用例 | `pi-session-spawn/src/env.mjs`；`test/persisted.test.mjs` 第 3 例 |
| P2-4 fetch 无超时 | `GET/POST /v1/handoff` 都带 `AbortSignal.timeout(60_000)`（tool 路径没有外层 timeout） | `pi-session-spawn/src/transports/hub.mjs:41,178,240` |
| P2-5 失败 message 直透 `TypeError: fetch failed` | 新增 `unreachableMessage()`：输出 `hub unreachable at <url>: <cause code>` / 超时说 `did not answer within 60s` | 同上 `hub.mjs:175` |
| 未能验证 1/2（真 hub 写端点、真机 smoke） | 仍不做（烧额度需人工点头）；`--capability` 对真 hub 已跑通（`available:true, transport:hub, envInjection:false`） | PLAN §12「未做」 |

复核后全量门：`bash tools/verify.sh --tests` → `pass=11 skip=0 fail=0`；`handoff-watch --selftest` 30/30；
`npm test -w pi-mailbox` 132 pass；`contract-check` 30/30。
