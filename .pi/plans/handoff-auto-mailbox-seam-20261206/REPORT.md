# REPORT: handoff × pi-auto × mailbox 衔接整改 — 2026-12-06

VERDICT（终验，非产出方）：**APPROVE-WITH-NITS** — 3 条全 CLOSED，判据自证真红过，仅剩 1 条 report-only P3。

## 数字（都可指回一条命令）

| 项 | 值 | 命令 |
|---|---|---|
| 全量 gate | `--lane all` **rc=0 / PASS=22 FAIL=0 SKIP=0** | `bash .pi/plans/handoff-auto-mailbox-seam-20261206/gate.sh --lane all` |
| 跨仓契约 | `SUMMARY pass=17 fail=0`（C1–C13 原 13 条 + C14–C17 新增） | `node pi-mailbox/bin/contract-check.mjs` |
| pi-auto 单测 / shell | 74/74 · lib.test.sh 连跑 3 次 rc=0 | `node --test 'pi-auto/test/*.test.mjs'` · `bash pi-auto/test/lib.test.sh` |
| pi-agent-handoff | 40/40 · patch --check rc=0 | `node --test 'pi-agent-handoff/test/*.test.mjs'` |
| pi-mailbox | 35/35（含新 e2e + 换会话丢件） | `node --test 'pi-mailbox/test/*.test.mjs'` |
| 改动面 | 20 tracked + 3 new，**+1147 / −45**；pi-auto 589 / handoff 212 / mailbox 346 | `git diff --stat` |
| 越界 / 发版面 | 0 —— 无其它包、无 `package.json` version、未动 `~/.pi/agent` 真实 state/settings | `git status --porcelain`、`git diff -U0 -- '*/package.json'` |

## 修了什么（原审计 3 P1 + 3 P2）

| id | 现象 | 修法 | 证据 |
|---|---|---|---|
| P1-1 | 每次 `/new`（含交接）把会话状态写回默认值：`renewDone` 累计 / `renewCount` 上限 / 15s 去抖 / 10min 冷却 / idle 日预算 全失效 | `session_start` 先 `rt.rehydrate(ctx, readState(pid))` 再 touch；**进程身份闸**（`procStart` = `/proc/self/stat` 第 22 字段）挡 pid 复用误灌，老状态无该字段时回落 10min 时间闸 | `runtime.ts:441+`、`pi-auto.test.mjs` 换会话/新鲜度/procStart 三类用例 |
| P1-2 | 交接被拒/被取消时 pi-auto 认为成功（计时器已撤、信箱已扣、idle 已撤），daemon 兜底只认「pid 已死」⇒ 静默停滞 | `pi_renew_match` 第二支 `stall`：pid 活着但 `updatedAt` 停住 ≥ `PI_AUTO_RENEW_STALL_MIN`（默认 10）⇒ `pi_renew_stall_nudge()` 经 mailbox 递一条「交接没发生，重试或 off」，`renewNudgeAt` 只做一次、`renewNudgeFailAt` 失败退避 | `lib.sh:162-250`、`pi-auto/pi-auto` sync 调用点、C17 机检 |
| P1-3 | 无人值守前置门只认 `PI_AUTO_HANDOFF=auto`；`auto_switch handoff` 同样无人值守却不查 pi-subagents patch ⇒ 升级后卡死在没有超时的 TUI select | `unattended() = inAutoMode() \|\| isBootSession()`（boot env 与 pi-auto 同源）驱动门；tool/command/session_start 三处文案统一 | `pi-agent-handoff.ts`、4 个 boot 标记正反例测试 |
| P2-4 | 换会话后新会话被投进上一轮的 `kind:"handoff"` 提醒（信箱按 pid 分箱、swap 不变 pid）⇒ 诱发第二次交接 | `dropStaleHandoffs()`：`reason∈{new,fork}` 时只扣 `from=pi-auto && kind=handoff`（含 `.json.delivering`），改 `.stale` + dropped.log；`timer/bg/idle/null` 与非 pi-auto 来源一律不动 | `pi-mailbox/index.ts:222`、7 例测试 |
| P2-5 | brief 契约两条通道不一致（tool 有 40 字下限/32 KiB 上限/15s 去抖；命令通道只查非空+tui） | 命令通道补 32 KiB 拒 + 15s 去抖，`replay = Boolean(pending) && !typed` 只豁免 tool 自己的裸派发 ⇒ 双派只换一次；命令名/上限由 C14/C15 机检同源 | `pi-agent-handoff.ts:333-370`、C14/C15 |
| P2-6 | `LOOP_HINT` 声称「上一会话排的续轮随它死」，实际盘上计时器同 pid 存活并叫醒新会话 | 文案改为「盘上计时器/后台命令存活，前台命令与子代理绑定随上一会话结束」 | `LOOP_HINT` |

顺带（复核发现的两处真缺口，都修了）：`idle.ts` 5 处 `writeState` 曾绕过 daemon 键合并（现统一走 `Runtime.saveState`，静态断言「只剩一处 writeState」）；`lib.test.sh` 分钟边界竞态。

## 新增/改动的验收面

- `.pi/plans/handoff-auto-mailbox-seam-20261206/`：`PLAN.md`（lane 表 + 逐条验收 + 裁定记录）、`gate.sh`（5 lane、三态、A/T/S 分层）、`lanes/{auto,handoff,mailbox,seam,fix,fix2,review,final,final2}-LANE.md`
- `contract-check.mjs` C14–C17：命令名同源 / brief 上限同源 + 行为拒绝 / pi-auto 回灌不变量 / 交棒 stall 支可触发
- `pi-mailbox/test/handoff-seam.test.mjs`：两个扩展同 host，`auto_switch handoff → settled → /handoff-new` 断言 `newSession` **恰好 1 次**

## 已知残留（都不阻塞，已记）

- `lib.test.sh:284,290,437` 同类「两次 `date +%F`」跨午夜窗口 —— 仅午夜跑会红（report-only，未修）。
- `pi_renew_stall_nudge` 每秒判据仍对每个 session 文件做一次 `grep` 粗筛（已从 jq 降级为 grep），5 项目 × ~30 文件 ≈ 每 tick 一次读目录。
- 命令通道只补两条闸、未加 `usedThisRun`：>15 s 的第二次派发仍可能再换一次（复核认可为工单范围外）。
- `.delivering` 的扣件依赖改名竞态窗口（4 s POLL）；极端情况下仍可能投一次（概率与 P2-4 原状不可同日而语）。

## 人工门（本批一律没做）

1. `git add` + commit（建议按包拆 3 个提交：`fix(pi-auto): 会话状态跨换会话回灌 + 交棒停滞兜底`、`fix(pi-agent-handoff): 无人值守门与 /handoff-new 命令通道同闸`、`feat(pi-mailbox): 换会话扣旧交接件 + C14–C17 契约机检`）
2. 版本 bump + `npm publish`（三个包：pi-auto 0.11.6→0.11.7、pi-agent-handoff 0.2.1→0.2.2、pi-mailbox 0.5.0→0.5.1，CHANGELOG 里本批都在 `## Unreleased` 段）
3. push（未登录图形会话禁 HTTPS 远端，走 SSH）

---

## 第二批（用户批准「下一批」后的收尾 + 发版）— 2026-12-06

| 项 | 值 |
|---|---|
| 残留处置 | A lib.test 跨午夜 / B tick 期循环粗筛（jq 13→8、grep 33→3 实测）/ C 跨 swap 去抖落盘（`last-handoff.json`，按 cwd 只比同项目）/ D mailbox 内容级守卫（`ts < replacedAt`，堵 requeue 窗口）/ E stall 判据改用活动时间（`tool_execution_start`，30s 节流 `PI_AUTO_ACTIVITY_TOUCH_MS`） |
| 复核 | 两轮非产出方复核：`final3-LANE.md`（APPROVE-WITH-NITS，A–E 全 CLOSED，一次阴性控制真红）+ 发版前两 P3（跨 cwd 误挡 / 写放大）由 `rel-LANE.md` 收口（各带阴性控制） |
| 闸 | `gate.sh --lane all` rc=0 PASS=22；`contract-check` 17/17；`lib.test.sh` ×5 rc=0；`parity` rc=0；仓库收敛 gate **39/0** |
| 提交 | `f2514bf` pi-auto · `8329089` pi-agent-handoff · `c85c81d` pi-mailbox · `0a43847` plans · `d46d7b2` monorepo-gate 修（A:files 只守「无丢失」）· `68ec797` chore(release) |
| 发布 | `pi-mailbox@0.6.0` · `pi-agent-handoff@0.3.0` · `pi-auto-unattended@0.12.0`（`npm-pub publish` 走 keyring；registry 已核 `dist-tags.latest`） |
| tag / push | 三个 `<pkg>@<ver>` tag 已推；`main` 已推到 `68ec797` |
| CI | 三次 `ci` 已触发（commit 68ec797） |

### 仍未处置（都不阻塞，下一批候选）

1. `pi-mailbox` 的发布物里带了 `bin/__pycache__/mailbox-sendcpython-314.pyc`（15 KB 垃圾）——应在 `.gitignore` + `files` 里排除，随下一版重发。
2. `pi_cleanup()` 仍逐件 jq（每天一次，非 tick 路径）。
3. `/handoff-new` 命令通道仍无 `usedThisRun`（>15 s 的第二次派发仍可能再换一次会话）。
4. mailbox requeue 件要等下一次 drain（4 s POLL 或 session_start）才扣，未加定向重扫。
5. `lib.test.sh` 剩余窗口在「lib 自己取一次日期 vs 测试取一次」之间，不改 lib 无法消除。

### 延期项（用户 2026-12-06 晚决定）

- `pi-mailbox` `deliverAs` 合并口径（「同批取最新一条」会把 `followUp` 的交接提醒抬成插话）：**暂不动**，
  已预约 `pi-auto` 明天 07:40 一次性任务 `sch-20261206-3d5686`（dir=pi-plugins），口径改成「合并批里只要
  有一条 followUp ⇒ 整批 followUp」，含契约 §2/§6、`planDelivery` 实现、4 条用例与 gate 验收。

---

## 第三批（2026-12-07 07:40 预约）：`deliverAs` 合并口径 + 残留 #5/#2

| 项 | 值 |
|---|---|
| 需求 | 合并批从「取最新一条」改成保守口径：批里有一条 `followUp` ⇒ 整批 `followUp`（steer 晚到不得把「等收尾」抬成「插当前轮」） |
| 实现 | `pi-mailbox/index.ts`：`planDelivery()` 的 `merged` 带出整批 `deliverAs`，`drainInbox()` 直接用（删 `reverse().find()` + `messageByFile`）；单条行为不变 |
| 契约 | `contract.md` §2.6 改写 + §6 一行（兼容变更，`contractVersion` 不变）；README/CHANGELOG 同步 |
| 用例 | (a) followUp 在前+晚到 steer；(c) 反向顺序；(b) 全 steer；(d) 单条两态 + `planDelivery` 纯函数（顺序/env/单条） |
| 顺带 | 855611a 把第二批残留 #5（按天口径/跨午夜）与 #2（`pi_cleanup` 单次 jq）落地；8c1c49e 修 `retiredToday` 用例的 UTC/本地日假红 |
| review | 非产出方 APPROVE-WITH-NITS（P1=0）：自跑 contract 17/17、mailbox 45/45、gate mailbox 8/0、gate all 22/0；阴性控制真红。NITS 全处置（见 `lanes/deliveras-LANE.md`），含 `pi_launch_lock_acquire` 的 stderr 永久静默 bug |
| 闸 | `gate.sh --lane all` rc=0 PASS=22；`contract-check` 17/17；`lib.test.sh` rc=0 ×3 |
| 提交 | 855611a · 8c1c49e · 4dda95e · 15ae126 |
| 发版 | `pi-mailbox@0.6.1` · `pi-auto-unattended@0.12.1`（bump 已提交；**publish 卡 keyring**：`npm-pub whoami` → 「secret-tool 取 token 失败或超时（keyring 锁了？）」rc=1，需用户登录图形会话后 `npm-pub publish`） |
| 残留 | mailbox 发布物里的 `bin/__pycache__/*.pyc` 已从 `files` 排除（`!bin/__pycache__`）+ 删除本地目录，`npm pack --dry-run` 8 files 无 pyc |

### 第三批（12h 后的实际情况：工单大面积被另一会话超前完成）— 2026-12-07

| 项 | 结果 |
|---|---|
| P1（`pi_cleanup` 单次 jq / `pi_today` 日期注入） | **NO-OP**：已由 `855611a` / `8c1c49e` / `15ae126` 闭环，随后 `5548dd7`（pi-auto 1.0 精简）把 `lib.sh` 整体删除 ⇒ 目标面不存在。记录见 `lanes/p1-LANE.md`（零改动） |
| `deliverAs` 合并保守口径 | 已由 07:40 预约任务完成并发布（`4dda95e` → `pi-mailbox 0.6.1`，`56f7f1f`），见 `lanes/deliveras-LANE.md` |
| P2-1 `/handoff-new` 每会话一次预算 | **已落地**（`sameSessionHandoffAt()` + `PI_AGENT_HANDOFF_SAME_SESSION_MS` 默认 30 min；tool 与 command 同闸，`replay` 豁免）：`node --test 'pi-agent-handoff/test/*.test.mjs'` **52/52**，含阴性控制。**未提交、未发版**（与另一会话的重构混在同一批脏文件里） |
| P2-3 requeue 预扣 | 裁定 **B**：认领阶段已跑 `isHandoffFromBeforeReplacement()`，`requeueClaimed()` 再加守卫是不可区分的死代码 ⇒ 只落**不变量回归用例** + CHANGELOG 一行，不改行为（`pi-mailbox` 48/48） |
| P2-2 打包 `files` 收窄 | **deferred**：`pi-mailbox/package.json` 正被另一会话按 2.0 布局改写。正确口径已核实：显式列 `bin/mailbox-send` + `bin/contract-check.mjs`、**保留 `src`**（`exports["./contract"]` → `./src/contract.ts`），当前 `npm pack --dry-run` = 14 files / 0 `.pyc`（不是工单写的 9→8）。待下一批单开 |
| 本批 gate | 旧 plan 的 `gate.sh` 已过期（锚点指向已删的 `lib.sh` / `bin/pi-agent-handoff-patch`）；现树另有 ~80 个别人未提交文件 ⇒ `--lane all` 结构性 rc=1。逐条红因分类 + 「只含本 lane 改动的归档树」对照（handoff lane rc=0）见 `lanes/p2-LANE.md` |
| 现状 | `contract-check` 17/17（C17 已改成「pi-auto 无 tmux/守护进程残留」）；两个包测试 52/52 与 48/48；**未 commit / 未 push / 未发版** |
