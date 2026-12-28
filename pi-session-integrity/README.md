# pi-session-integrity

**会话「多进程同写」风险守卫**：平时什么都不复制、不持锁、不拦输入；**只有检测到同一份会话文件
可能被两个进程同时追加时**，才告警一次、留一份分歧点快照，并拒绝「切进别人正在写的会话」。

```bash
pi install npm:pi-session-integrity    # 不走 npm 的本地检出也可以从 ~/.pi/agent/settings.json 的 packages 加载
```

## 0.6.0：打开 ≠ 写者（指针 `mode` 两态 + 何时从 viewer 升 owner）

**打开会话不是写者**。0.6.0 给主人指针 `owners/<key>.owner.json` 加了 `mode` 字段：
`"viewer"`（打开会话、还没写）| `"owner"`（真写者）；其余字段（pid / starttime / token / cwd /
心跳时间）与 TTL（45 s）/ 心跳（15 s）**完全不变**。

| 时刻 | 指针变成什么 |
|---|---|
| `session_start`（打开 / `/resume` / 切会话） | 以 `mode:"viewer"` **建或刷新**同一份指针（已有活主不是自己 ⇒ 不覆盖，只登记 follower claim；指针是本进程自己的 ⇒ 只刷心跳，`mode`/`token` 照旧 —— 已升 owner 的**不降回** viewer，否则同进程 `/resume` 同文件会出现「进程在写、指针说 viewer」） |
| 首次 `agent_start`（用户真的发了话，回合开始） | 才把**同一文件、同一路径**升为 `mode:"owner"`（token 校验 + 原子写）；指针是**别的活进程的 viewer**（它只是打开看了一眼）⇒ 直接接管（换新 token + 升 owner）；指针是活 `owner` ⇒ 抢不到，退「正在写的跟随者」 |
| 首次显式写命令（`/session-integrity-fork`） | 同样先升为 owner 再动手 |
| 修尾（唯一会改写会话文件的后台操作） | 需要截掉上次进程留下的半行时，先升为 owner 再截 |
| `session_shutdown` | 指针是自己的且 `mode=viewer` ⇒ 删掉指针（没占写者位）；`mode=owner` ⇒ 现有 `releaseOwner` 让位语义不变 |

**为什么 viewer 也写指针（而不是只写 claim）**：外部 hub 读 `owners/<key>` 判断「这个会话有没有活进程」。
看到 no-pointer 会再 spawn 一个 pi 写同一份 jsonl（双写）；viewer 指针让 hub 看得见人 —— 新版 hub 读到
`mode=viewer` 就不 spawn（走 peek），老 hub 只校验 pid 是正整数、会把 viewer 当活 owner ⇒ attach 只读跟随，
**也不会 spawn**（可接受的退化）。

**写者判据以指针 `mode` 为准**：`claimIsWriter()` 不把 viewer 算写者（写者只有 `session` /
`follower-writing`；guard 的 claim `mode` 跟指针态一致）。`readOwner()` 返回带 `mode` 的对象（向后兼容），
`readOwnerMode()` 只返回 `"owner"` | `"viewer"` | `null`。

**活 viewer 可被首写接管（Q2「发送即接管」）**：另一个进程只是打开看了会话（活 `mode:"viewer"` 指针）、
而你这边真的要写时，`tryClaimOwner` 允许接管：**同一份指针、换成新 token、升为 `mode:"owner"`**，返回
`{ok:true, adopted:true, tookOverViewer:true}`（可审计）。为什么必须能抢：它没在写；你若退成 follower 仍会
写同一份 jsonl ⇒ 两个进程同时追加（正是本包要防的双写）。抢完原 viewer 下一拍 `refreshOwner` 失败 ⇒
它按原角色重建失败（指针已被活 owner 持有）⇒ 降 follower 并只提示一次，**不再自称持针者**；它要写只能
重新裁定（抢不到就是「正在写的跟随者」+ 告警）。**活 `mode:"owner"` 永不被接管**（只能 follower），
`escape` 语义不变。

**指针变更是 lock 互斥，不是「写完回读」的假 CAS**：首次认领 / 接管活 viewer / 刷新已有指针（含
`ensureViewerPointer` 对已存在指针的写路径）都在 **`owners/<key>.lock/` 目录**里做 —— `mkdir` 是原子的，
同一时刻只有一个进程建得出来；锁内完成 read → 判定 → write → 回读。因此两个进程**几乎同时**首写同一个
viewer 时，只有一个返回 `{ok:true}` 并写成 owner，另一个拿到 `{ok:false, reason:"owned-by-live-process"}`
（退 follower）。

- **路径**：`<stateRoot>/owners/<sessionKey>.lock/`（与 `owners/<key>.owner.json` 同目录，内含
  `holder.json` 记 pid/starttime）。只用 Node 内置 `fs`，零新依赖；`CORE_API_VERSION` 与 `claim.mjs`
  的写者判据都不动。
- **持有上限**：等待方最多等 **2 s**（`OWNER_LOCK_TIMEOUT_MS`）。等不到就**放弃**，返回
  `{ok:false, reason:"owner-lock-busy"}` ⇒ 调用方按既有规则退 follower，下一拍心跳再判；**不阻塞心跳**
  （心跳线程永不在锁上停超过 2 s）。临界区本身只有几次 fs 调用，正常在毫秒级。
- **死锁残骸不会永久阻塞**：判死锁 = 目录 mtime + `holder.json` 的 pid/starttime。持有者 pid 已不在 ⇒
  立即强夺；pid 还活着但锁龄超过 **5 s**（`OWNER_LOCK_STALE_MS`，只可能是进程被挂起/在锁内崩溃的残骸）
  ⇒ 也强夺。强夺先 `rename` 锁目录到唯一墓地再删（rename 原子 ⇒ 多个抢锁者只有一个成功，不会误删别人刚建的新锁），
  并往 **`owners/lock-steals.log`** 追加一行审计（时间、锁路径、强夺原因 `dead-pid`/`age`、锁龄、原持有者 pid、
  执行强夺的 pid）。
- **残留口径（诚实说清）**：锁只覆盖**同一 `agentDir` 下本机进程**的指针仲裁；`refreshOwner`（只刷自己那份的
  心跳）与 `releaseOwner` 仍是 token 校验的 read→write/unlink，不在锁内 —— 它们在毫秒级窗口里被接管可能写回/
  删掉新指针，下一拍按角色重建、一拍内收敛（期间旧指针持有者只是 viewer 或已丢针，不会造成两个写者）。
  锁的原子性依赖底层 `mkdir`（本地 FS 与主流 NFS 语义；其它共享 FS 未验）。

**心跳也负责重建**：自己以为持针（`amOwner`/`amViewer`）但心跳发现指针不存在/不是自己 ⇒ 按原角色重试一次
（viewer 重建 `mode:"viewer"`；owner 重试 `tryClaimOwner`，死指针可拿回）。重建失败才降 follower，
且提示只弹一次。这条是为 D2 兜底：指针被外部删掉后若本进程不重建，hub 会看到 no-pointer 再 spawn 一个 pi。

**降 follower 后不永久放弃**：接管者可能只是短暂持针（它收工时 `releaseOwner` 把指针删掉）。已降 follower
的进程**每 4 拍心跳**（默认 15 s/拍 ⇒ 约 1 min）看一眼指针：不存在就重试一次 `openAsViewer`（成功回 viewer，
失败继续退避 —— 活主人持针期间既不打日志也不提示）。没有这条，接管者让位后本进程永不重建 ⇒ hub 见到
no-pointer 仍会 spawn 一个 pi 写同一份 jsonl。

**语义边界（fail-open 方向）**：`session_before_switch` 的判据不变（目标会话有**活写者** ⇒ 拒绝切进），
但「目标会话只有 viewer」**不算**冲突 —— 宁可多放行一次，也不把「别人看了一眼」误拦成「写保护」。
硬约束不变：同一份会话同时最多只有一个指针持有者（`O_CREAT|O_EXCL` 原子建 / 升级走 token 校验）⇒
「同时最多 1 个真写者」不变；后到者要写时按现有规则（死主可接管、活主则登记为正在写的跟随者并触发告警）
处理；`escape`/`adopted` 语义没有变。

> `CORE_API_VERSION` 保持 **3**：这是**外部可观察的语义变化**，靠消费方协商通知，不是靠版本号升级
> （升版会让外部 hub 的 `REQUIRED_CORE_API=3` 判不可用 ⇒ fail-open 到 spawn，比现在更糟）。

## 0.5.0：主人指针（谁是「第一个认领者」）

0.4 只能**看见**冲突；0.5 让「谁是主人」可判定：

| 角色 | 怎么来 | 意味着什么 |
|---|---|---|
| **owner** | 首次真的要写时将指针升为 `mode:"owner"`（0.6.0 起；0.5.x 是 `session_start` 就抢）—— `session-integrity/owners/<key>.owner.json`（pid + starttime + 心跳 TTL，`O_CREAT\|O_EXCL` 建） | 这份会话的写者；每拍刷指针，shutdown 主动让位 |
| **viewer** | 0.6.0 起打开会话的默认态：以 `mode:"viewer"` 建/刷同一份指针 | 只是在看（TUI 里点开 / hub 打开会话）；**不算写者、不算冲突**，首次写时才升级为 owner |
| **follower** | 首写抢不到，且指针被另一个活进程持有（活 `owner`，或刚被它接管的 viewer） | 只登记 `mode:"viewer"` 的 claim + 提示一次（0.6.0 起 guard 不再产出 `mode:"follower"` 的 claim；`followers` 视图只认 0.5.x 遗留的 follower 登记）；**不拦输入**，你发的消息照样会写文件；**一旦开跑回合 claim 就改登记成写者 `mode:"session"`**（持针者才会看到告警） |
| 死指针 | 进程不在 / starttime 不符 / 心跳过期 | 下一个进程可接管（`adopted=true`），不需要 `kill` 或删文件 |

**为什么不是「从 claim 里挑最早的那个」**：claim 是*一进程一文件*（否则后来者会覆盖前者、冲突就看不见了），
天然排不出「谁是第一个」；同一毫秒双启只能靠 pid 兜底，还依赖「双方都已写下 claim」的时间窗。指针是原子的。

**诚实边界**：扩展没有持久化否决点（`ctx.sessionManager` 是 `ReadonlySessionManager`），
且 pi **光 attach 就会追加** `thinking_level_change` / `model_change`。所以 follower 只是
「登记 + 提示」，硬保证只能靠「别开第二个写者」：手机端走只读跟随（外部 hub 项目的 attach）、
或上游加只读 attach。要硬隔离，用 `/session-integrity-fork` 让位。

## 0.4.0 为什么把「影子副本」删了

0.1–0.3 是「给每个会话留一份只增不减的影子副本」（`session-history/`，量级是数千个会话 / GB 级磁盘），
依据是当时硬件不稳 + 断电会毁数据。现在：

- 硬件已稳（随机位翻转/页缓存写坏不再按常态算），**崩溃损失口径过时**；
- 断电/掉电的损失由**夜间收尾 agent**（`pi-auto` 提醒）兜；
- 每会话一份副本的收益趋零，成本是 GB 级磁盘 + 每次轮次边界/30 s 的同步写。

所以本版本**不再对任何会话做副本**：唯一常驻落盘是 claim 心跳（几行 JSON）与冲突瞬间的一份快照。
旧的 `session-history/` 不再写、也不再读；确认不需要后：

```bash
pi-session-integrity legacy           # 只读盘点（兼容别名，1.0 前保留；几千个目录 / GB 级占用，秒级跑完）
pi-session-integrity legacy --purge   # 显式删（不可恢复）
```

> 还在跑 0.3.0 的进程会给自己的活跃会话重建影子：**它们全部 `/reload` 或退出后再 `--purge` 一次**。
> 这些进程没有 claim 心跳，所以扩展把「旧影子 meta 120 s 内刚更新过」当作硬信号（迁移期桥接）。

## 它现在防的是什么

两个 pi 进程（或一个 pi + 一个以写方式打开会话文件的工具）追加同一份 `.jsonl`，
会把历史写成两个分支：每条行本身仍可解析，但 leaf/分支互相踩，`/resume` 之后看到的是其中一支。
老包 `pi-session-lock` 用锁 + 弹窗 + 拦输入来防，代价是默认拦住人；本版本只在**真有活进程**时才动。

### 三路信号

| 信号 | 怎么来 | 强度 | 会不会据此动手 |
|---|---|---|---|
| **claim 心跳** | 每个开着本插件的 pi 实例给当前会话登记 `{pid, starttime, sessionFile, cwd, 心跳}` | 硬 | **会**（告警 + 快照 + 拒绝切进） |
| **/proc 写 fd** | 扫 `/proc/*/fd` + `fdinfo` 的 flags，只看 O_WRONLY/O_RDWR | 硬 | **会** |
| **旧影子 meta 刚更新** | 仍在跑 0.3.0 的进程没有 claim，但它会写 `session-history/<key>/meta.json`（120 s 内更新过 = 它正写着这份会话）；旧库清干净后自然消失 | 硬 | **会** |
| **空闲期增长/截短** | 我没在写（`agent_start`→`agent_settled` 之外）文件却变长/变短 | 软 | **不会**，只报告（pi 自己也可能追加，误报代价高） |

**平台前提（非 Linux 会静默降级，务必知道）**：`/proc` 是 Linux 才有的，其余两条硬信号都不依赖它。

| 平台 | `openWriters()`（/proc 写 fd） | `pidAlive()` 判活 |
|---|---|---|
| Linux（有 `/proc`） | 能扫，`pid + starttime` 双校验 | 读 `/proc/<pid>/stat`：pid 被复用不算活 |
| 无 `/proc`（macOS / 部分 BSD / 容器里没挂） | 直接返回空集（诚实不假装扫过），即**这条硬信号不存在** | 退化成 `kill(pid, 0)`：只判「进程存在」，**证明不了 starttime**，给了 starttime 也按活处理 |

所以在无 `/proc` 的平台上，本包**只剩** claim 心跳 / 旧影子 meta 两条硬信号，加上空闲期增长这条软信号；
「谁拿着写 fd」是看不见的（pi 本来也是逐行 `appendFileSync`）。

`claim` 用 `pid + /proc/<pid>/stat` 的 starttime 校验：pid 被复用不算冲突；进程退出后 claim
立刻失效（TTL 默认 45 s，心跳 15 s）。心跳文件**一进程一个**（`<key>-<pid>.json`）—— 按会话归一个文件
会被后来的进程覆盖，冲突就看不见了。

## 检测到风险时做的事（全部是临时的）

1. **一条告警**：谁（pid / 命令行 / 心跳多久前）在写同一份文件；
2. **一份分歧点快照**：那一刻的文件内容 gzip 落到 `conflicts/<key>/<ts>-divergence.jsonl.gz`，
   同一批 writer 的同一段冲突只留一份（不是镜像，不追增量）；
3. **拒绝切进**被写的会话（`session_before_switch` 返回 `cancel`）：这是「别把自己变成第二个 writer」的唯一硬闸，
   `PI_SESSION_INTEGRITY_CANCEL_SWITCH=off` 可关；
4. **让位（手动）**：`/session-integrity-fork` 在空闲时 `fork` 到自己的新会话文件，
   当前文件留给对方，谁都不再往同一个文件里写。

> 为什么让位不是全自动：pi 只把 `fork`/`newSession` 暴露给**命令上下文**（`ExtensionCommandContext`），
> 事件钩子里拿不到。所以检测/告警/拒绝切换是自动的，换会话文件这一步由一条命令触发（告警里就写着命令）。

## 行为表

| 时机 | 动作 |
|---|---|
| `session_start` | 以 `mode:"viewer"` 建/刷主人指针 + 登记 viewer claim + 开始心跳（**不升 owner**）；尾半行（上次进程没写完）先落证再截掉（这一步要写，先升 owner）；立刻检测（含一次 /proc 扫描） |
| `agent_start` / `agent_settled` | 首次 `agent_start` 先 `tryClaimOwner` 再登记写者；标记「我在写」/ 结束标记 + 重设基线大小 + 检测 |
| `session_compact` | 重设基线（压缩会追加条目，避免误判成外来增长） |
| 每 15 s（可调） | 刷心跳 + 检测；自己以为持针（owner/viewer）但指针被外部删掉/被接管 ⇒ 按原角色重建一次（viewer 重建 `mode:"viewer"`，owner 重试 `tryClaimOwner`），重建失败（有别的活进程持有）⇒ 降 follower 且只提示一次；/proc 扫描默认每 60 s 一次；每 5 min 清一次「登记者进程已不在」的 claim 残骸 |
| `session_before_switch` | 目标会话有活 writer ⇒ 告警并 `cancel` 这次切换（可关）；只有 viewer 不算冲突（fail-open） |
| `session_shutdown` | 删掉自己的 claim（只删 token 对得上的那份）；指针是自己的且 `mode=viewer` ⇒ 删指针（没占写者位），`mode=owner` ⇒ 照旧让位 |

**唯一会改会话文件的操作**：尾半行修复（`repairTail`）——只截掉「最后一条没写完的行」，
原始字节先存 `repairs/<ts>-<key>-tail-orphan.bin`。文件刚被写过（mtime < 5 s）一律不动。

## 落盘布局（都很小）

```
<agentDir>/session-integrity/
  owners/<sha256(realpath(session))[:32]>.owner.json         主人指针：**liveness 的唯一真源**（0.8.0 起带 `instance`）
  claims/<sha256(realpath(session))[:32]>-<pid>-<inst>.json  claim 心跳（几行 JSON，退出即删；不传实例时仍是 `…-<pid>.json`）
  conflicts/<key>/<iso>-divergence.jsonl.gz                分歧点快照（只在冲突那一刻写一份）
  conflicts/<key>/episode.json                             那一批 writer 是谁、为什么
  repairs/<iso>-<key>-tail-orphan.bin                      修尾摘下来的孤儿字节（原样留证）
  runtime/core-<sha1>.mjs/                                 扩展加载的运行时副本（让 /reload 读到最新代码）
    core.mjs + src/*.mjs                                   整张图按全图内容命名；core.mjs 在场 = 树完整
    node_modules/pi-plugin-kit/                            离开包目录后裸 import 的解析目标
    node_modules/pi-session-jsonl/                         只读解析原语依赖（零依赖库，运行时副本同样复制）
```

## liveness 只有一份：`owners/`（`claims/` 是迁移期双轨）

「谁还活着、谁是这份会话的写者」只有一个权威真源：`owners/<key>.owner.json`（pid + starttime + 心跳 TTL）。
`claims/` 是 0.4 → 0.5 的**迁移期双轨**，现在只承担展示（follower 是谁、心跳多久前）与 pid 复用校验；
判断「能不能动手」看指针，不看 claim。

**退役条件**（给 `claims/` 的读侧定期限，不要让它长成第二份真源）：本机与相关机器上不再有 0.3.0/0.4 的
pi 进程（`pidAlive` 全部为假）之后，删掉检测里的读侧（`listClaims()` 仅剩的两处调用与 `claims/` 目录），
`CORE_API_VERSION += 1`。在那之前别加新的 claim 消费者。

**与 `pi-mailbox` 的 `presence/<pid>.json` 不是同一件事**：那份名单属于另一个包，答的是「哪个会话能收消息」
（投递用 pid 名册），本包既不读也不写它。两者**不互相替代**：一个答「谁的会话文件是权威」，
一个答「消息能递给谁」。不要为了少一份文件把两者合并。

## 命令

```text
/session-integrity                当前会话的写者状态（我的角色/主人/跟随者 / claim / 冲突快照 / 旧影子库占用）
/session-integrity-check          立即检测：claim + /proc 写 fd + 空闲期增长/截短 + 会话文件体检 + 旧影子库
/session-integrity-fork [--force] 让位：fork 到自己的新会话文件继续
/session-integrity-conflicts [--clean --older-than=N]   分歧点快照盘点 / 清理（默认只报告）
/session-integrity-audit          只读扫全库，列坏行/尾半行（本版本没有恢复副本）
```

旧影子库（0.3.0 遗留）不再占一条独立命令：`/session-integrity` 与 `/session-integrity-check` 各报一行；
需要清理时走 CLI `pi-session-integrity legacy --purge`（`legacy` 作为 CLI 兼容别名保留到 1.0）。

`/session-guard*` 仍是别名（改名前的肌肉记忆）；`/session-guard-restore` 与 `/session-integrity-restore`
随副本机制一起退役。

CLI（不需要 pi 在跑）：

```bash
pi-session-integrity status [session]         claim / 其他写者 / 冲突快照 / 旧影子库
pi-session-integrity scan <session> [--json]  立即检测（有硬信号退出码 2）
pi-session-integrity claims                   列出所有 claim 心跳（含失效）
pi-session-integrity owner <session> [--json] 会话主人指针 + 写者/follower（无主 0，死指针 3）
pi-session-integrity conflicts [--clean --older-than=N]
pi-session-integrity audit [--json] [--root <dir>]
pi-session-integrity inspect <session>
pi-session-integrity repair <session>
# 公共参数：--agent-dir <dir>（默认 $PI_CODING_AGENT_DIR 或 ~/.pi/agent）
# 兼容别名（1.0 前保留）：legacy [--purge]（0.3.0 遗留影子库盘点/清理，默认 dry-run）
```

## 配置

| 变量 | 默认 | 作用 / 怎么关（全关掉就 `PI_SESSION_INTEGRITY_OFF=off`） |
|---|---|---|
| `PI_SESSION_INTEGRITY_OFF` | 未设置（= 开） | `off` 全关：不登记 claim、不扫描、不拦切换 |
| `PI_SESSION_INTEGRITY_BEAT_MS` | `15000` | 心跳/检测间隔（claim TTL = max(45 s, 3×BEAT)）；调大 = 更懒 |
| `PI_SESSION_INTEGRITY_SCAN_MS` | `60000` | /proc fd 扫描的最小间隔；调大 = 扫得更少 |
| `PI_SESSION_INTEGRITY_CANCEL_SWITCH` | `on` | 拒绝切进「正被别人写」的会话；`off` = 只告警、照旧切 |
| `PI_SESSION_INTEGRITY_SOFT_STREAK` | `2` | 软信号连续观察到几次才报告；调大 = 更少报告 |
| `PI_SESSION_INTEGRITY_FRESH_MS` | `5000` | 尾半行「太新就别动」的阈值；空串/非法/≤0 回落默认 |
| `PI_SESSION_INTEGRITY_SCAN_MB` | `0`（不限制） | 启动体检的读取上限（MB） |
| `PI_SESSION_INTEGRITY_WAIT_MS` | `90000` | `/session-integrity-fork` 等 `waitForIdle()` 的上界；空串/非法/≤0 回落默认 |
| `PI_SESSION_INTEGRITY_DEBUG` | 未设置 | `1` 开事件流水（写到下面 `DEBUG_LOG`） |
| `PI_SESSION_INTEGRITY_DEBUG_LOG` | `/tmp/pi-session-integrity-debug.log` | 调试流水文件路径；删掉变量即回默认 |
| `PI_SESSION_GUARD_FRESH_MS` | 未设置（旧前缀别名，默认同 `PI_SESSION_INTEGRITY_FRESH_MS`） | 改名前的旧名，`PI_SESSION_GUARD_*` 整族都仍被接受；**新前缀优先**，新配置别用它 |
| `PI_VERSION_EXPECTED` | —（本包**不读**这个变量） | 版本闸用的是 `CORE_API_VERSION` / `CORE_API_VERSION_EXPECTED`（在 `src/core-loader.mjs` 里比对，不是环境变量）；名字相近只是为了被认出来，设它无效 |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | 宿主的 agent 目录，本包只借它算 `<agentDir>`（也可用 `--agent-dir <dir>` 临时指定）；一般不要单独为本包设 |

改了 `core.mjs` 之后 `/reload` 会重新加载它：pi 的 `/reload` 只重编扩展、不清模块缓存，而 pi 的加载器（jiti）
对 `.mjs` **按文件名缓存、忽略 URL 查询串**，所以扩展改为加载 `<agentDir>/session-integrity/runtime/core-<sha1>.mjs/core.mjs`
（内容寻址副本，只在内容变化时写一份，最多留 5 份）。`core.mjs` 只是 re-export 面（实现在 `src/`），
所以副本是**整张图**：`core.mjs` + `src/*.mjs`，hash 覆盖全图内容 —— 改 `src/` 也会换路径；
依赖包（`pi-plugin-kit`、`pi-session-jsonl`）同步复制到副本旁的 `node_modules/`，让裸 import 从 runtime 目录可解析。
契约版本不符时宁可报错（「先重启 pi」），不会半新半旧地跑。

## 冻结面（外部消费者契约，`CORE_API_VERSION = 3`；规范名 `SESSION_INTEGRITY_API_VERSION`）

`exports["./core"]` → `core.mjs`，它**只做 re-export**，实现在 `src/`（按职责拆开：`paths` 路径/开关 ·
`proc` `/proc` 取证 · `claim` claim 心跳 · `owner` 主人指针+检测 · `inspect` 只读体检 · `salvage` 快照/抢救）。
只读解析原语（解析/header/尾窗/`salvageLine`/`readRange`/`lastNewlineOffset`）由零依赖 `pi-session-jsonl` 唯一实现，
本包只做薄适配与转出；写/修复/owner/claim/guard/fork 语义仍全在本包。
**2026-12-16 兼容说明**：`exports` 只保留 `"./core"`；与它指向同一文件的 `exports["."]` 冗余 alias 退役
（裸包名 `pi-session-integrity` 不再可 import，外部读方一律 `import … from "pi-session-integrity/core"`）。
pi 加载扩展靠 `pi.extensions: "./extensions/session-guard.ts"`，不走 `exports`，加载形态不变。
导出名与版本常量是契约（一个不少、一个不多）；`src/` 里的模块路径不属契约。
版本常量的规范名是 `SESSION_INTEGRITY_API_VERSION`（2026-12-14 统一口径 `<面>_API_VERSION`），
`CORE_API_VERSION` 保留为同值 alias（兼容窗一个 minor，C4 门与 reload 自检按它读）。

扩展、CLI 与外部脚本共用一份实现：

| 导出 | 契约 |
|---|---|
| `CORE_API_VERSION` | 当前 **3**；删/改名/改语义必须 +1（2 → 3：`detectConflicts` 只把写者算硬信号，新增 owner/followers）。例外：0.12.0 起 `FRESH_TAIL_MS` 由数值常量变为函数（外部读方须改为调用 `FRESH_TAIL_MS()`）；为不触发外部 hub `REQUIRED_CORE_API=3` 的 fail-open，沿用先例保持 3 并在 CHANGELOG/README 协商通知 |
| `writeClaim/readClaim/clearClaim/listClaims/claimAlive/pruneStaleClaims` | claim 心跳（一进程一文件，token 只删自己；0.8.1 起无 token 且同 pid 多候选时 `clearClaim` 返回 `false` 不删） |
| `tryClaimOwner/readOwner/refreshOwner/releaseOwner/ownerAlive/ownerPath/electOwner/claimIsWriter` | **主人指针**（0.5.0）：`owners/<key>.owner.json` 用 `O_EXCL` 建；follower 只登记、不算写者。0.6.0 只增：同 token ⇒ viewer 升 owner；活 viewer 可被首写接管（返回 `tookOverViewer:true`）；活 owner 不可抢 |
| `ensureViewerPointer/readOwnerMode` | **0.6.0 新增**（只增不改）：`ensureViewerPointer` 是 `session_start` 以 `mode:"viewer"` 建/刷指针（不抢 owner；指针是本进程自己的则 `mode`/`token` 照旧，已升 owner 的不会被再打开降回 viewer）；`readOwnerMode` 返回 `"owner"`\|`"viewer"`\|`null`；`readOwner` 返回带 `mode` 的对象（老指针无 `mode` 按 `owner` 读）。指针 TTL/心跳/字段口径不变 |
| `openWriters(file, opts)` | `/proc` 里以写方式打开该文件的活进程（不含自己；只读者不算） |
| `detectConflicts(file, opts)` | `{risk, reasons, others, claim, size, foreignGrowth, truncated}`；`risk` 只认硬信号 |
| `checkpointConflict(file, detection, opts)` | 一次性分歧点快照（同 episode 幂等） |
| `listConflicts/cleanConflicts` | 快照盘点/清理（默认只报告） |
| `legacyShadowActivity(file, opts)` | 旧影子 meta 是否刚被更新（= 还有 0.3.0 进程在写这份会话）；`detectConflicts` 的 `legacyShadow:true` 会把它算作硬信号 |
| `inspect(file)` | `{badLines, salvageable, nulLines, tailPartial, tailFresh, lastWriteMs, ...}`（只读） |
| `repairTail(file)` | 先把孤儿字节落证到 `repairs/`，再截到最后一个 `\n` |
| `auditSessions(opts)` | 只读扫全库，`writing` = 尾半行且刚被写过 |
| `legacyHistory/purgeLegacyHistory` | 0.3.0 遗留影子库盘点（`--purge` 才删） |
| `stateRoot/claimsDir/conflictRoot/claimPath/conflictDir/legacyHistoryRoot/sessionKey` | 路径口径（与扩展、CLI 一致） |
| `escapeMode` | **已无产品调用**（历史遗留）：只在导出面与用例里还在。保留到 `CORE_API_VERSION` 4 —— 届时与外部 hub 消费方的 `REQUIRED_CORE_API` 一起抬版、同步删（现在删会直接打断它的硬校验）；在那之前**不改不删** |

## 测试

```bash
npm test          # node --test：82 项（claim 校验 / 真进程 /proc 写者判定 / 冲突快照幂等 / 软信号不动手 /
                  #  修尾只落证不留副本 / 旧影子库清理 / 旧版进程活动判定 / 打开=viewer（指针 mode 两态、首写才升 owner） /
                  #  活 viewer 首写接管（Q2 发送即接管）+ 活 owner 阴性 / 指针被删或被接管后心跳重建、失败降 follower 只提示一次 /
                  #  reload 穿透 core 缓存（含 jiti 缓存实测）+ 真 pi e2e：登记 claim 不建副本、冲突时报警+快照）
npm run validate  # test + import check + typecheck
```

真 pi e2e 会起 `pi --mode rpc -ne -e <本扩展>`；没装 pi 的机器诚实 SKIP，不假红。

## 边界（诚实说明）

- 只能看见**能看见的**：不带本插件的 writer 靠「空闲期增长」发现（软信号，只报告）；
  `/proc` 只抓得住长持有者（pi 是逐行 `appendFileSync`，写完就关 fd）。
- **不做历史副本**：坏行/尾半行只报告与最小修复（截尾），没有「从影子恢复」这条路 —— 这是 0.4.0 的取舍；
  需要旧能力请留在 0.3.x（npm 上还有）。
- fork 让位会**把当前会话历史复制成新会话文件**（pi 自己的 fork 语义），这是冲突时唯一的一次性副本，
  不是常驻镜像；不想让位就只用告警，别执行该命令。
- 不读 pi 内部状态、不调用未公开 API（只 `stat`/读/截断会话文件 + 公开扩展钩子）。
- **进程内子会话**：0.7.1 以前它们不触发 `session_start` ⇒ 不写 claim、不占指针（盘上反查 claim=0/owner=0）。
  0.8.0 起，若宿主让这类子会话装载本扩展，身份已是 `(pid, instance)`：**同 pid 的第二个写者能被看见、能挡住接管**
  （`test/instance.test.mjs` 的阴性对照在 0.7.1 上 4/8 红）。但仍有三条限制，别当保证卖：
  - 宿主必须**给每个会话不同的实例值**（`PI_SESSION_INTEGRITY_INSTANCE` 或让守卫自己生成）；设成进程级常量 =
    两个会话又共用一个身份。
  - `/proc` 写 fd 扫描按 pid 跳过自己 ⇒ 同 pid 异实例只能靠 claim（跟着本插件走的写者）发现；不带本插件的
    同进程 writer 仍然看不见。
  - 扩展状态仍是「一工厂实例一份」，所以一宿主 N 会话必须**每会话一个 `ResourceLoader`**（复用同一个 loader 时
    扩展示例只实例化一次，两个会话共用一个 `sessionFile`/`token` ⇒ 心跳互相顶掉）。实测边际 ≈3 MB/会话。
- 单写者锁（`pi-session-lock`）与只读跟随（`pi-session-follow`）仍是退役状态：本包不接管输入。

## 0.8.0：`(pid, instance)` 身份（同进程多会话）

一个 node 进程托管多个会话时，`pid` 不再足以区分「谁在写」：两个会话同 pid，`ownerAlive()` 同 pid ⇒ 活主、
`detectConflicts()` 自排除 pid、claim 文件名撞车互相覆盖 ⇒ 「假跟随 · 真双写」。0.8.0 把这些判据升成两维：

| 落点 | 0.7.x | 0.8.0 |
|---|---|---|
| claim 文件名 | `…-<pid>.json` | `…-<pid>-<instance>.json`（无实例时旧名） |
| claim / 指针 | 无实例字段 | 加 `instance` |
| `ownerAlive` | 同 pid ⇒ 活（自己） | 同 pid **同实例** ⇒ 自己；同 pid 异实例按心跳 TTL 判活 |
| `ensureViewerPointer` | 同 pid ⇒ 自己的指针（沿用 token、不降 viewer） | 同实例才沿用 |
| `detectConflicts` / `claimAlive` / `pruneStaleClaims` | 按 pid 自排除 | 按 `(pid, instance)` 自排除 |

实例值来源：`PI_SESSION_INTEGRITY_INSTANCE`（旧名 `PI_SESSION_GUARD_INSTANCE`）→ `PI_SESSION_INSTANCE` → 随机
`p<pid>-<8hex>`；`createGuard()` 生成一次，整个守卫生命周期不变。

**兼容窗**：调用方不给实例（CLI/状态命令）或记录里没有 `instance`（0.7.x 写的）⇒ 退回只看 pid 的旧语义。
`CORE_API_VERSION` **保持 3**：增量字段，旧读者不受影响。

**兼容窗的降级（诚实说明）**：
- `readClaim(file)` 不给实例时，先读旧名 `…-<pid>.json`，读不到再取「本 pid 下心跳最新的那份」——
  同 pid 多会话时这是**启发式**（可能读到另一个会话的 claim），只影响展示，不影响判据面。
- `clearClaim(file, { token })` 带 token 时只删 token 对得上的那份；**不带 token 且未给实例**时：本 pid 只有
  单候选按旧行为删，**同 pid 有多于一条候选（多实例）⇒ 返回 `false`，不删、不猜**（0.8.1 起；之前会删
  「本 pid 心跳最新那份」而不一定是调用者以为的那份）。多实例清理请带 token 或 instance；仓内调用方
  `guard.mjs` 总是带 token + instance。
- 实例值的规范化是 strip 到 `[A-Za-z0-9_.-]` + 最长 32 字符：`rev1` 与 `rev1!`、或前 32 位相同的两个长值会
  得到同一身份（空值/全非法字符会落到下一来源或随机值）。**0.8.1 起折叠时给一次性 `console.warn` 告警**
  （每进程只弹一次，判定结果与身份口径不变）；宿主给定值时要自己保证唯一且合规。

## 排障（失败看哪里）

- **调试流水**：`PI_SESSION_INTEGRITY_DEBUG=1` 开事件流水，默认写 `/tmp/pi-session-integrity-debug.log`
  （`PI_SESSION_INTEGRITY_DEBUG_LOG` 改路径）。这是第一站，默认关。
- **证据目录**：`<agentDir>/session-integrity/`（布局见上文「落盘布局」）——`owners/` 是 liveness 唯一真源，
  `claims/` 只作展示，`conflicts/` 存分歧点快照（`episode.json` 记那一批 writer），`repairs/` 原样留尾半行字节。
- **只读盘点（不需要 pi 在跑）**：`pi-session-integrity status [session]` / `claims` / `owner <session>` /
  `inspect <session>` / `audit [--json]`，公共参数 `--agent-dir <dir>`；会话内用 `/session-integrity` 与
  `/session-integrity-check`。
- **退出码**：`scan` 命中硬信号 `2`；`owner` 无主 `0`、死指针 `3`；`audit` 发现坏行 `2`；缺子命令 `1`。
- **全关**：`PI_SESSION_INTEGRITY_OFF=off`（不登记 claim、不扫描、不拦切换）。
- **契约版本不符**：宁可报错「先重启 pi」，不会半新半旧地跑（见上文「配置」末尾）。
- **已知限制**：见上文「边界（诚实说明）」与「兼容窗的降级（诚实说明）」。
