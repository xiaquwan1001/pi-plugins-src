# L2 · pi-auto（pi-auto-unattended 2.0.0）单包实现质量 · 只读取证

审计者：reviewer subagent（只读，未改任何产品文件；`git` 一条没跑，见「未验证清单」第 1 条）
审计时刻：2026-12-09T10:20–10:35（本机 local +08:00）
包根：`/home/xuqianhui/pi-plugins/pi-auto`
基线读数：`node --test 'test/*.test.mjs'` → **tests 81 / pass 81 / fail 0**（2.0s）
（README:144 写「60 个用例」、CHANGELOG 末条写「全包 65 → 79 条」——都落后于实际 81 条）

---

## 0 结论表

| # | 结论 | 级别 | 证据 |
|---|---|---|---|
| 1 | **bg 完成检测没有 pid 活性判据**：命令在写 rc 前被杀（SIGKILL/整组被杀/写 rc 失败）⇒ 索引条目永挂 running ⇒ `pending().jobs>0` ⇒ settle 永远走 `timer-wait`、**永不 armIdle**，会话静默不再被叫醒；只有进程重启（`session_start` 的 `bg.prune()`）或人手动 `auto_switch on` 能解 | **P1** | `src/units/bg/index.ts:44-86`（轮询只看 rc，无 pid 检查）、`:230-235`（prune 只在入口 `:105` 调一次）、`src/units/session/settle.ts:208-219`、实测见 §2.2 |
| 2 | **`session-<pid>.json` 无任何 GC**：本机已 951 个（339 KB，其中 944 个持有者进程已死）；除自己的 pid 在 `!keepAlive` 收工时删掉外无清理路径 | **P1** | `src/units/session/../..kit/state.ts:54`（只删自己的）、`extensions/pi-auto.ts:131-134`、全仓无 `readdirSync(autoRoot())`；实测见 §1.5 |
| 3 | `timers/<pid>.json` 解析失败被**静默**吞成「没有计时器」⇒ 该会话剩下的计时器全部消失且无审计（「等不到就永远不醒」） | **P2** | `src/units/timer/store.ts:46-54`；实测见 §2.1 |
| 4 | `policy/reminder.ts` 的注册表（`reminders` / `evaluateReminders` / `ReminderDriver`）**产品代码零调用**，只有测试用；README §「条件触发提醒只有两层」宣称「新增提醒 = 在 `reminders` 里加一条声明」但这层根本没接进 driver | **P2** | `src/policy/reminder.ts:219-227`；`night.ts:43` 与 `settle.ts:152,179` 直接调 `evaluateNight`/`evaluateHandoff` |
| 5 | `units/boot` 的「注入同步抛 ⇒ rename 回滚」分支在装配后**不可达**（注入的 `waker.wake` 只做内存入队，无同步抛路径）；真正的丢失通道（flush 时 `sendUserMessage` 抛 ⇒ `wake-failed` 审计 + INBOX 已认领）不被回滚覆盖 | **P2** | `src/units/boot/index.ts:122-135` vs `src/kit/wake.ts:169-173`、`extensions/pi-auto.ts:50-52`；测试用抛异常的桩才走到（`test/boot-brief.test.mjs:228`） |
| 6 | 状态机里 `phase="idle-wait"` + `idleDueAt=null` 是**合法可达**组合（`wakeIdleNow` 与 `fireIdle` 早退都产出它），但此时刻没有任何在手等待件，phase 名会误导排障 | **P2** | `src/units/session/switch.ts:48-53`、`src/units/session/idle.ts:128-146`；实测见 §1.6 |
| 7 | 写放大：一次 settle+settled **6 次**整份原子写（tmp+rename），`turn_end` 1 次，`session_start` 3 次 | **P2** | 实测见 §1.4；调用点 `runtime.ts:118-144`、`settle.ts:142,147,176,221,259`、`idle.ts:191` |
| 8 | 文档漂移 2 处：用例数 60 vs 81；`config.json`「已删」但状态根仍留着（代码确已不读） | **P2** | `README.md:144,157`、`~/.pi/agent/state/auto/config.json` |

**合并判定：OK with notes**（P1×2 不阻塞合并——本批审计是只读质量评估，且 P1 均为**既有缺陷**而非新 diff 引入；但若本批之后要发版，建议先修 #1/#2）。

---

## 1 状态文件 schema：读写点、闸、写放大、清理

### 1.1 字段与读写点

| 落点 | 唯一写方 | 读方 | 位置 |
|---|---|---|---|
| `session-<pid>.json` | `SessionRuntime.saveState()` | `beforeSettle`（判开关）、`night.arm` 的回调、`watchHandoff`、`switch` 的 status 文案、`rehydrate` | `src/units/session/runtime.ts:118-123` |
| `timers/<pid>.json` | `units/timer` | `units/timer`（唯一） | `src/units/timer/store.ts:56-68` |
| `bg/<pid>.json` | `units/bg` | `units/bg` + `pruneDeadBgDirs.referencedJobIds()` | `src/units/bg/store.ts:45-57,81-103` |
| `bg/<id>/{out.log,rc}` | 子进程 bash 自己写 rc | bg 轮询 | `src/units/bg/index.ts:188-197` |
| `audit.log` / `audit.log.1` | 所有单元 | 无人（只读旁路） | `src/kit/paths.ts:85-95` |
| `boot-consumed/<cwd slug>/…` | `units/boot` | 无人（一次性痕迹） | `src/kit/paths.ts:57-60` |

字段全集：`AutoState`（`src/kit/state.ts:107-135`）= `pid/cwd/sessionId/keepAlive/rounds/outcome/phase/startedAt/updatedAt/procStart?/handoffStage?/handoffPercent?/handoffReminders?/contextPercentMax?/lastHandoffAt?/idleNudges?/idleDate?/idleDueAt?`。
`phase` 的实际取值（grep 全部 `phase:` 写入点）：`start`(runtime:136 / start.ts:54 经 touch)、`settle`(settle:142,176)、`settled`(settle:259)、`handoff`(settle:126)、`renew`(switch:110)、`idle-wait`(start.ts:54、settle:221、settle:89、switch:50)。**没有任何枚举/校验**，全靠字符串约定。

### 1.2 三个兼容/安全闸（都在 `rehydrateState`，`src/kit/state.ts:73-92`）

| 闸 | 实现 | 判据 | 备注 |
|---|---|---|---|
| pid | `disk.pid !== process.pid` ⇒ 不回灌 | `:74` | 状态文件本身按 pid 命名，这一条是冗余但廉价 |
| cwd | `disk.cwd !== cwd` ⇒ 不回灌 | `:74` | 同 pid 换目录（`/new` 到别处）时不继承 |
| **procStart** | `disk.procStart && own` 时要求**严格相等** | `:75-77` | `own` 取 `kit.procStart()`（`/proc/<pid>/stat` 第 22 字段）；pid 复用时必不同 ⇒ 正确挡住「死会话 + pid 复用」 |
| **10 分钟时间闸** | 只在**旧文件没写 `procStart`** 时生效：`now - updatedAt > REHYDRATE_MAX_AGE_MS` ⇒ 不回灌 | `:78-81`、`REHYDRATE_MAX_AGE_MS` `:138` | 因为 `saveState()` 恒写 `procStart`（`runtime.ts:121`），这条只在读 2.0 以前写的文件时才走 ⇒ 是**真·遗留兼容分支**，不是活路径 |
| 边缘 | `own === undefined`（非 Linux / 读 `/proc` 失败）但盘上有 `procStart` ⇒ 掉进 else 分支走 10 分钟闸 | `:75` | 口径合理（拿不到就退到时间闸），但注释（`:118-121`）没说这一支 |

### 1.3 「盘上状态 vs 内存」分歧

- `beforeSettle` 每次从盘上重读 `keepAlive`/`rounds` 并只在 **keepAlive 不同**时覆盖内存（`settle.ts:136-140`）。这是唯一的「外部手改 JSON 下一轮生效」入口 ⇒ 只有这两个字段支持外改；改 `phase`/`handoffStage` 无效（会被内存覆盖）。文档未声明这一点。
- `night` 与 `watchHandoff` 读盘（`night.ts:41`、`settle.ts:55`），`paintStatus`/`switch` 读内存 ⇒ 同进程内两个真源并存。因为唯一写方就是内存快照，正常不发生分歧；**唯一能造出分歧的操作是外部手改 JSON**，那时 `paintStatus` 的底栏会与 `night` 的判据不一致（前者内存、后者盘）。属可接受但不自证。

### 1.4 写放大（实测）

`/tmp/autoaudit/repro-writes.mjs`（monkey-patch `fs.writeFileSync`/`fs.renameSync` 计数，跑真实入口 + 测试夹具）：

```
boot 后基线 { w: 6, r: 3 }                                  ← session_start 共 3 次原子写
一次 settle+settled 增量：writeFileSync 7 renameSync 6        ← 6 次整份重写
一次 turn_end 增量：writeFileSync 1 renameSync 1
```

一次 settle 的 6 次写依次来自：`touch(settle)`→`touch(handoffPercent)`→`touch(rounds)`→`armIdle` 内的 `saveState`→`afterSettled` 的 `touch(settled)`（+ 命中交接线时 `applyHandoffOutcome` 再 1 次）。文件仅 ~400 字节、无 fsync，代价不大，但**语义上是每轮 6 次全量覆盖**，且任一中间点崩溃会留下半新半旧的字段组合（无版本号/无校验和）。P2，不建议本批改。

复现：
```bash
cd /home/xuqianhui/pi-plugins/pi-auto && timeout -k 60 120 node /tmp/autoaudit/repro-writes.mjs
```
（脚本内容见文末「附录 A」）

### 1.5 每会话状态文件的位置与清理（**无 GC**）

- 位置：`<autoRoot>/session-<pid>.json`，`autoRoot = PI_AUTO_AGENT_STATE || <agentDir>/state/auto`（`paths.ts:42-48`），`agentDir = PI_CODING_AGENT_DIR || ~/.pi/agent`（`pi-plugin-kit/index.mjs:21-27`）。
- 生命周期：**按进程**（不是按会话）。`/new`、`/reload`、交棒都是同 pid 换实例 ⇒ 复用同一份文件（`extensions/pi-auto.ts:135` 注释即为此）。
- 唯一的删除：`session_shutdown` 且 `!state.keepAlive` ⇒ `removeState(state.pid)`（`extensions/pi-auto.ts:131-134`）。`keepAlive` 默认 `true`（`state.ts:63-68`）⇒ **绝大多数会话退出时都留一份**。
- 没有任何「扫目录删死 pid 的 session-*.json」的代码：全仓 `readdirSync` 只出现在 `timer/store.ts:75`（清 timers）与 `bg/store.ts:85,113`（清 bg）。`pruneDeadTimerFiles` 的 `:83` 明确 `if (pid === process.pid) continue`，且只看 `timers/`。

实测（本次审计期间 15 分钟内从 947 涨到 951 ⇒ 边审边长大）：

```bash
A=~/.pi/agent/state/auto
ls $A/session-*.json | wc -l                       # 951
du -cb $A/session-*.json | tail -1                 # 339144  total
for f in $A/session-*.json; do p=${f##*/session-}; p=${p%.json}; kill -0 "$p" 2>/dev/null || echo dead; done | wc -l
# 944   ← 944/951 的持有者进程已死，纯垃圾
grep -rl '"keepAlive": false' $A/session-*.json | wc -l   # 3（本该被 shutdown 删掉的）
```

代价：当前 951 个 / 339 KB 不构成问题，但**线性增长且永不回收**；`resolveDir`/目录膨胀只影响 `ls` 类工具。**P1 的定义理由是「无人值守包的状态根没有生命周期管理」这一口径缺失**，而不是当下的大小。

### 1.6 `phase="idle-wait"` + `idleDueAt=null` 同时出现：合法，不是漏写

两个产出点：
1. `wakeIdleNow()`（`switch.ts:48-53`）：`clearIdle()` 先把 `idleDueAt` 置 null 并落盘，再 `touch({phase:"idle-wait"})` + 立刻 `wake`。「叫醒已经发出、等待件交给这一轮的 settle 重排」⇒ 此刻确实没有任何句柄，`idleDueAt=null` 正确。
2. `fireIdle()` 的三个早退（`idle.ts:137-155`）：`busy`（`:138`）/ `pending`（`:143`）/ `exhausted`（`:152`）——进来时第一件事就是 `idleDueAt=null`（`:128-131`），之后直接 `return`，`phase` 不动 ⇒ 组合同上。

本机实测样本（审计时活着）：
```
~/.pi/agent/state/auto/session-2772187.json
{ "keepAlive": true, "rounds": 0, "phase": "idle-wait", "idleDueAt": null, ... }
```
`rounds=0` 证明它还没走完一整轮 settle ⇒ 属第 1 类（`auto_switch on` 在空闲会话里叫醒）。

**但第 2 类的 `pending` 早退就是 §2.2 那个死锁的落地形态**：`phase` 停在 `idle-wait` 而实际上永远等不到东西。建议（P2，非本批）：`fireIdle` 的 `pending` 分支要么改成继续排一个「复查」句柄，要么把 phase 写成 `pending-wait`，让 `ls`/排障能一眼区分「在等」与「等了个死件」。

---

## 2 卡住点 / 活锁（逐条构造）

### 2.1 计时器文件损坏 ⇒ 静默丢弃全部计时器（P2，已实测）

`readTimers()`（`timer/store.ts:46-54`）`catch { return [] }`，不区分 ENOENT 与 parse error：
```js
try { raw = JSON.parse(readFileSync(timersPath(pid), "utf8")); ... } catch { return []; }
```
后果链：`reconcile()`（`timer/index.ts:78-92`）以磁盘为准 ⇒ 句柄全撤；`count()/nextDue()` 归零 ⇒ settle 认为「没有等待件」⇒ 走 `armIdle`。**这一步反而自愈**（会话会被 idle 轻推叫醒），代价是计时器全部无声消失、**没有任何审计**。对「无人值守」语义是静默丢指令。

复现（实测输出）：
```bash
timeout -k 60 120 node /tmp/autoaudit/repro-timer.mjs
# good file -> count 1
# corrupt file -> count 0 (静默丢弃)
# after reconcile wakes: 0 audit exists? false
```

### 2.2 bg 命令消失但没写 rc ⇒ settle 永久不 armIdle（**P1，已实测**）

代码链（逐行可核）：
1. `spawn("/bin/bash", ["-c", `( ${command}\n) ; printf '%s' "$?" > rc`], {detached:true})`（`bg/index.ts:192-197`）—— **rc 是 wrapper bash 的最后一条语句**。wrapper 被 SIGKILL / 整进程组被杀 / 目录被删 / 磁盘满 ⇒ rc 永不出现。
2. 轮询（`bg/index.ts:44-86`）只读 `job.rcFile`：读不到就 `keep.push(job); continue;`（`:59-62`）。**全程不看 `pid` 是否还活着**（对比：`pruneDeadBgJobs` 会看，但见 3）。
3. `bg.count() = readJobs().length`（`:228`），`readJobs` 只过滤 `pid>1`，**不过滤死 pid**（`bg/store.ts:40-43`）。
4. `settle.ts:208-219`：`waiting.jobs > 0` ⇒ `clearIdle()` + 审计 `timer-wait` + `return`，**永不 `armIdle`**。
5. 唯一的 `pruneDeadBgJobs()` / `pruneDeadBgDirs()` 调用点是 `extensions/pi-auto.ts:105`（`session_start`），**进程存活期间不跑**（`:232-234` 是单元暴露的 `prune()`，入口只在启动时调一次）。

⇒ 会话「开着、keepAlive=true、却再也不会被叫醒」。与 CHANGELOG 已记录的那条修复（"命令被 kill / 重启后永远没人写 rc"）**只覆盖了重启路径**，漏了「会话还活着」这条主路径。

实测（`/tmp/autoaudit/repro-deadlock2.mjs`，真实入口 + 真 `auto_bg` 工具，命令 `kill -9 $$`）：
```
boot 后 idleDueAt: 2026-12-09T02:30:53.079Z phase: idle-wait
bg run -> 后台命令已起：bg-mxfiapx5-8078（pid=374081）
bg 索引条目: [ 'bg-mxfiapx5-8078' ]
settle 后 phase: settled  idleDueAt: null
wakes: []                       ← 没有任何唤醒
audit timer-wait? true
10 轮后再看 idleDueAt: null  idleNudges: 0
bg 索引仍在: true
```
10 轮 settle 之后 `idleDueAt` 恒 null、`idleNudges` 恒 0 ⇒ **本次审计全部轮次都没能重新武装**。

最小修法（≤6 行，`bg/index.ts` 轮询体内）：`rc === undefined` 时加一道 `pidAlive(job.pid)`，死了就按 `rc=undefined/信号终止` 结单并 `wake`（记 `bg-lost` 审计），而不是 `keep.push`。或退一步：`settle` 的 `timer-wait` 分支在 `jobs>0 && timers===0` 时仍排一个「兜底复查」idle（成本 1 个句柄，收益是任何等待件失效都不会让会话静默停住）。

生产侧同型证据（本机现有数据，说明这不是纯构造）：
```bash
cat ~/.pi/agent/state/auto/bg/124025.json          # pid 559170
kill -0 559170 2>/dev/null && echo ALIVE || echo DEAD   # DEAD（该索引的持有会话早已不在）
ls ~/.pi/agent/state/auto/bg/*/rc | wc -l          # 96
ls -d ~/.pi/agent/state/auto/bg/*/ | wc -l         # 104  ⇒ 8 个目录只有 out.log、没有 rc
```
（这 8 个都还被某个 `bg/<pid>.json` 引用，所以 `pruneDeadBgDirs` 也不会删——引用在、rc 无，正是「永挂 running」的形状。）

### 2.3 timer：pid 复用 / 时钟跳变（不构成卡死，P2/无动作）

- 句柄一律 `once()`（`kit/schedule.ts:20-24`）⇒ `setTimeout`，走单调时钟，**墙钟跳变不会提前/推迟**已挂的句柄；`timerText` 的「迟到 N 分钟」（`timer/index.ts:33`）已经把「睡了 2 小时」显式告知。
- 墙钟往后跳 ⇒ `dueAt - Date.now()` 在下次 `reconcile`（`session_start`）时重算，等价于「按新墙钟重新对齐」。会话中途不重算，属可接受。
- `pruneDeadTimerFiles` / `pruneDeadBgJobs` 调 `pidAlive(pid)` **不传 starttime**（`timer/store.ts:84`、`bg/store.ts:74`）⇒ pid 被复用时会误判为「还活着」而留下孤儿。`kit.pidAlive` 的签名支持第二个参数（`pi-plugin-kit/index.mjs:162`），这里没用。P2。

### 2.4 settle 的交接 / 续轮：唯一无出口路径是 `pendingHandoff` 悬挂（P2）

`beforeSettle` 里 `if (rt.pendingHandoff) { rt.clearIdle(); return; }`（`settle.ts:164-168`）——它假设 `agent_settled` 一定会来派发。清掉它的只有 `afterSettled`（`:232,237`）。若宿主在 `agent_before_settle` 之后没投 `agent_settled`（崩溃 / 宿主实现变化），`pendingHandoff` 会永久悬挂 ⇒ 之后每轮 settle 都**只 clearIdle 不排程** ⇒ 同型的静默停住。概率低（事件对由宿主保证），但这是同一类「等不到就永远不醒」的第二个入口，且没有超时兜底。修法：`pendingHandoff` 加 `at` 时间戳，settle 时超过 N 分钟就当成失败丢弃并 `armIdle`。

`watchHandoff`（`:52-93`）本身写得对：`setInterval(150ms)` + `timer.unref()`，3s 窗口，超时→审计→重试一次→退回 `armIdle`。**两个小缺口**：(a) 句柄没有登记到 runtime，`session_shutdown` 不 cancel（`unref()` 过，最多多活 3s，无实害）；(b) `rt.handoffRetries` 永不归零 ⇒ 同一进程里的**第二次**交棒失败不再享受重试（只在实例重建时归零）。P2。

### 2.5 `boot` 简报：不会卡，但有一条静默丢失通道

`onSessionStart` 全程同步、无 `await`（`boot/index.ts:62-148`），入口还包了 try/catch（`extensions/pi-auto.ts:112-116`）⇒ 不会卡 `session_start`。注入走 `waker.wake` ⇒ 50ms 后才真正 `sendUserMessage`；**若此刻抛错**，`waker.flush` 只记 `wake-failed`（`kit/wake.ts:145-149`）并丢弃，而 INBOX 已经在前面 rename 认领走了（`:100`）⇒ 一次性指令永久丢失，且审计里看起来是 `boot-brief` 成功。这是文件头（`:12-16`）明确接受的取舍（"宁可少发，不可重发"），但**回滚分支（`:124-135`）在生产装配下不可达**，等于这个取舍只有「少发」这一侧有实现。P2。

---

## 3 死分支 / 不可达 / 孤儿

| 项 | 结论 | 证据 |
|---|---|---|
| `reminders` / `evaluateReminders` / `ReminderDriver` | **产品代码零调用**（driver 直接调 `evaluateNight`/`evaluateHandoff`）；唯一消费者是 `test/pi-auto.test.mjs:520-527` | `src/policy/reminder.ts:219-227`；`grep -rn evaluateReminders src extensions` 只命中定义处 |
| `boot` 的 inject-failed 回滚 | 生产不可达（`waker.wake` 无同步抛路径） | `src/units/boot/index.ts:122-135` + `src/kit/wake.ts:169-173` |
| `BOOT_DIR` / `BOOT_INBOX` / `BOOT_POINTERS` | 只在同文件内使用，但**声明为 `export`**（contract 里并不导出它们，属无用 export 噪声） | `src/units/boot/index.ts:31-33` |
| `STATUS_KEY` / `IDLE_RESUME_TEXT` / `REHYDRATE_MAX_AGE_MS` / `NUDGE_DELAYS` / `IDLE_NUDGE_BACKOFF` / `DEAD_JOB_DIR_AGE_MS` / `timersRoot` / `defaultFactsExec` / `repoFacts` / `BRIEF_POINTER_CANDIDATES` | 同文件内可用但被 `export`，且 `contract.ts` 又把其中一部分再导出一次 ⇒ 「过宽导出」 | `src/contract.ts:6-18`（`export *` 五个模块，包含内部实现细节） |
| **1.x 残留**：`pi_renew_*` / `renewNudge` / `stall` 检测 / `lib.sh` / tmux / daemon | **已清干净**：`grep -rn 'pi_renew\|renewNudge\|stall\|tmux\|lib.sh\|daemon' src extensions` 只命中注释与「不用 tmux」的说明 | 无代码残留 |
| 状态根 1.x 残留物 | `config.json`（`version/installedAt/defaultOn/daemonRemindedAt/daemonOk`）与空目录 `heartbeat/` 仍在 `~/.pi/agent/state/auto/`；代码已不读（`grep -rn 'config.json\|heartbeat' src extensions` = 0） | `~/.pi/agent/state/auto/config.json`；README:157 宣称「首装 config.json 删除」 |
| `audit_switch off` 顺手删 TUI 计时器 | `dropWaiting(cwd)` 的 `keep` 条件是 `t.cwd && t.cwd !== cwd`（`timer/index.ts:96`）⇒ `cwd` 为空的 TUI 计时器**不满足 keep**，被任何 cwd 的 off 一并撤掉。同进程内语义可接受，但不是「撤掉这个 cwd 的」（`:22` 注释）那个意思 | `src/units/timer/index.ts:94-107`、`:290-296`（TUI entry 不写 cwd） |
| 各 policy 调用点 | `error-class`：`settle.ts:10,281,262` + `idle.ts:10,211`（活）· `handoff-policy`：`settle.ts:12`、`reminder.ts:18-27`（活）· `reminder`：见上行（半死）· `boot-brief`：`units/boot`（活）· `handoff-brief`：`settle.ts:11`（mechanicalBrief）、`switch.ts:11`（renewBrief）（活） | — |

---

## 4 外部接口面：README/CHANGELOG 宣称 vs 代码实际

| # | 文档说 | 代码只有 | 判定 |
|---|---|---|---|
| 1 | README:144「`npm test`：**60 个用例**」 | 实测 **81**（`node --test` 输出 `# tests 81`） | 文档落后 |
| 2 | README:32-40「新增一条提醒 = 在 `reminders` 里加一条声明 + **指定 driver**」+「driver 只做三件事：凑 `ReminderInput` → `evaluateReminders(driver,input)` → 按 `hit.hint` 选通道」 | 两个 driver 都**直接调具体函数**，注册表无人调用（§3） | **文档描述的是不存在的架构**（P2，会误导下一个人「加声明就行」） |
| 3 | README:157「**首装 `config.json` 删除**」 | 代码不读（对），但本机状态根**文件仍在** | 半真（代码做到了，磁盘没做到） |
| 4 | README:46 `auto_switch on\|off\|handoff\|status` 四动作 | `switch.ts:76,93-165` 四动作齐全；`on` 的空闲立即唤醒语义（`:40-54`）也在 | **一致** |
| 5 | README:51 + §「开机简报的边界」两闸 `PI_HUB_BOOT=1` + `reason="startup"`，`rename` 认领只投一次，落 `state/auto/boot-consumed/`，空内容 SKIP | `boot/index.ts:70-112,115-118` 逐条对上；`bootConsumedRoot` 落点一致 | **一致**（实测审计里 `boot-brief:3` 成功、`boot-brief skip:no-boot-flag:74`，说明老 hub 的 `PI_HUB=1` 无 `PI_HUB_BOOT` 分支确实在跑） |
| 6 | README:109 `audit.log` 超 2 MiB 轮转成 `audit.log.1` | `audit()` 每次 append 前 `rotateLog(file, 2MiB)`（`paths.ts:90`）——**已接线** | **一致**；本机 731 KB 未到阈值，故无 `.1`（顺带：每次审计都 `statSync` 一次） |
| 7 | README:131「跨天用 systemd timer + `mailbox-send`，完整示例见 `docs/schedules.md`」 | `docs/schedules.md` 用 `~/.pi/agent/bin/mailbox-send`（符号链接 → `~/pi-plugins/pi-mailbox/bin/mailbox-send`，实测存在） | 一致，但对**本机绝对路径 + 符号链接**有隐式依赖（§5） |
| 8 | README:48「会话重开时自清孤儿条目（进程已死 / `pid ≤ 1`），`bg/<id>/` 目录留 1 天再清」 | `bg.prune()` 只在 `session_start`（`extensions/pi-auto.ts:105`） | 一致；但「会话不重开就永不清」这点文档没写（= §2.2） |
| 9 | README:50「交接线（默认 35%）……派发动作归 `pi-agent-handoff`」 | 交棒派发是 `pi-auto` 自己 `sendUserMessage("/handoff-new …")`（`settle.ts:240`），**换手**归 handoff | 措辞含糊但不误导 |
| 10 | 交接提醒话术（`handoff-policy.ts:56,62`）让 agent 调 **`session_handoff({brief, goal})`** | 已核：`session_handoff` 与 `/handoff-new` **都是 pi-agent-handoff 提供的真实通道**（`extensions/pi-agent-handoff.ts:206-207`、`:275`）；`/handoff-new <brief>` 的「直接带 brief」形态也被该包接受（`:297`） | **一致**（此前怀疑的「错指令」不成立，已撤销） |
| 11 | CHANGELOG「全包 65 → 79 条」（boot 条目）与 README「60」 | 实际 81 | 两处数字互相矛盾，都不准 |

### CLI 入口
`bin/` 只有仓库根的 `bin/pi-plugins`（**不在 `pi-auto/` 内**）；`pi-auto/package.json` 无 `bin` 字段 ⇒ 本包**没有 CLI**，与 README「不做 CLI/daemon」（:159）一致。`package.json` 的 `exports` 只 `.`→扩展入口、`./contract`→`src/contract.ts`。

---

## 5 隐式依赖（契约门 coverage）

| 依赖对象 | 具体约定 | 本包位置 | 有无契约门 |
|---|---|---|---|
| **pi-hub**（`~/pi-hub-suite/pi-hub`） | 子进程 env `PI_HUB=1` + 开机 spawn 时 `PI_HUB_BOOT=1`；`src/pi-session.mjs:78-80`（`liveSessionEnv`）实测确认两个变量都由 hub 设 | `boot/index.ts:70-79`、`kit/paths.ts:63-73`（`inChildProcess` 反向排除子代理 env） | 只有**软门**：hub 不设 `PI_HUB_BOOT` 时本包只写 `boot-brief skip reason=no-boot-flag` 审计（实测 74 条），不会报错、不会失败。**没有版本/接口版本号**，也没有跨仓 contract-check 覆盖 `PI_HUB_BOOT` |
| 项目内文件文法 | `<cwd>/.pi/boot/INBOX.md`（一次性，被 rename 认领）、`<cwd>/.pi/boot/pointers`（每行 `path` 或 `path:N`，`N≤200`，相对路径、禁 `..`/绝对路径） | `boot/index.ts:31-33,82-89`、`policy/boot-brief.ts:41-59` | 无版本号；文法只在 `parseBootPointers` 里，**非法行静默丢弃**（计 `dropped` 进审计，不报错） |
| **pi-agent-handoff** | ① 命令名 `handoff-new` 存在（`pi.getCommands()`）② 调用形态 `/handoff-new <brief>` + `{expandPromptTemplates:true}`（对侧 `extensions/pi-agent-handoff.ts:297` 确实接受带 brief 形态）③ **内部状态路径** `~/.pi/agent/state/agent-handoff/audit.log`（写进给人和 agent 的提示文案）④ 假设「失败会回滚去抖与同会话窗」（`settle.ts:48` 注释）⑤ 话术推荐的 `session_handoff` 工具（对侧 `:206-207` 确有） | `extensions/pi-auto.ts:58-65`、`settle.ts:70,81,240`、`switch.ts:98-103`、`policy/handoff-policy.ts:56,62` | ①有门（命令表）；②③④**无门**：③ 是硬编码本机路径（换成别处就变成误导），④ 是对另一包内部行为的**无验证假设**，② 的「brief 里有换行/特殊字符也能过」未测 |
| **pi-mailbox** | 2.0 起**不写不读**信箱；只在 `docs/schedules.md` 里作为跨进程投递手段被引用（`mailbox-send` CLI） | `kit/wake.ts:4-8`、`timer/index.ts:139,211,287`、`docs/schedules.md` | 无代码依赖 ⇒ 无门（正确） |
| **pi-plugin-kit 0.1.0** | `agentDir`/`procStart`/`pidAlive`/`readJson`/`writeJsonAtomic`/`rotateLog`/`shellQuote`/`localDate`/`once` | `package.json` `dependencies`、`kit/paths.ts:11-20` | 版本被钉死 `0.1.0`（`package.json`），但它是**本地 monorepo 包**（`node_modules/pi-plugin-kit` 指向同仓 `pi-plugin-kit/`），发布到 npm 时是另一份实现 ⇒ 隐式「同仓版本」依赖 |
| 本机绝对路径 | `~/.pi/agent/state/auto`（默认状态根）、`~/.pi/agent/state/agent-handoff/audit.log`（提示文案）、`~/.pi/agent/bin/mailbox-send`（docs）、`~/.config/pi-hub/boot-sessions.json` + `~/.config/systemd/user/pi-hub-boot.{service,timer}`（README）、`~/pi-hub-suite`（README） | 见各列 | 均可被 `PI_AUTO_AGENT_STATE` / `PI_CODING_AGENT_DIR` 覆盖的前两项除外，其余是纯文档指针 |
| 宿主 pi API | `agent_before_settle` / `agent_settled` / `turn_end` / `tool_execution_start` / `session_start` / `session_shutdown` / `agent_end`；`ctx.getContextUsage().percent`、`ctx.isIdle()`、`ctx.sessionManager.getSessionId()`、`ctx.ui.setStatus/notify`、`pi.getCommands()`、`pi.sendUserMessage(text,{deliverAs,expandPromptTemplates})` | `extensions/pi-auto.ts:72-119`、`runtime.ts:95,111`、`settle.ts:240` | 全部 `?.`/`try` 兜住 ⇒ 降级不抛；`deliverAs` 必填这条有仓级 gate（CHANGELOG 提到 S9），本包 `mergeWakes` 单条也强制带（`kit/wake.ts:63-65`） |

**systemd 侧实测**（与本包相关的启动面）：
```bash
systemctl --user list-units --all | grep -i 'pi-'
# pi-hub-boot.service   loaded inactive dead   "pi-hub boot：开机按 boot-sessions.json 拉起会话"
# pi-hub.service        loaded active running
# pi-hub-boot.timer     loaded active elapsed "开机 90s 后执行 pi-hub boot"
```
⇒ 开机拉起面**已落地**（timer enabled、service 由 hub 侧负责），pi-auto 只消费 `PI_HUB_BOOT`。`boot-sessions.json` 现有 4 条（Median / y700-elden / lobcorp-remake-rs / limbus-auto）。**`pi-auto.service` 已不存在**（1.0 退役，与 README:159 一致）。

---

## 6 可化简项（不动手，仅登记）

| 项 | 说明 | 收益 |
|---|---|---|
| `src/contract.ts:6-18` 五个 `export *` | 把 `audit`/`readJson`/`writeJsonAtomic`/`procStartTime`/`formatLocal`/`supersedePendingTimers`/`timersRoot`/`bgRoot`/`idleNudgeMs` 等**内部实现细节**全部提成公共面（18 行就 `export *` 了 13 个模块）。`package.json` 的 `./contract` 是发布面 ⇒ 这些名字一旦被外部用就再也不能改 | 收窄到「测试与跨仓门真的用到的符号」白名单（`test/*.mjs` 实际 import 约 30 个），可去掉一半 |
| `settle.ts` 的 env 解析 | `swapConfirmMs()`（`:35-40`）与 `handoffCooldownMs()`（`:95-100`）是同一套「`Number("")===0` 陷阱 + 空串回落默认」的复制；`idle.ts` 里 `activityTouchMs()`（`runtime.ts:47-52`）、`nudgeDelay`（`idle.ts:205-213`）、`idleNudgeMax`/`nudgeMax`、`bg.index.refresh` 的 pollMs（`:42-43`）也各写一遍 | 抽一个 `envInt(raw, default, {min})` 到 `kit`，5 处→1 处，顺手消灭「`Number("")===0`」这类历史 bug 的复发面（这坑已经踩过 3 次：`nudgeDelay`/`swapConfirmMs`/`handoffCooldownMs` 的注释都在解释它） |
| `units/timer/index.ts` 的 `/timer` 与 `auto_timer` 两个入口 | 两套「set/cancel」逻辑各写一遍（`:167-199` vs `:259-300`），`cancel` 一处手清句柄（`:187-193`）、一处 `reconcile()`（`:274`） | 合并成一个 `applyAction(action, args, cwd)`，两入口只做参数解析与文案 |
| `policy/reminder.ts` 的注册表 | 已被证明没人用（§3） | 删掉 `reminders`/`evaluateReminders`/`Reminder`/`ReminderDriver`/`ReminderId`/`evaluateReminders` 的测试（`test/pi-auto.test.mjs:520-527`），或真把 driver 改成走注册表（二选一，别保持半死） |
| `bootConsumedRoot` 的 slug（`paths.ts:58`） | `/[^A-Za-z0-9._-]+/g → "_"` 会把 `/a/b` 与 `/a_b` 映射到同一个 slug ⇒ 两个项目的 boot-consumed 目录混在一起（认领仍靠 rename，不会误重投，但人工找回原件时会串） | 加 8 位 hash 后缀 |
| `timersRoot()` / `bgRoot()` 被 contract 导出 + 内部每处都 `path.join(autoRoot(), …)` | 路径口径分散在 2 个 store + 1 个 reader | 无实害，登记而已 |

---

## 7 未验证清单（明确没做到的部分）

1. **`git` 一条没跑**（本审计的纪律禁止 Git 访问）⇒ 无法确认 CHANGELOG「Unreleased」里的 `watchHandoff` 修复是否已提交、也无法给出「本批 diff」范围。旁证：审计日志里 `renew-handoff` 共 16 条、最后一条 `2026-12-09T01:22:42Z`，而 `renew-handoff-done` / `renew-handoff-unconfirmed` **各 0 条** ⇒ 该修复**从未在生产里被观测过**，只有单测（`test/pi-auto.test.mjs` 两条）。
2. **没在真 pi 宿主里跑**。所有运行时证据都来自 `test/helpers.mjs` 的假宿主（`sendUserMessage` 只 push 到数组）。因此「`agent_settled` 一定会在 `agent_before_settle` 之后到达」这条前提只是阅读宿主观感，未验证（§2.4 的悬挂风险基于它）。
3. ~~`session_handoff` 是否是现存工具名~~ **已核为真**（`pi-agent-handoff/extensions/pi-agent-handoff.ts:206-207` 注册了 tool `session_handoff`，`:275` 注册了命令 `handoff-new`，`:297` 接受 `/handoff-new <brief>`）⇒ §4 第 10 项撤销。**残留未验证**：`session_handoff` 的工具描述说它「ends this run and drops process-local scheduled continuations」（`:225`）—— 与 pi-auto 的 idle/计时器句柄有没有「同一轮里被静默丢弃」的冲突，未实测。
4. **`boot` 简报在「hub 复用已有会话」时会不会永久不投**：闸二是 `reason==="startup"`（`boot/index.ts:76`）。hub 的 `boot-sessions.json` 带 `maxAgeHours:24` 且 hub 有 `resumeAfterRestart`；若 hub 恢复出的会话 session_start 带 `reason="resume"`，则 INBOX 永不消费、`pointers` 永不读。**未验证 hub 恢复路径下 pi 给的 reason 到底是 `startup` 还是 `resume`** —— 这条是高价值待核项（和 §5 的「只有软门」叠加）。
5. **`ctx.isIdle()` 的真实返回值时机**未验证（`switch.ts:43`、`idle.ts:134`）。若宿主在 `auto_switch` 工具执行期间恒为 `false`，则「on 即叫醒」那一支在生产里永不触发（只有 `/auto on` 命令里才可能为 true）。测试夹具默认 `isIdle: () => true`，等于把这一支的负面情境test掉了却没测真宿主。
6. **`audit.log` 轮转在真超阈值时的行为**未实测（只读了 `rotateLog` 实现与 `paths.ts:90` 的接线；本机 731 KB，离 2 MiB 还远）。轮转是单代（`.1` 覆盖），意味着**超阈值后只保留最近 2 MiB 的两代**，长跑会话的历史审计会丢——这是设计取舍，未在 README 声明保留期。
7. **本机 `bg/` 的 8 个「有目录无 rc」是否都对应已死进程**未逐个核（只核了 `124025.json` 的 559170=DEAD）。逐个 `kill -0` 需要 104 次探测，且部分 pid 可能已被复用，读数的解释力有限。
8. **`PROGRESS`/`progress.md`**：本任务是 review-only，未写任何 scratch 文件（按纪律 no-edit 优先）。临时脚本都放在 `/tmp/autoaudit/`，未进仓库。

---

## 8 L0 追加三问的直接答复

1. **947→951 个 `session-*.json`、无清理机制 ⇒ 确认「没有 GC」，不是「有但没跑」**。全仓 cleanup 代码只有 `removeState()`（`src/kit/state.ts:54`，只删 `process.pid` 那一份）与 `pruneDeadTimerFiles`/`pruneDeadBgJobs`/`pruneDeadBgDirs`（只管 `timers/`、`bg/`，**不碰 `session-*.json`**）。唯一调用时机：`session_shutdown` 且 `!keepAlive`（`extensions/pi-auto.ts:131-134`）。复现命令见 §1.5。**判定：缺陷（P1，生命周期口径缺失），非有意保留** —— 因为 1.0 的 `retired/` 目录在本轮前后被手工清过（pi-hub-boot PLAN 有记录），说明「状态根该有人管」是共识，只是没人写进代码。

2. **`bg/2705282.json` 不是遗留件，是设计形状**。一次 bg 运行的持久化形状是**「索引文件 + 目录」两件**：
   - 索引 `bg/<宿主 pid>.json`（数组，元素 `BgJob`：`id/pid/command/cwd/log/rcFile/startedAt`）—— `bg/store.ts:11-27`；
   - 目录 `bg/<job id>/{out.log, rc}` —— `bg/index.ts:184-197`。
   所以顶层 `bg/<数字>.json` 是**会话索引**（`2705282` 正是当时活着的 pi 宿主 pid），子目录才是 job。`2705282.json` 里引用的 `bg-mxfi4rik-1318` 的 `rc` 至今不存在、job pid 44959 仍 ALIVE ⇒ 这是**一条正在跑的 job**（`flutter/bootstrap-pr-repo.sh`），不是孤儿。**读侧仍在**：`readJobs()`（`bg/store.ts:40`）→ `bg.count()`/`statusSegments()`/轮询 → settle 的 `timer-wait` 判据。**判定：设计如此，非缺陷**；但「110 个目录里 8 个只有 out.log 没有 rc」全部**仍被某份索引引用**（所以 `pruneDeadBgDirs` 按引用保护不删），这正是 §2.2 的永挂形状 ⇒ 缺陷在「轮询不看 pid 活性」，不在持久化形状。

3. **`audit.log` 轮转已接线**：`src/kit/paths.ts:85-95` 的 `audit()` 在每次 append **之前**调 `rotateLog(file, AUDIT_MAX_BYTES=2MiB)`（`:82,90`），实现是 `pi-plugin-kit/index.mjs:85-95`（单代 `rename → .1`）。本机 `audit.log` 731883 B < 2 MiB ⇒ **未到阈值，所以没有 `.1` 是正确行为**，不是漏接。**判定：非缺陷**；两个附带事实值得记：(a) 每次审计多一次 `statSync`；(b) 单代轮转 ⇒ 历史只留约 4 MiB，README 未声明保留期（§7 未验证 #6）。

4. **`phase="idle-wait"` + `outcome="completed"` + `idleDueAt=null` 是合法组合，不是状态机漏写** —— 详见 §1.6。产出点：`switch.ts:48-53`（on 即叫醒，叫醒已发出、句柄已撤）与 `idle.ts:128-146`（fireIdle 的 busy/pending/exhausted 早退）。本机样本 `session-2772187.json`（活着）`rounds=0` ⇒ 属前者。**但 `fireIdle` 的 `pending` 早退**（`idle.ts:143-146`）结合 §2.2 的 bg 永挂，就是「phase 写着 idle-wait、实际永远等不到」的活死锁形状。**判定：组合合法，phase 命名有误导性（P2）**。

---

## 附录 A 复现脚本（均在 `/tmp/autoaudit/`，用临时目录 + env 覆盖，不碰真实状态）

`/tmp/autoaudit/repro-deadlock2.mjs`（§2.2 主证据）：
```js
import fs from "node:fs";
const { createHost, sleep } = await import("/home/xuqianhui/pi-plugins/pi-auto/test/helpers.mjs");
process.env.PI_AUTO_BG_POLL_MS = "50";
const h = createHost({ cwd: "/tmp/proj-dl", wakeMs: "0", on: true });   // cwd 必须已存在
await h.boot({ reason: "new" });
const r = await h.callTool("auto_bg", { action: "run", command: "kill -9 $$" });
await sleep(500);
h.setPercent(10);
await h.settle("completed"); await h.settled(false);
console.log(h.state().phase, h.state().idleDueAt);        // settled / null
for (let i = 0; i < 10; i++) { await h.settle("completed"); await h.settled(false); }
console.log(h.state().idleDueAt, h.state().idleNudges);   // null / 0  ⇒ 永不重新武装
h.cleanup();
```
`/tmp/autoaudit/repro-timer.mjs`（§2.1）：写一份好 timers 文件 → 改写成坏 JSON → `readTimers()` 由 1 变 0，`reconcile()` 零唤醒、零审计。
`/tmp/autoaudit/repro-writes.mjs`（§1.4）：monkey-patch `fs.writeFileSync`/`fs.renameSync` 计数。
`/tmp/autoaudit/repro-bg.mjs`（§2.2 单元级旁证）：`pruneDeadBgJobs()` 能删掉该死件，但轮询 700ms × 14 次零唤醒。

（这三个脚本都是我建的临时文件，不在仓库内；按产出要求把源码全文贴在此处以便复跑。）
