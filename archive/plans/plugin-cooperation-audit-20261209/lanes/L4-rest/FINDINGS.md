# L4-rest · 只读取证审计（mailbox / session-integrity / reload-queue / context-meter / undo / write-guard）

- 审计对象：`pi-mailbox` `pi-session-integrity` `pi-reload-queue` `context-meter` `pi-undo` `pi-file-write-guard`
  （`pi-auto` / `pi-agent-handoff` 只作为交互面参照，不在本次逐条范围内）
- 纪律：**未改任何产品代码**、未 git add/commit、未 npm install、未跑根 `npm test`、未触发真正 reload/换会话。
  唯一写入 = 本文件；探针脚本一律落在 `/tmp/l4probe/`。基线：`git status --porcelain` 只有 5 个未跟踪的
  `.pi/plans/*` 目录，产品代码干净。
- 判据命令统一 `timeout -k 60 300`。所有"读数为绿"的包：`npm test -w <pkg>` + `npm run typecheck -w <pkg>`。

## 基线读数

| 门 | 结果 |
|---|---|
| `npm test -w pi-mailbox` | tests 58 · pass 57 · fail 0 · skipped 1 |
| `npm test -w pi-session-integrity` | tests 38 · pass 38 · fail 0 · skipped 0（含真 `pi --mode rpc` e2e，`which pi` = `~/.pi/agent/bin/pi`） |
| `npm test -w pi-reload-queue` | 17 / 17 |
| `npm test -w context-meter` | 13 / 13 |
| `npm test -w pi-undo-stack` | 14 / 14 |
| `npm test -w pi-file-write-guard` | 72 / 72（README 宣称 72，一致） |
| `npm run typecheck -w <6 包>` | 六个全 rc=0（无输出） |

---

# 1) 功能真实性：README 宣称 vs 代码实际

## (a) pi-mailbox：steer / followUp / 过期件 / 4s POLL —— **四条都真实现且可达**

| 宣称 | 代码 | 判据 |
|---|---|---|
| 4s POLL | `index.ts:79` `POLL_MS = 4000`，`:210-217` `setInterval(...writePresence+drain, POLL_MS)` | 读代码 + 测试 `test/presence.test.mjs` 走真事件 |
| steer 默认（下一个窗口） | `src/delivery.ts:71-76` `resolveDeliverAs()` 优先级 = 消息字段 > `PI_MAILBOX_DELIVER` > `"steer"`；`index.ts:165` 透传给 `pi.sendUserMessage(content,{deliverAs})` | 宿主可行性已核：`dist/core/agent-session.js:2051-2074` `sendUserMessage → prompt({streamingBehavior})` → `:1808` `_queuePrompt` 只在**缺** `streamingBehavior` 时抛错，给 `steer` 就走 `agent.steer()`（`:1884-1928`）；`dist/core/extensions/types.d.ts:1320` 的 `deliverAs?: "steer"\|"followUp"` 与实现一致 |
| followUp 等收尾 | 同上，发送方写 `deliverAs:"followUp"` 或 `mailbox-send --follow-up`（`bin/mailbox-send:118`） | 测试「消息自带 deliverAs 优先」 |
| 过期件拦截 | `src/delivery.ts:234-242`：`isExpired()`（`:83-86`，缺字段/解析不出 = 不过期）→ 改名 `.expired` + `logs/expired.log` | 测试「过期件不注入且留痕」；`gc.ts:83-90` 7 天后清证据文件 |
| 同批合并 pi-auto | `src/delivery.ts:95-160` | ⚠ 见 P2-f：**已无写方**（下面 §3） |

补充核实（README 未写但影响判断）：`index.ts:178` 的注册条件 `ctx.hasUI && (mode==="tui"||mode==="rpc")`
与宿主 `ExtensionMode = "tui"|"rpc"|"json"|"print"`（`types.d.ts:237`）完全对齐 —— `-p/json` 不进名册是对的。

## (b) pi-session-integrity：owner 45s 心跳 / 死主接管 / follower 不告警 / /proc 写 fd —— **四项都能复跑**

探针 `/tmp/l4probe/probe4.mjs`、`probe5.mjs`（临时 `agentDir`，不碰真库）：

```
$ node /tmp/l4probe/probe4.mjs
(1) 死主接管 adopted= true true 新 owner pid= 358275        # tryClaimOwner 越过死指针，attempts=3 内成功
(2) pid 活着但心跳 50s 前 ⇒ ownerAlive = false (45s TTL)    # ← 关键，见 P1-B
    pidAlive(进程真活着) = true
(4) openWriters = [{"pid":358282,"fd":20,...}]              # 子进程 openSync(file,'a') 被抓到
    detectConflicts(scanProc) risk = true

$ node /tmp/l4probe/probe5.mjs
(3a) 只有 follower ⇒ risk = false followers = 1             # follower 不告警 ✓
(3b) 改成写者 ⇒ risk = true reasons = [ 'claim' ]           # 写者告警 ✓
```

- 45s 心跳：`src/paths.mjs:20` `DEFAULT_TTL_MS = 45_000`，`src/claim.mjs:25-29` `claimTtlMs = max(45s, 3×BEAT)`，
  `src/guard.mjs:48` BEAT 默认 15s、`:102-111` 每拍 `refreshOwner`。
- 死主接管：`src/owner.mjs:59-93`（`wx` 建 → EEXIST → 判活 → 死则 unlink 重抢，`attempts=3`）；扩展示意
  `guard.mjs:146-155`（`adopted` 时 notify「已接手」）。
- follower 不告警：`src/claim.mjs:99-103` `claimIsWriter` 排除 `mode:"follower"`；`owner.mjs:154-168` 只把写者塞
  `others`，`:214-219` follower 单独放 `followers` 只用于展示。
- /proc 写 fd：`src/proc.mjs:41-95`（`fdinfo` flags & 3 ∈ {O_WRONLY,O_RDWR}）；真进程用例
  `test/core.test.mjs:126-145`，e2e `test/e2e-rpc.test.mjs`（真起 `pi`，本机非 SKIP）。
- 「不持锁」也是真的：`grep -rn "flock\|LOCK_EX" pi-session-integrity pi-mailbox` = **空**，没有锁等待面。

## (c) pi-reload-queue：「排队 reload」在宿主 reload 后能否续 —— **语义成立，但只在本轮生命周期内**

- 派发链：`extensions/pi-reload-queue.ts:132-142` `agent_settled` → `takeOnSettle` 先清 pending 再
  `pi.sendUserMessage("/reload-later",{expandPromptTemplates:true})`；宿主 `agent-session.js:1721-1723`
  `_isEmittingAgentSettled` 期间一律进 `_deferredSettledActions`，等所有 settled handler 跑完才执行，
  `:1728-1737` 命令分支**先于** compaction/auth 检查，扩展命令即使 streaming 也立即执行 ⇒ 派发链可达。
- 「续」的真口径：命中的是 `ctx.reload()`（`:62`），reload 换扩展实例 ⇒ 队列本身不需要跨 reload 存活
  （它已经在 reload **之前**被兑现）。反过来：`session_start`/`session_shutdown` 无条件归零
  （`:161-170`），所以「排队中又被别的 reload/换会话打断」时 pending 会被**静默丢弃**（见 P2-h）。
- 工具路径 `terminate: true`（`:119`）不等于没有 settle：宿主 `agent-loop.js:172`
  `hasMoreToolCalls = !executedToolBatch.terminate` 只是不再续工具/轮，本轮仍会收尾发 `agent_settled`
  ⇒ `reload_runtime` 的请求确实会兑现。README「不会再有 settle」是措辞不精确（指「不再有下一轮」）。

## (d) context-meter：**已退成纯测量，无任何注入** ✓

- `extensions/pi-context-readout.ts:128-181`：只剩 `context_usage` 工具（`:142`）、`/context`（`:164`）、
  `agent_end`/`session_start` 刷底栏（`:174-180`）。`grep -rn "sendUserMessage\|sendMessage\|turn_end\|agent_before_settle"`
  = **空**。
- 测试反向守门：`test/harness.mjs:28-29` `sendMessage: () => { throw new Error("...只测不催：不应调用 pi.sendMessage") }`。
- 口径一致的旁证：`context-meter/package.json:4` 已改成 "measurement only, no injected notices"，
  根 `README.md` 亦已改成「纯测量、不催办」—— 12-08 `lanes/small/LANE.md` ④ 记的两处"仍写自动注入"**已过期**。

## (e) pi-undo：**只走 `ctx.navigateTree`** ✓

`grep -rn "resetLeaf\|as unknown as" pi-undo` = **空**；写面只有三处：
`extensions/undo.ts:105` `ctx.navigateTree(step.targetId,{summarize:false})`、
`:117` `ctx.ui.setEditorText(...)`、`:123` `pi.appendEntry("pi-undo-pin",...)`（哨兵，不进上下文）。
其余 `sessionManager.` 调用都是只读（`:40 getSessionId`、`:90 getBranch`、`:100/:106 getLeafId`）。

---

# 2) 卡住点：逐个判定（含构造）

| # | 面 | 判定 | 证据 |
|---|---|---|---|
| 2.1 | mailbox drain 锁 | **无锁、无等待**（靠 `rename` 原子认领）；无死等 | `grep flock` = 空；`delivery.ts:224-229` `.delivering` 认领，`:333-336` 尾部统一放回 |
| 2.2 | mailbox `.delivering` 竞态 | **不会永久卡住**：认领后被杀 ⇒ 10 分钟后 GC 放回；但**置底 10 分钟**是硬延迟 | `/tmp/l4probe/probe6.mjs`：`B1) 新 .delivering（<10min）GC = {requeued:0...} 剩余 = ['100-a.json.delivering']` → `B2) 过期 .delivering GC = {"requeued":1...} 剩余 = ['100-a.json']`（`gc.ts:18` `DELIVERING_STALE_MS=600000`、`:73-81`） |
| 2.3 | mailbox「件卡在 delivering 永不重试」 | **形态不存在**；但真问题是反过来的：**同步异常才放回，异步失败直接删**（P1-A） | probe6 `A) sync 抛错后 drain 返回 0 剩余 = ['100-a.json']`（正确放回）；probe1 见 P1-A |
| 2.4 | presence GC | 无等待；只按 `pidAlive` + 5min mtime，**自身 pid 永不删**；60s 节流 | `gc.ts:114-145`、`:153-161`；测试「死 pid 按宽限期清、活 pid 与自己永不动」 |
| 2.5 | session-integrity flock/owner 接管 | 无 flock（O_EXCL 指针）；接管 retry 有界（`attempts=3`，耗尽返回 `claim-race-retried-out`，下一拍重试，不卡死） | `src/owner.mjs:75-93`、`src/guard.mjs:132-173` |
| 2.6 | session-integrity 命令等待 | **有一处无超时等待**：`/session-integrity-fork` 先 `await ctx.waitForIdle()`（**不 abort、不提示**） | `src/commands.mjs:70`；宿主 `agent-session.js:2124-2129` 无超时，只由 `_emitAgentSettled`/`_resolveIdleWaitIfIdle` 兑现（P2-b） |
| 2.7 | reload-queue 的等待 | 无等待循环；`await ctx.reload()` 是终点不是等待；settle 派发被 `_deferredSettledActions` 兜住 | `extensions/pi-reload-queue.ts:59-74,132-142`；宿主 `agent-session.js:1721-1723` |
| 2.8 | undo 草稿守卫 | 守卫本身不阻塞（三种情况都 `return` + notify）；唯一无界点是同 2.6 的 `ctx.waitForIdle()`（**先 abort 再等**，之后还有 `!ctx.isIdle()` 复检） | `extensions/undo.ts:56-67,77-85` |
| 2.9 | write-guard | 无锁、无等待；attempt 表 500 条上限自动淘汰；第三次同 id 放行 ⇒ README「不会死锁」成立 | `extensions/write-guard.ts:55-137` |

**构造不了的**：真两 pi 进程同写一份 `.jsonl`（需要两个活会话且要人工制造 45s 心跳停摆）——未构造，
只用 core 纯函数探针（probe4/probe5）把四条判据逐条打出来；真 reload 属禁做项，reload-queue 只做静态+宿主源码核对。

---

# 3) 死分支（grep 证据）

| 分支 | 位置 | 证据 |
|---|---|---|
| **`escapeMode()` + `PI_SESSION_INTEGRITY_ESCAPE`**（自动 fork 逃生模式的遗留） | `src/paths.mjs:44-47`，经 `core.mjs:40` 出现在**冻结的** `./core` 导出面 | `grep -rn "PI_SESSION_INTEGRITY_ESCAPE\|escapeMode" --include=*.ts --include=*.mjs --include=*.md .` → 只有 `src/paths.mjs:44`（定义）、`core.mjs:40`（re-export）、`test/core.test.mjs:20,363-367`（测试）。README 配置表**没有**这一项。生产代码零消费 ⇒ 死导出，且它是 `CORE_API_VERSION=3` 契约的一部分 |
| **pi-auto 写方的整个兼容读侧** | `src/delivery.ts:95-160`（合并/去重/整批 deliverAs）+ `src/gc.ts:184-236`（换会话扣 handoff） | 全仓 grep `from: "pi-auto"`/inbox 写方：只有 `bin/mailbox-send:215`（`from = $MAILBOX_FROM \|\| 脚本名`）会写 inbox；`pi-auto` 侧只在注释里出现（`pi-auto/src/kit/wake.ts:4-8` 明说「本文件不碰信箱」）；`pi-wechat-gateway/src/deliver.ts:7-9` 明说 mailbox 模式已删。⇒ 除非人手 `--from pi-auto`，这些分支永不命中（约 150 行 + 15 条测试） |
| `claims/` vs `owners/` 双轨读侧 | `src/claim.mjs` 全量 + `owner.mjs:154-168,214-219` | 仍是**生产硬信号**（probe5 `(3b) reasons=['claim']`），不是死分支；README 已写退役条件（0.3/0.4 进程清零后删读侧 + `CORE_API_VERSION+=1`）。**目前不能删**，只是维护面 |
| legacy 影子迁移桥 | `src/inspect.mjs:179-...` `legacyShadowActivity` + `owner.mjs:171-176` | 有活调用（`guard.mjs:277 legacyShadow:true`），但判据是「本机还有 0.3.0 进程」—— 实测本机 `session-history/` 已 `--purge` 掉（旧报告），即恒为 `active:false`；属「等退役」而非死代码 |
| `readClaim()` 只读自己 | `src/claim.mjs:51-53`（`claimPath` 默认 `process.pid`） | `detectConflicts().claim` 永远是自己那份；命令面想展示"别人的 claim"只能走 `listClaims()`（`commands.mjs:110`）⇒ 契约里 `detectConflicts.claim` 的语义容易误读，属命名债务 |
| pi-undo 单变体判别字段 | `src/undo.ts:27-31,68-70`（`kind:"navigate"` 恒真） | 注释自认「保留 kind 是为了以后分叉」；`UndoStep`/`UndoFound` 只有 test 断言用到 |
| `SettleOutcome` (reload-queue) | `src/queue.ts:14` | 只在同文件签名里出现，无外部消费者（无害） |

---

# 4) 交互面：读写矩阵与「两个包改同一个文件」

## 落盘 / 环境变量

| 包 | 写 | 读 | 环境变量 |
|---|---|---|---|
| pi-mailbox | `<mailboxRoot>/presence/<pid>.json`、`inbox/<pid>/*.json`（只删/改名）、`logs/*.log` | 同上 | `PI_MAILBOX_DIR` / `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX` / `PI_MAILBOX_DELIVER` / `PI_HUB_UPLOAD_DIR` / `PI_BOOT_SESSION_ID`+`PI_GUARD_DIR`+`PI_RUN_DIR`（判 boot） |
| pi-session-integrity | `<agentDir>/session-integrity/{owners,claims,conflicts,repairs,runtime}/`；**截断**会话 `.jsonl` 尾半行（`repairTail`） | 同左 + `/proc/*/fd{,info}` + 会话文件 | `PI_SESSION_INTEGRITY_{OFF,BEAT_MS,SCAN_MS,CANCEL_SWITCH,SOFT_STREAK,FRESH_MS,SCAN_MB,DEBUG,DEBUG_LOG}`（旧前缀 `PI_SESSION_GUARD_*`）+ `PI_CODING_AGENT_DIR` |
| pi-reload-queue | 无（`setStatus` 只在 UI） | 无 | 无 |
| context-meter | 无（只 UI status） | 无 | `PI_CONTEXT_METER_THRESHOLDS` |
| pi-undo | 只经宿主 `appendEntry` 写会话条目；无自有文件 | 会话分支（只读） | 无 |
| pi-file-write-guard | 只有 `PI_WRITE_GUARD_LOG` 指定的 trace 日志 | `<agentDir>/extensions/write-guard.json`、`<cwd>/.pi/write-guard.json`（只读） | `PI_WRITE_GUARD_LOG`、`PI_WRITE_GUARD_DEBUG` |

## 交集（与 pi-auto / pi-agent-handoff / hub）

1. **信箱**：写方只有 `mailbox-send`（+ 手工写文件的脚本）。`pi-auto` 2.0 **不写不读**（`kit/wake.ts:4-8`）；
   `pi-wechat-gateway` 只读 `presence/`（`src/presence.ts:2-6`）。⇒ 信箱不再有第二个写方。
2. **合并逻辑双份**：`pi-mailbox/src/delivery.ts:141-152` 与 `pi-auto/src/kit/wake.ts:54-66` 各写一份
   「【pi-auto 汇总 N 条】+ 保守 deliverAs」。后者是活的，前者只在 `--from pi-auto` 时可达（§3）。
3. **交棒命令**：`pi-auto` 派 `/handoff-new`（`pi-auto/src/units/session/settle.ts:240`），由
   `pi-agent-handoff` 注册（`extensions/pi-agent-handoff.ts:275`）；契约门 C14 已在守（`contract-check.mjs:569-577`）。
4. **owners 指针**：`~/pi-hub-suite/pi-hub/src/session-owner.mjs` 现在 **只读**（`readOwner/ownersDir` 全部转调
   `pi-session-integrity/core`，`:36,:68,:87-89`，CLI 兜底 `:102-103`），**不写** ⇒ 12-08 REPORT §2.1 的"跨仓复制"
   已修好，也没有"两包写同一份 owner.json"。
5. **`session_before_switch` 闸**：`session-guard` 会在目标会话有活写者时 `cancel`（`guard.mjs:385-414`）。
   对 `/resume` 生效；`newSession`/`fork` 路径 `event.targetSessionFile` 为空 ⇒ 早退（`:387`），
   所以 **handoff 的换会话不会被这条闸误拦**（口径正确，但只在单侧有文档）。
6. **唯一真正"两个写者"的文件 = 会话 `.jsonl`**：宿主 `appendFileSync` 逐行写 vs `session-integrity` 的
   `repairTail()` 截断（`src/salvage.mjs:183` `lastNewlineOffset` + 截断，mtime<5s 不动）。
   这是设计内的（它是守卫本身），但它是本仓唯一一处"插件直接改宿主正在写的文件"。

---

# 5) package.json 的 files/exports 与实盘

`npm pack --dry-run --json`（`/tmp/l4probe/pack.mjs`，逐个包真跑）：

```
== pi-mailbox@0.7.0 files=19        index.ts src/*.ts src/*.mjs src/*.d.mts bin/{mailbox-send,contract-check.mjs} contract.md
== pi-session-integrity@0.5.0 files=16  core.mjs src/*.mjs extensions/session-guard.ts bin/pi-session-integrity.mjs
== pi-reload-queue@0.1.0 files=8    extensions/ src/ docs/
== pi-context-readout@0.1.4 files=5 extensions/ package.json CHANGELOG/LICENSE/README
== pi-undo-stack@0.1.4 files=6      extensions/undo.ts src/undo.ts
== pi-file-write-guard@0.3.4 files=13 extensions/ src/*.ts
```

- **exports 与实盘一致**：6 包的 `exports`/`pi.extensions` 目标都在 tarball 里（pi-undo 的 `exports` 已补，见 12-08 undo lane）；
  `pi-session-integrity` 的 `exports["./core"]→core.mjs` 与 `src/*.mjs` 同包（re-export 面完整，运行期还要 `runtime/` 副本：`src/core-loader.mjs:51-100` 会把 `core.mjs`+`src/`+`node_modules/pi-plugin-kit` 一起搬）；
  它的 `dependencies: pi-plugin-kit@0.1.0` 已真发版（`npm view pi-plugin-kit version` → `0.1.0`），安装态可解析。
- **`bin/__pycache__` 还在盘上**：`ls bin/` → `__pycache__/pi-pluginscpython-314.pyc`。
  但 `git ls-files bin/` = 只有 `bin/pi-plugins`，`.gitignore` 有 `__pycache__/`、`*.pyc` ⇒ **未跟踪、已忽略、不在任何 tarball**。
  属磁盘卫生，不是发布面问题（P2-j）。
- **npm 面指纹漂移**（`npm view` 实测 vs registry.tsv/根 README）：
  | 包 | 本地 package.json | npm 最新 | registry.tsv / 根 README |
  |---|---|---|---|
  | pi-mailbox | 0.7.0 | **0.7.0** | 写「活跃 0.6.2 / npm:pi-mailbox@0.6.2」← 旧 |
  | pi-session-integrity | 0.5.0 | **0.5.0** | 写「活跃 0.6.0」← 不存在；且包 README:8 自称「npm 上还是 0.3.0，待发布」← 旧 |
  | pi-undo-stack | 0.1.4 | **0.1.3** | 写「npm:pi-undo-stack@0.1.4」← **npm 上没有 0.1.4**（照抄装不上） |
  | pi-context-readout | 0.1.4 | 0.1.4 | 一致 |
  | pi-file-write-guard | 0.3.4 | 0.3.4 | 一致 |
  | pi-reload-queue | 0.1.0 | 未发布 | 写「未发布 npm」← 一致 |
- mailbox README 的发送端选项表漏了 `--steer`/`--json`/`--from`/`--stale`/`--include-boot`（`bin/mailbox-send:55-59` 的 `--help` 有）。

---

# 6) 可化简（每包 1-2 条，按投入产出）

| 包 | 建议 | 理由 |
|---|---|---|
| pi-mailbox | ① 删（或显式降级为"仅 `--from pi-auto` 生效"并加文档）pi-auto 兼容读侧：`delivery.ts:95-160` + `gc.ts:184-236` 与 `index.ts:205-207` 的 `dropStaleHandoffs`；② 把 4s 的 `writePresence` 与 15s `heartbeat` 合成一个 tick（`index.ts:210-221` 现在写两次同一份文件，README 却说 15s） | ①写方已不存在（§3），留着是 150 行 + 15 条测试的假活跃面；②两行改动即去掉一个 timer |
| pi-session-integrity | ① 把 `escapeMode` 从冻结导出面摘掉（`CORE_API_VERSION 3→4`）或真正实现它；② `collectInboxGarbage` 之外的**收件箱 GC 节流**（见 P2-i 的对偶） | ①死导出却在契约里，外部消费者会以为有开关；②现在 4.6ms/4s 扫 310 个目录 |
| pi-reload-queue | 只在 `session_start` 丢弃 pending 时补一句 notify（`:161-168`），并把 `README「已知限制」` 里"会被丢"写成"会提示+丢" | 现在是"静默丢"，与本包"绝不丢意图"的口号唯一不自洽处 |
| context-meter | 把 `verdict/report/crossed` 从 export 降为模块内（测试改用 `report()` 产出文本断言）或保留但标注"只为测试" | 三个判读函数只有 test 直接 import，导出面比实际契约大 |
| pi-undo | 删 `UndoStep`/`kind` 单变体判别（`src/undo.ts:27-31,68-70`），`resolveUndoStep` 直接返回 `targetId: string` | 注释自认是"以后可能分叉"的占位，现在只是一层恒等包装 |
| pi-file-write-guard | 把宿主 read 上限（`src/shape.ts:14-15` 硬编码 2000 行 / 50KB）纳入 `contract-check` 对拍宿主源码 | 一旦上游改 read 上限，`truncated_write` 的判据会静默错位，而本包是全仓唯一硬编码它的一处 |

---

# Review

## Correct（有据）
- **context-meter 已真退成纯测量**：`extensions/pi-context-readout.ts:128-181` 无任何 `send*/turn_end` 面，
  `test/harness.mjs:28-29` 用"再注入即抛"反向守门；`npm test -w context-meter` 13/13。README/package.json/根 README 已同步。
- **pi-undo 只走原生导航**：`grep resetLeaf|as unknown as` = 空，写面仅 `navigateTree`+`setEditorText`+`appendEntry`；
  `npm test -w pi-undo-stack` 14/14。
- **session-integrity 的四条宣称可复跑**：probe4/probe5 逐条打出「死主接管 / 45s TTL / follower 不告警 / /proc 写 fd」，
  且 e2e 真起 `pi` 通过（38/38，非 SKIP）。
- **跨仓 owner 协议复制已修**：`~/pi-hub-suite/pi-hub/src/session-owner.mjs` 现在只读并转调 `pi-session-integrity/core`。
- **reload-queue 的派发链在宿主侧站得住**：`_deferredSettledActions`（`agent-session.js:1721-1723`）+ 命令优先分支
  （`:1728-1737`）正好支撑它的 `agent_settled` 派发；`terminate:true` 不会吃掉 settle（`agent-loop.js:172`）。
- **write-guard 的判据与文档一致**（72 用例 = README 宣称 72；无锁无等待、attempt 表有界）。

## Fixed
（只读审计，未改任何文件。）

## Finding

### P1-A `pi.sendUserMessage` 是 void + 内部 swallow ⇒ mailbox 的"失败放回"整段是死分支，且会**静默丢件**
- 位置：`pi-mailbox/src/delivery.ts:280-308`（`try { deps.send(...); 删件 } catch { requeue }`）、
  `pi-mailbox/index.ts:165`（`send:` 把 `pi.sendUserMessage(...)` 的返回值直接丢掉）。
- 宿主事实：`dist/core/extensions/types.d.ts:1320-1324` `sendUserMessage(...): void`；
  实现 `dist/core/agent-session.js:2909-2917` 是 `this.sendUserMessage(...).catch(err => runner.emitError(...))`
  ⇒ 任何 reject 都到不了 `delivery.ts:300` 的 `catch`。
- 构造（`/tmp/l4probe/probe1.mjs`，模拟"宿主拒绝"）：
  ```
  drainInbox 返回值(声称投递条数) = 1
  inbox 剩余文件 = []                 ← 件被删了
  宿主侧记到的错误 = [ 'Error: host refused' ]
  ```
  即：消息未注入、`delivered.log` 记成功、`state.delivered+1`、盘上无件可重试。
- 现实触发点（不需要人为制造）：`agent-session.js:1736` 在**压缩期间**抛
  `Cannot submit a prompt while compaction is in progress`；`_validateModelAndAuth`（`:1815-1829`）也会抛。
  信箱 4s tick 不检查 `isIdle()/isCompacting`，撞上就删件。
- 最小修法：`DrainDeps.send` 改签名 `(…) => void | Promise<void>`，`deps.send` 的返回值若为 thenable 就
  `.then(→删件).catch(→requeueClaimed + log)`；或让 `index.ts:165` 返回 promise 并在 `delivery.ts` 里 `await`
  （`send` 变 `async`，`for` 循环改 `for…of await`）。验收用例：假宿主返回 `Promise.reject` ⇒ 件仍在 `inbox/`。

### P1-B session-integrity：主人**降级瞬间**把仍在写的自己登记成 follower ⇒ 双写既成事实且无人告警
- 位置：`src/guard.mjs:112-121`（`mode: amOwner || writingAsFollower ? "session" : "follower"`）、
  `:360-367`（`writingAsFollower` 只在 `agent_start` 且 `!amOwner` 时置位）、`src/owner.mjs:46-53`（`ownerAlive`：
  pid 活但心跳 >45s ⇒ 判死）。
- 时序（全部由代码决定，无分支可躲）：A 是 owner 并在跑回合 → A 的事件循环被阻塞 >45s（大输出/长同步扫描/压缩）
  → B 的 `ensureRole` 每拍 `tryClaimOwner`，`ownerAlive` 为 false ⇒ **自动接管**（probe4 `(2)`：`ownerAlive=false` 而
  `pidAlive=true`）→ A 下一拍 `refreshOwner` token 不符返回 null（`guard.mjs:106-111`）⇒ `amOwner=false` →
  同一拍 `claimNow`（`:113-120`）写 `mode:"follower"`，尽管 A 仍在写会话文件。
- 后果：B 的 `detectConflicts` 只把写者算硬信号（`owner.mjs:154-168`、probe5 `(3a) follower ⇒ risk=false`）
  ⇒ 两份历史正在互相踩，却**没有告警、没有分歧点快照、不再 cancel 切换**——正是本插件存在的目的。
- 最小修法：`mode` 里加上"正在跑回合"的事实：`amOwner || writingAsFollower || oursDirty ? "session" : "follower"`；
  并在丢主的瞬间（`refreshOwner` 返 null）若 `oursDirty` 则置 `writingAsFollower = true`。
  可选二修：`ownerAlive` 对"pid 活但心跳过期"返回"疑似存活"⇒ 只登记 follower + 告警，不自动接管。
  验收：`test/owner.test.mjs` 增一条「owner 心跳过期但 pid 活 ⇒ 不自动 adopted」或「降级中 oursDirty ⇒ claim.mode==="session"」。

### P2-a 冻结契约里的死导出 `escapeMode` / `PI_SESSION_INTEGRITY_ESCAPE`
- `src/paths.mjs:44`、`core.mjs:40`；全仓只有定义 + re-export + `test/core.test.mjs:363-367`，生产零消费，
  README 配置表无此项。最小修法：删（`CORE_API_VERSION 3→4` 并同步 `core-loader.mjs:22` 的 `CORE_API_VERSION_EXPECTED`）。

### P2-b `/session-integrity-fork` 的 `ctx.waitForIdle()`：无超时、无提示
- `src/commands.mjs:70`；宿主 `agent-session.js:2124-2129` 的实现没有超时（只由 `_emitAgentSettled` 兑现）。
  忙时执行该命令 ⇒ 命令 handler 一直挂着，用户看不到任何"正在等本轮结束"的话。最小修法：await 前
  `notify("等待本轮结束…")`，或 `Promise.race([waitForIdle, timeout(5s)])` 后给一句可操作提示。
  （`pi-undo/extensions/undo.ts:56-67` 同型，但先 abort 且有 `!ctx.isIdle()` 复检，风险更低。）

### P2-c mailbox 的 pi-auto 兼容读侧已无写方，README 仍当活功能描述
- `src/delivery.ts:95-160`、`src/gc.ts:184-236`、`index.ts:205-207`；`grep` 证据见 §3。
  README「同批合并」「换会话时扣下旧交接件」两节读起来像现役行为。最小修法：两节各加一句
  「仅当写方显式写 `from:"pi-auto"`（历史版 pi-auto ≤1.x / `mailbox-send --from pi-auto`）时生效」，
  或随写方一起删（建议的化简）。

### P2-d presence 一个 tick 写两遍；README 的"15s 刷新"与代码不符
- `index.ts:210-221`：4s tick 里已经 `writePresence`，另有 15s `heartbeat` 干同一件事。
  README:26 写「每 15s 刷新」。最小修法：删 15s heartbeat（或反之让 tick 不写名册），README 改成 4s。

### P2-e `collectInboxGarbage()` 每 4s 全库扫一遍收件箱
- `src/delivery.ts:194` 无条件调用，`src/gc.ts:59-101` 遍历 `<root>/inbox/*` 每个 pid 目录、每个条目 `stat`。
  实测本机 310 个 pid 目录（303 个死）：`/tmp/l4probe/probe2.mjs` → `collectInboxGarbage … 4.6ms`，
  即每个活会话每 4s 花 4.6ms 扫别人（已死）的收件箱。最小修法：照 `maybeCollectPresenceGarbage` 加 60s 节流。

### P2-f 只有 `.delivering` 超时才放回 ⇒ 最坏 10 分钟不可投
- `src/gc.ts:18`（`DELIVERING_STALE_MS = 600000`），probe6 `B1` 显示 <10min 一律不动。这是**有界延迟**不是卡死，
  但一条"刚被杀进程认领过"的消息要等 10 分钟才可能重投；对时效性消息等于丢。最小修法：放回判据加
  「认领 pid 已不在」这一条（claim 文件里没有 pid 时退回现口径），或降到 60s。

### P2-g reload-queue：pending 被 `session_start` 静默丢弃
- `extensions/pi-reload-queue.ts:161-170` 无条件 `state = IDLE` + 清底栏，无 notify。
  README「已知限制」写了"进程内、不落盘"，但没写"被打断时不会告诉你"。最小修法：`reset` 里若原 `pending`
  为 true 就 `notify("排队中的 reload 已随会话切换丢弃（本包只在进程内排队）","warning")`。

### P2-h registry.tsv / 根 README / 包 README 的版本指纹有三处不实
- `pi-mailbox`：本地与 npm 都 0.7.0，registry 与根 README 写 **0.6.2**（`registry.tsv` 第 57 行、`README.md` pi-mailbox 行）。
- `pi-session-integrity`：本地与 npm 都 0.5.0，registry/根 README 写 **活跃 0.6.0**；包 `README.md:8` 写
  「npm 上还是 0.3.0，待发布」（`npm view pi-session-integrity version` → `0.5.0`）。
- `pi-undo-stack`：registry 写 `npm:pi-undo-stack@0.1.4`，npm 最新 **0.1.3**（照抄装不上）。
最小修法：三处各改一行（SSOT 是 `package.json` + `npm view`）。

### P2-i `bin/__pycache__` 仍在盘上（未跟踪、已忽略、不进 tarball）
- `ls bin/` → `__pycache__/pi-pluginscpython-314.pyc`；`git ls-files bin/` → 仅 `bin/pi-plugins`；`.gitignore` 有 `__pycache__/`。
  不进任何 `files` 白名单（pack 实测 6 包均无）。最小动作：`rm -rf bin/__pycache__`（顺手，非发布阻塞）。

### P2-j write-guard 硬编码宿主 read 上限，无对拍
- `src/shape.ts:14-15` `READ_MAX_LINES = 2000` / `READ_MAX_BYTES = 50*1024`；README 也写"hardcoded, no setting"。
  上游一旦改值，`truncated_write` 的形状判据会静默错位。最小修法：照 `contract-check.mjs` 的 C 段加一条
  从宿主源码抓这两个常量对拍（红了再人工确认）。

## Merge verdict
**BLOCK** —— 2 条 P1（mailbox 静默丢件 / session-integrity 降级瞬间的不可见双写）都会让"这条通道/这道闸"在
用户以为安全的时刻失效；两者修法都是 5-15 行且可写聚焦单测。其余 P2 均不阻塞，建议随下一轮 pocket 一起收。
