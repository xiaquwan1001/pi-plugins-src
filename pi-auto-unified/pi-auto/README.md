# pi-auto：会话内的无人值守助手（2.0 单元化版）

**不拉起会话、不用 tmux、没有守护进程、也不绕文件信箱。** 会话由你自己开（终端 / 任何启动器），
这个包只驱动**它所在的那个会话**：上下文到线提醒交接、会话内计时器、
后台命令完成唤醒、夜间收盘提醒；**默认最小侵入**（开关/loop/夜间提醒/交接提醒默认关；错误轻推默认 `auto` 仅 keepAlive 会话推，见环境变量表），
idle 到点轻推已移除（6.0.0 废弃，本版删代码；异步等待用 `auto_timer` / `auto_bg` / `session_handoff`）。
叫醒手段就是 pi 自己的 `pi.sendUserMessage`。

**「拉起会话」不在本包**：那是**启动方**的事（例如外部 hub 项目的 `pi-hub boot`，会话清单与定时器
由启动方自己配置，本包不假设它们的文件名与位置）。
**拉起之后的那一句由 [`pi-auto-boot`](../pi-auto-boot/) 的实现提供（薄入口 `extensions/pi-auto-boot.ts` 已并入本包，用户只需配置 `pi-auto-unattended`）**（开机简报）：启动方拉起时给子进程
`PI_HUB_BOOT=1`，由它在**本进程第一次** `session_start` 把项目里的 `.pi/boot/INBOX.md` 与
`.pi/boot/pointers` 拼成一条首轮消息投进本会话（只投一次）。本包只保留 `PI_HUB_BOOT` 的干完播报（`boot-done`）等会话内编排。

跨进程投递（外部脚本 / 微信网关 / 只读跟随）仍然是 [`pi-mailbox`](../../pi-mailbox/) 的职责；
pi-auto 2.0 起**不再是信箱写方**，两包互不依赖（不装 pi-mailbox 也能正常被自己的计时器叫醒）。

```
extensions/
  pi-auto.ts          唯一入口：子进程闸 + 装配 + 事件转接
src/
  policy/             纯策略（无状态、不认识 pi）：交接线判据 + brief + 条件提醒判据(reminder) + 最简 loop 文案/开关
  units/session/      开关(auto_switch//auto) + 错误轻推(nudge) + settle 编排（settle driver）
  units/night.ts      夜间提醒（clock driver：只排不定判据）
```

**2026-12-19 拆分**：共享运行时（状态根/会话状态/唤醒合并/定时句柄/只读判活契约/进程内共享槽）在 L1 库
[`pi-auto-core`](../pi-auto-core/)；`auto_timer` + `/timer` 已拆到独立 L2 包 [`pi-auto-timer`](../pi-auto-timer/)；
`auto_bg` 已拆到独立 L2 包 [`pi-auto-bg`](../pi-auto-bg/)；等待件心跳（hub lease）已拆到独立 L2 包
[`pi-auto-lease`](../pi-auto-lease/)（其薄入口 `extensions/pi-auto-lease.ts` 也已并入本包）。同一宿主进程里
经 `pi-auto-core` 的共享槽协作（共享 waker / waiting port / 变化监听多播）。本包只留 session / night；
只读判活契约在 L1 库 `pi-auto-core/contract`（`AUTO_API_VERSION=4`，additive：waiting/expectWake）；原本包转出的 `pi-auto-unattended/contract` 子路径已在 8.0.0 退役删除。

分层是机检的（`npm test` 的结构用例 + 跨仓 `contract-check` C8）：`kit` 不 import 单元，
`policy` 只 import `kit`，**单元之间零 import** —— 交叉需求由入口注入 port（投递、等待件计数、清场、
底栏附加段）。交接能力**不走 port**：由 `units/session/handoff-bridge.ts` 在运行时查进程内的 provider
（`globalThis[Symbol.for("pi.handoff.provider")]`），没装就是没能力。provider 的版本必须等于
`HANDOFF_PROVIDER_API_VERSION`（本包镜像常量，不能 import 对方包）：对不上时报
`version-mismatch:<got>:<want>`，**不再**降级成「没装」。

### 条件触发提醒只有两层（不做「服务」层）

`policy/reminder.ts` 声明判据与文案（`evaluateNight` / `evaluateHandoff`），driver 只负责**什么时候求值**：
夜间是 clock（自持定时器，不依赖任何外部读数），交接线是 settle（只有 settle 事件里拿得到
`ctx.getContextUsage()`，定时轮询无读数可读）。driver 直接调用 `evaluateNight` / `evaluateHandoff`；
原先的 `reminders` 声明表与 `evaluateReminders` 注册表已删（加一条提醒 = 在 driver 里排一次求值）。

判据的状态（交接已发阈值集合 / 冷却 / 当天日期键）仍各自拥有：policy 只返回 `patch` 与 `audit` 事件名，
回写状态与落审计归 driver。交接的 `auto` 不在这层——它本质是「换会话」：brief、pending 与换手确认都在
交接实现里（`pi-agent-handoff` 的 provider），本包只负责在 settle 里问一句「到线了，交不交」。

## 最简 loop（续轮）

开关开着（`auto_switch on`，keepAlive）且这一轮正常干完（`completed`）、**没有等待件**（计时器/后台命令）、
**未到交接线**时，`settle` 在 `agent_before_settle` 边界往 event.entries 追加一条 `custom_message` 续轮草稿
（`customType:"pi-auto-continuation"`、`display:true`，文案 `loopText(round)`）并返回 `continue:true`，
同时置 `phase:"continue"`、落 `continue` 审计，不排 idle。**不走** `rt.wake` / `sendUserMessage` / 任何 notifyTag 标签
（不是 nudge/系统消息唤醒；旧 loop 正形）。触发点在 `units/session/settle.ts` 的 `beforeSettle`，文案与开关判据在 `policy/loop.ts`。

- **关联 keepAlive**：`auto_switch off`（或 `/auto off`）即收工，不再 loop；`outcome!=completed` 走既有错误/中断轻推路径，不 loop。
- **优先规则**：交接线命中仍优先交接提醒；有等待件（`auto_timer` / `auto_bg`）走 `timer-wait` 不 loop。
- **开关**：默认关（未设/`0`/`off`/`false`/`no` 都关）；显式 `PI_AUTO_LOOP=on`（`1`/`true`/`yes` 同）才开，关闭时回落原 settle 路径；idle 轻推已移除。
- **不做**：倒计时、`loop` 工具、多轮计数上限、独立状态文件/定时器（无界续轮只靠 `off` 或等待件/交接线打断）。

## 能力

| 工具 / 命令 | 作用 |
|---|---|
| `auto_switch on\|off\|status`、`/auto on\|off\|status` | 本会话开关（管错误轻推/交接提醒/`on` 立即接上一轮/`off` 清场）；`off` = 收工（撤**本会话**的待响计时器与后台命令轮询 + 扣下未投递唤醒；后台命令进程/索引/out.log 一概不动，`on` 或下一个会话重载；`origin:"shared"` 的显式共享件保留，并在文案 `保留 N 条显式共享等待件` 与 `off-cleared.keptShared` 审计里点名）；`off` 带 `next`（+ 可选 `todo`/`human`/`taskId`/`checkpoints`）= **收工但留下下一批**：在 `<state>/next/<cwd 短哈希>.json` 写一份接手意图 marker（进程退出后才有人接手；`taskId`/`checkpoints` 仅在传入时写出，不传时 JSON 与旧 v1 形状逐键一致；裸 `off` 不写新 marker，但会清掉**本会话自己**留下的同 cwd 旧 marker，别的 `sessionId` 的 marker 不动；同 cwd 的 `on`、或 `session_start(new/fork)` 且开关开着时销掉）。**`on` 时若会话正空闲就立即接上一轮**（等于叫醒），回合中只置位、由 settle 排程。`human` 仅收**已实证且物理/权限上必须人做**的阻塞项（写清证据与具体动作），**禁写推测**（单次探测失败如“设备没插/需上电”应写 todo/next 并标待核实）。**交棒不在这个工具里**（入口唯一 = `session_handoff`）；`action:"handoff"` 只剩一个 deprecated alias，落 `handoff-deprecated-alias` 审计并在文案里指向新入口 |
| `auto_timer set\|list\|cancel`、`/timer 25m 备注`（**已拆到 `pi-auto-timer`**） | 会话内计时器：到点叫醒**排它的那个会话**；同一 cwd 默认只留一个（`stack:true` 才并存）。条目自带归属（`sessionId` + `origin`）：`auto_timer` 默认 `origin:"session"`（换会话即休眠），`/timer 与 auto_timer({shared:true})` 是显式跨会话的 `"shared"`。`list` 会单独列一行「另休眠 N 条（其他会话或旧版本遗留）」 |
| `auto_bg run\|list\|tail\|cancel`（**已拆到 `pi-auto-bg`**） | 后台命令（跑批/编译/长测试）：进程真的结束（rc 落盘）时带 rc 与日志路径指针叫醒**排它的会话**（`auto_bg({shared:true})` 才跨会话）。别的会话的命令照样轮询/超时保底，但终态只写 `settledAt` 结单留档（审计 `bg-done-foreign` / `bg-lost foreign:true`），不叫醒本会话。**超时保底**：每条命令有超时线（默认 6 h，`timeout:"12h"` 或 `PI_AUTO_BG_TIMEOUT_MS` 可调），到点仍未落 rc ⇒ SIGTERM 进程组（10 s 后仍在再 SIGKILL）+ 按「超时结单」叫醒并落 `bg-timeout`（写漏 `timeout -k` 的命令不会把会话永久挂住）；`list`/`tail` 的读数里带剩余时间。会话重开时自清孤儿条目（进程已死 / `pid ≤ 1`，每条落 `bg-lost` 并在本会话叫醒一次），死会话的 `bg/<pid>.json` 索引也回收（`bg-index-pruned`，不再钉住目录），`bg/<id>/` 目录留 1 天再清 |
| 夜间提醒（默认关） | 只给**活着的、开关还开着的**本会话发一条「该收盘了」；显式 `PI_AUTO_NIGHT_REMIND=HH:MM` 才开（如 `23:30`），未设/`off`/空 = 关 |
| 交接线（默认三档 35% / 45% / 60%，提醒模式默认 off） | 上下文到线提醒交接（`PI_AUTO_HANDOFF=off\|remind\|manual\|auto`，默认 `off` 不提醒；显式 `remind` 时开关开着的会话递 wake、开关关着只上 UI，`manual` 连 off 会话也递进 agent）；**每个阈值只触发一次**（已发阈值集合持久化在 `AutoState.handoffFired`，同一会话内掉回低点再升也不重复发；文案体现当前阈值百分比；`PI_AUTO_HANDOFF_AT` 设置时兼容为自定义单阈值；未超阈值/启动时不预注入）；派发动作归 `pi-agent-handoff`。**通道判据**来自交接实现的 `capability()`：不可用（没装 / print / rpc 且 hub provider 不可达）时到线只审计 `handoff-skip` 并提醒一次「写 brief + `off`」，不假装交棒（hub 代管会话的通用 sessions API 可达时 `session_handoff` 可用；旧 hub 才回退 legacy `/v1/handoff`） |
| 干完播报（`PI_HUB_BOOT=1` 才有） | 开机会话 `auto_switch off`（含 `off` 带 `next`）时，spawn `wechat-gateway send boot-<目录名> "<摘要>" --priority=now` 往微信发一条 `【完成】<目录> · <HH:MM> · 用时 <Nm>` + `note:`/`next:`/`session <前 8 位>`（≤5 行/≤400 字符），让人看得见「这轮拉起的会话干完了」。同一会话只发一条（`<state>/boot-done/<sessionId>.json` 排他创建）；网关不可用/超时/失败只落审计（`boot-done-broadcast skip reason=not-boot|no-gateway|already-sent|send-failed`）+ 不改 `off` 语义；免打扰时段归网关自己排队 |

## 干完播报（`units/session/boot-done.ts`）的边界

- **触发点只有 `off`**：`off` 是本机唯一「人/agent 已决定收工」的信号，且能拿到 `note`/`next` 当摘要；
  `session_end` 在 `/reload`、`/new`、被 reap、被 kill 时同样会响（被杀的会话没有可播报的结论），按它发会把
  「换扩展实例」也当收工。`settle` 的「末轮结束」同理（一次会话有很多轮）。
- **只对 `PI_HUB_BOOT=1` 生效**：子代理（入口早退）、人手开的交互会话一律不发。
- **发送口是 CLI，不是库**：`wechat-gateway send`（`PI_AUTO_WECHAT_CLI` 可覆盖；否则 PATH → `~/.local/bin`），
  不 import 网关内部模块、不加依赖；spawn 是 detached + unref（会话退出不等它），硬超时 15 s。
- **审计**：成功 `kind=boot-done-broadcast`（带 slug/chars/text/marker）；跳过 `kind=boot-done-broadcast skip`
  `reason=not-boot|no-gateway|already-sent|send-failed|claim-failed`。发失败会**释放认领**，后来的 `off` 可重试。

## 开机简报（boot-brief）已拆出

开机简报（`PI_HUB_BOOT=1` + `session_start(reason="startup")` 时从 `.pi/boot/INBOX.md` / `.pi/boot/pointers`
拼首轮消息、rename 认领只投一次、24h 年龄闸、审计 kind `boot-brief`*）已迁到独立 L2 包
[`pi-auto-boot`](../pi-auto-boot/)：它有自己的 `session_start` handler，复用 `pi-auto-core` 的共享 waker 与
`audit` / `bootConsumedRoot`；本包不再读 `.pi/boot/*`、不再注入开机简报。排障看 `pi-auto-boot/README.md`。

## `/reload`、`/new` 之后自动重排

`armIdle` 只在 settle 里调，而 `reload_runtime` 是 `terminate: true`（**本轮回合到此结束、不会再有 settle**）。
所以旧实现在「`auto_switch on` + `/reload`」之后会停在 `phase=start, keepAlive=true, idleDueAt=null` 零事件
（2026-12-08 实测）。现在 `session_start` 收尾会调 `rearmAfterStart`（`src/units/session/start.ts`）：

| 启动时的现状 | 动作 |
|---|---|
| `reason=startup`（进程第一次启动，还没有任何一轮） | 不排程，只审计 `skip reason=startup-rearm-skip`（否则空会话 5 分钟后会收到一条 steer） |
| `keepAlive=false` | 不排程，只审计 `skip reason=off-after-start` |
| 还有计时器 / 后台命令 | 不排 idle（它们到点会叫醒），审计 `timer-wait`（口径同 settle） |
| 否则 | 对齐到 `phase=idle-wait`，审计 `skip reason=idle-retired`（idle 轻推已移除，不排定时器） |

即：**`/reload` 与 `/new`（以及 resume / fork、交棒）之后会自动重排**，不需要人再敲一句。

### 等待件归谁：按会话，不按 pid

`timers/<pid>.json`、`bg/<pid>.json` 的文件名仍按 pid（一个 pid 一个写方），**身份在条目里**
（`sessionId` + `origin`，`{v:2,pid,procStart,entries}` 信封；读侧兼容 v1 裸数组）。`/new`、`/fork`、`/reload`
都是同进程换实例，所以「谁该被这条叫醒」只能看条目字段：

| `session_start.reason` | 等待件（计时器 / 后台命令） | 会话预算（idle 当天次数 / 交接 stage / …） |
|---|---|---|
| `startup` | 不继承 | 不继承 |
| `reload`、`resume` | 继承（sessionId 没变，天然命中） | 继承 |
| `fork` | **收养**（条目改写成新会话，审计 `timer-adopted` / `bg-adopted`） | 从 0 起算 |
| `new` + `parentSession`（交棒 / 克隆） | **收养** | 从 0 起算 |
| `new`（无血缘） | **休眠**（不删、不 arm、不 fire，`timer-dormant` 审计 + `auto_timer list` 可见） | 归零，开关回默认 |

`session_start` 的等待件对齐（adopt / prune / reconcile / refresh 与审计）由本包作为**单一 owner** 编排：
初始化时 `claimSessionStartOwner`，`session_start` 调 `pi-auto-core` 的 `reconcileWaitingUnits({reason, policy, cwd: now.cwd})`
（`timer-prune` 的 `cwd` 取运行时状态 `now.cwd`，正常同 `ctx.cwd`、stale ctx 下更安全），`session_shutdown` 按 token
`releaseSessionStartOwner`。`pi-auto-timer` / `pi-auto-bg` 的 `session_start` 见到 owner 直接返回（只保留各自的 local fallback
更新），因此同装时不会双跑、不会重复审计；未装本包时它们各自调用同一个入口兜底（独立 timer/bg 现在也写 `wait-adopted`
汇总审计；同一 `session_start` event 对象经共享槽 `once` 去重，timer+bg 同装也只编排一次）。

`/handoff-new` 在宿主里报的是 `reason:"new"`，与人类 `/new` 的唯一区别是会话头的 `parentSession` —— 判据看它，
不看交接文件。`session_shutdown` 只在 `reason="quit"` 时删状态文件 —— 否则 `off` 之后 `/reload` 会因为文件
没了而静默变回 on。

**v1 老条目（裸数组 / 条目没有 `sessionId`）已退休（2026-12-12）**：读完就摘掉 + 一条批审计
（`timer-legacy-retired` / `bg-legacy-retired`），**不再按时间窗猜归属**。理由：2.0 起写口一律带 `sessionId`，
v1 只可能来自 ≤3.2.x，而「猜归属」恰好是这套机制里唯一会猜错（跨会话叫醒）的地方，唯一收益是给已经不存在的
会话补一次唤醒 —— 会话内等待件本来就没有这个能力。`procStart` 对不上当前进程（pid 复用）的整份索引也整份
退休（`timers-foreign-process-retired`，带 ids 审计）。读侧仍认 v1 裸数组，**这一版只为认出它们**；下一版连同
裸数组读兼容一起删。
另外，`auto_switch on` 在空闲会话里本身就等于**立即接上**（`wake` kind=idle、`deliverAs=steer`，
回合中则只置位）；工具返回文本会写明走的是哪一支，agent 不必猜「到底醒没醒」。

## 交棒通道：由交接实现决定（TUI 换会话 / hub 侧服务）

`/handoff-new` 靠宿主 `ctx.newSession()` 换会话，pi 只在 `ctx.mode === "tui"` 给这条路；rpc / print / json
一律 `reason=not-tui` 拒收。**`pi-hub` / pi-web 拉起的会话是 `pi --mode rpc`**，所以这类会话只能靠另一种
provider（hub 的交接服务）才算有通道；没有 provider 时如实报不可用 —— 别再去抖/同会话窗/ brief 上找原因。

本包的做法（能力来自 `units/session/handoff-bridge.ts` → provider 的 `capability()`）：

| 入口 | 非 TUI 时 |
|---|---|
| `session_handoff({brief \| done/todo/human})`（交接实现的工具，**唯一交棒入口**） | 工具自己失败（`isError`）、把 brief 归档后给出收口路径；本包不参与 |
| 到线自动交接（`PI_AUTO_HANDOFF=auto`） | 不派命令：落 `handoff-skip reason=not-tui`，**只提醒一次**（叫醒 agent 写 brief 收工），同一阈值再超不重复叫醒；下一档阈值到线才再提醒，loop 开着时继续续轮，不把会话停成静默死状态 |

要让 rpc 会话真的能自动交接，得由**启动方**（hub）提供「按 brief 建新会话 + 投 kickoff」的入口，
并注册同一个 provider 键（hub 侧通用 `GET/POST /v1/sessions` + prompt/abort 已按这个模型定稿；旧 hub 回退 legacy `/v1/handoff`）。本包只驱动它所在的会话，
不拉起会话（见上面边界）。

## 交棒：只保留「何时」，实现全部在交接包里

3.0 起本包**不再有**交接的状态机。旧实现（`pendingHandoff` / `watchHandoff` / 回读
`last-handoff.json` / 15 s 换手确认 / 拒收后叫醒重试）已经删掉，全部搬进
`pi-agent-handoff` 的进程内服务（`src/provider.ts`，注册在
`globalThis[Symbol.for("pi.handoff.provider")]`）。原因与迁移计划：
仓库内的交接解耦审计（不随包发布）。

| 谁 | 管什么 |
|---|---|
| **本包** | 到线判据（三档阈值/已发集合/冷却）、提醒文案、唤醒与排程、`auto_switch` 工具壳 |
| **交接实现（provider）** | 能不能交（`capability`：结构门 `no-provider`/`not-tui`/`child-process`，时间窗 `debounce`/`same-session`）、brief 合成与归档、pending 与悬挂兜底、换手与结果审计 |

行为口径：

- **交棒入口 = `session_handoff`**（`pi-agent-handoff` 的工具；`{brief}` 或 `{done, todo, human}` 二选一，brief 优先）。
  pi-auto 只在到线时提醒 / 排程（`PI_AUTO_HANDOFF`），不提供第二个入口；
- 到线自动交接（`PI_AUTO_HANDOFF=auto`）：`submit({kind:"auto", percent, threshold})`；
  被拒收 ⇒ 退回「交接线」提醒，**不在本包重试**；
- 不可用（没装交接包 / rpc / print）⇒ 同一阈值只提醒一次（reason + 「有 session_handoff 就用它，否则写 brief 后 `off`」，
  审计 `handoff-skip`）；loop 开着时继续续轮，不把会话停成静默死状态；
- 换手成败的账在交接实现那里：`<agentDir>/state/agent-handoff/audit.log`（`dispatch` / `refuse` /
  `swapped`）。本包只落 `handoff-submitted` / `handoff-refused` / `handoff-skip` 三条触发面审计
  （同一个失败只记一次；deprecated alias 另落 `handoff-deprecated-alias`）。

lookup 失败 = 没装交接包：退化成「写 brief + off」，绝不假装交棒成功。

## 注入正文口径（2026-12-12）

所有唤醒/提醒**只写「标签 + 事实 + 一个下一步」，≤2 行**：`【pi:auto:<kind>】` 让模型机械分清「这不是人敲的」，
事实带读数（到点时刻 / 上下文百分比 / rc / pid），下一步只给**这一条**该做的事。

常驻规矩（不轮内 `sleep`、不问不等确认、收工 `off`、交接线 35–40%、brief 怎么写）**不写进注入**：
它们在 `AGENTS.md` 与技能里已经常驻，每条唤醒再抄一遍等于每轮多烧 100–300 字符。
改文案前先问「这句话是不是已经在 AGENTS.md 里」，是就别写。口径：**正向 + 一个下一步**（陈述事实与选项，不写「别怕上下文不够 / 自估不作数」这类反向训话：训话既费字符，也会被模型当成「该提前收工」的暗示）。

| 注入 | 精简前 | 精简后 |
|---|---|---|
| 网关断流轻推 | 188 | 84 |
| 普通错误轻推 | 115 | 83 |
| `on` 立刻唤醒 | 71 | 61 |
| 夜间提醒 | 140 | 109 |
| 交接提醒 / 升级 | 237 / 263 | 154 / 179 |
| 交接不可用 | 171 | 126 |
| 合并抬头（kit） | 55 | 42 |

（夹具固定为「ECONNRESET / 40 / 35%」，动态位 —— 错误原文、note、日志路径 —— 会浮动。
机器判据是 `test/inject-budget.test.mjs`，不再靠这张表；交接 kickoff 的固定尾巴在 `pi-agent-handoff`，
从 ~500 降到 97，判据是那边的 `test/kickoff-budget.test.mjs`。）

## 叫醒语义（2.0 变更）

| | 1.x | 2.0 |
|---|---|---|
| 通道 | 写 `inbox/<pid>/*.json`，等 pi-mailbox 4s 轮询 | `pi.sendUserMessage` 直投（一律 `steer`；handoff 也一样，避免持续工作时排不到队尾） |
| 延迟 | ≤4s | 合并窗口 50ms（`PI_AUTO_WAKE_MS` 可调，0 = 每 tick 立即） |
| 合并 | pi-mailbox 同批合并 | waker 合并：`【pi:batch】同批 N 条（按序处理）`；`dedupeKey` 相同只留最新 |
| 过期 | `expiresAt`（20min / 1h） | 不需要（进程内排队最长 50ms） |
| `off` 清场 | 删收件箱里 pi-auto 件 | 撤本会话的待响计时器 + 清空 waker 队列（同 cwd）；`origin:"shared"` 保留 |
| 缺 pi-mailbox | 所有唤醒静默丢失 | 无影响 |

## 等待件心跳（hub 会话续 lease）已拆出

等待件心跳（`PI_HUB=1` + `PI_HUB_URL` + `PI_HUB_TOKEN` 且 `keepAlive` 且有等待件时周期
`POST /v1/sessions/:id/lease`）实现在 [`pi-auto-lease`](../pi-auto-lease/)，由本包的 `extensions/pi-auto-lease.ts` 薄入口加载：
它经 `pi-auto-core` 共享槽的 waiting port 查 timer/bg 计数并由 `addWaitingChangeListener` 跟随
`setKeepAlive` / `dropWaiting` / `dropWaitingJobs` / `reconcileWaiting` / `session_start` 等状态变化点刷新。
本包不再内置 lease，也不再直接调用 lease 句柄；环境变量 `PI_AUTO_LEASE_MS` 归 `pi-auto-lease`。

## 已废弃：idle 轻推（6.0.0，2026-12-18）

**结论：idle 轻推已在 6.0.0 标记废弃并于本版移除代码。** 依据 2026-12-10→12-18
会话日志与 `audit.log` 的实测统计（`audit.log` 共 638 次轻推；会话 JSONL 口径 282 会话 / 361 次）：

- **52%（188/361）只是把已完成的会话再叫醒一次执行 `auto_switch off`**；真正产生新动作的 158 次里，137 次有写入/外部副作用。
- **4 次造成用户明确纠正或返工**：用户只让“列清理清单”却擅自删 49G、上一轮在等用户确认却推上游分支并回 PR、
  “自测 25/25”收工但被指出只是自我闭环没在真项目接线、nudge 驱动的测试把图片弹到用户桌面。
- **3 次绕过“等用户确认/点头”直接执行**：双推 main 触发 CI、`podman prune` 删 11G、用户未答就继续上机轮。
  旧版注入文案写着「不问、不等确认」，被 AI 在思考里直接引用为授权，属于系统性冲突。
- **2 个机制缺陷**：回滚会话后 nudge 计时器未重置（用户报 bug）、已 `off` 后仍收到重复轻推。
- 即使不出错，异步等待场景已有 `auto_timer` / `auto_bg` / `session_handoff` 覆盖，idle 轻推的净收益很低。


loop 关（默认）时即使显式设了 `PI_AUTO_IDLE_NUDGE` 也不排程、不发送；不设或 `off` 同样不排程。
错误轻推（网关断流重发）不在废弃范围（默认 `auto`：仅 keepAlive 会话推）。

## 常用环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PI_AUTO_DEFAULT_ON` | `0`（默认关） | 新会话默认开关；显式 `1`/`on`/`true`/`yes` 才默认开（或用 `/auto on` 打开）；开关管错误轻推/交接提醒/`on` 立即接上一轮/`off` 清场 |
| `PI_AUTO_LOOP` | `off`（默认关） | 最简 loop 开关：默认关；显式 `on`/`1`/`true`/`yes` 才开启续轮（其余值关闭，回落原 settle 路径）；只在 `keepAlive` + `completed` + 无等待件 + 未到交接线时生效（在 `agent_before_settle` 边界追加 `custom_message` 续轮草稿并 `continue:true`，非 nudge/wake） |
| `PI_AUTO_ACTIVITY_TOUCH_MS` | `30000` | 「活动时间刷新」的节流：两次 `tool_execution_start` 间隔小于它就跳过这次 `touch`；`0` = 每次工具调用都刷新（别设负数，非法值回落默认） |
| `PI_AUTO_HANDOFF_COOLDOWN_MS` | `600000`（10 min） | 交接冷却窗：上次交接后这段时间内不重复提醒/交接（防「阈值比新会话基线还低」时来回换会话）；`0` = 不冷却，空/非法回落默认 |
| `PI_AUTO_NUDGE_MAX` / `PI_AUTO_NUDGE_ON_ABORT` | `1` / `0` | 上游错误结束后的重推次数（只对 `gateway` 类错误推；默认 1 次，`PI_AUTO_NUDGE_MAX` 可覆盖；另受 `PI_AUTO_ERROR_ATTEMPT_MAX` 总预算封顶）；`aborted`（人按 Esc）默认不推，显式 `PI_AUTO_NUDGE_ON_ABORT=1` 时仍推 1 次（按 generic 档，不受 gateway 闸门限制） |
| `PI_AUTO_ERROR_ATTEMPT_MAX` | `8`（`(1+3)×(1+1)`） | 整条错误链允许的失败模型调用总数（原生 retry 尝试 + 轻推开启的新 run；轻推后新 run 的原生 retry 会重置，所以这里按总量封顶）；`0` = 不再排错误轻推；空/非法回落默认。成功回合、人工输入、`auto_switch off`、`session_tree`、`abort` 等边界清零 |
| `PI_AUTO_NUDGE_DELAY_MS` | 未设置 | 覆盖**所有**错误轻推的延迟（调试用）。未设置时走分类退避表，别写空串 |
| `PI_ERROR_NUDGE` | `auto` | 错误轻推口径：默认 `auto` 仅 `auto_switch on`（keepAlive）的会话推；`always` 人工会话也推；`off` 一律不推（1/0/on/true/false 兼容） |
| `PI_ERROR_NUDGE_GATEWAY_DELAY_MS` | `3000` | 连接类错误（例如 `litellm.APIConnectionError` / 断流 / 5xx / 429）的首推延迟；`0` = 立即推 |
| `PI_AUTO_HANDOFF_AT` / `PI_AUTO_HANDOFF` | 三档 `35/45/60` / `off` | 交接线阈值与模式：默认三档 35% / 45% / 60%，每个阈值只提醒一次（已发集合持久化在 `handoffFired`，同一会话掉回再升不重复；文案带当前阈值百分比）；显式 `PI_AUTO_HANDOFF_AT` 兼容为自定义单阈值。模式默认 `off` 不提醒；显式 `remind`（开关开着的会话递 wake；开关关着只 `ui.notify`，agent 看不到）/ `manual`（开关关着也递 wake，但不排 idle、不改开关）/ `auto`（需要交接实现可用 —— 判据是 provider 的 `capability()`，本包不再探测命令表） |
| `PI_AUTO_SETTLE_FALLBACK_MS` | `30000` | `aborted/error` settle 的兜底：到点若 `phase` 仍停在 `settle` 且 `keepAlive` 还开着 ⇒ `touch(idle-wait)`（宿主只走 beforeSettle 时不至于零事件死住） |
| `PI_AUTO_NIGHT_REMIND` | 未设置（关） | 夜间提醒时刻（`HH:MM`，如 `23:30`）；未设/空/`off` = 关 |
| `PI_AUTO_WAKE_MS` | `50` | 唤醒合并窗口（毫秒） |
| `PI_AUTO_BG_POLL_MS` | `5000` | 后台命令 rc 轮询间隔 |
| `PI_AUTO_BG_TIMEOUT_MS` | `21600000`（6 h） | 后台命令的超时保底；单条可用 `auto_bg({…, timeout:"2h"})` 覆盖。空/非法/≤0 回落默认（保底不能被关掉） |
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | 状态根（`session-<pid>.json`、`timers/`、`bg/`、`next/`、`takeover/trigger`、`audit.log`）。`session_shutdown` 时若存在 `next` marker 或会话已收工（`keepAlive=false`）会尽力 touch `<state>/takeover/trigger`（失败静默）；`audit.log` 超过 2 MiB 轮转成 `audit.log.1` |

## 错误轻推（按错误类型分档，默认 auto）

错误轻推**默认 `auto`**（仅 `auto_switch on` 的 keepAlive 会话推，手开会话不插话）；显式 `PI_ERROR_NUDGE=always|off` 可改为人工会话也推或一律不推；
捕获到 `agent_settled` 的 `outcome=error` 后不会立刻喊「继续」，而是先分类错误（`src/policy/error-class.ts`）：

| 分类 | 判据（节选） | 处置 |
|---|---|---|
| `gateway` | `litellm.APIConnectionError`、`Connection error`、流中断、`TransferEncodingError`、`not enough data to satisfy`、`ECONNRESET`、429/5xx、`overloaded`；以及原生 retry 可重试的 `provider finish_reason: error`、`provider stopped with: malformed_response`、`Returned an empty response`、`ResourceExhausted`、`provider ... temporarily unavailable` 等 | **3s** 后推一条（默认最多 1 次）：明说「工具调用尚未执行 ⇒ 直接重发上一步，别重新规划」 |
| `quota` | `out of budget`、`insufficient_quota`、`usage limit`、`ExceededBudget`、`subscription_sharing_workplace_individual_usage_limit_exceeded`、`"code":"1308"`、Google AI Ultra allowance | **不推**（终态，重推只会再撞一次），audit 记 `nudge-skip reason=quota` |
| `generic` | 其它（工具报错、模型输出坏、未知） | **不推**，audit 记 `nudge-skip reason=generic` |

判据与 pi-ai 1.10.0 `isRetryableAssistantError` **双向对齐**（`src/policy/error-class.ts`）：
原生可重试但 pi-auto 曾漏判的形态已并入 `gateway`；pi-auto 独有的断流形态
（`TransferEncodingError` / `not enough data to satisfy` / `litellm.APIError` / `MidStreamFallbackError` /
裸 `Connection reset` / 裸 `stream disconnected`）保留为 `gateway`（原生 retry 不覆盖，删了会失去恢复路径）。

**预算与顺序放大防线**：轻推会通过 `sendUserMessage` 开启新 run，而新 run 的原生 retry 计数会重置，
单靠 `PI_AUTO_NUDGE_MAX` 不能约束「每条错误链实际调用了多少次模型」。pi-auto 侧另计整条错误链的失败调用数，
以 `PI_AUTO_ERROR_ATTEMPT_MAX`（默认 `8 = (1+3)×(1+1)`）封顶；用尽写 `nudge-exhausted reason=attempt-budget`。
成功回合、人工输入、开关 off、`session_tree`、`abort` 等边界统一清零错误链计数（`error-chain-reset`）。

**取消/去重**：待响的 3s 轻推会在以下边界统一作废（`nudge-cancelled`）：用户/外部新输入（`reason=user-input`，
`source=extension` 的自身投递不算）、`auto_switch off`（`clear-pending`）、`handoff`/`loop` 继续、
`session_tree`、`abort`、`session_start` 等；`nudgeTimer` 已存在时也不叠加第二条。

**触发点区分**：普通模型回合断流看最后一条 assistant 的 `stopReason=error`；压缩摘要走另一条
`retryAssistantCall` 重试路径，失败时 pi 会发 `session_compact_failed`（pi-auto 记 `summary-failure`），
settle 时以 `nudge-skip reason=summary` 跳过，不误推「网关断流重发上一步」。分支摘要失败在 pi 1.10.0
还没有等价的扩展失败事件（只抛错不通知扩展），留待 core 侧补观测面。

按 `PI_AUTO_NUDGE_MAX`（默认 `1`，设正数可覆盖，`0` = 关）与 `PI_AUTO_ERROR_ATTEMPT_MAX` 双闸有界；
`aborted`（人按 Esc）默认不推，显式 `PI_AUTO_NUDGE_ON_ABORT=1` 时仍推（按 generic 档）。错误文本来自
`agent_end.messages` 里最后一条 assistant 消息的 `stopReason=error` + `errorMessage`，分类结果写进
`audit.log` 的 `errorClass` 字段，事后可核查「推了没、按哪档推的」。

注意：`gateway` 类错误 pi 自己的 agent 级重试（`settings.retry`）也会先试，两条路径不冲突 ——
轻推只负责「整轮重试也用尽之后，让人/AI 知道该重发而不是重新规划」；两层的顺序放大由上面的总预算封顶。

## 跨天 / 会话没开时的「到点提醒」

本包不负责跨进程唤醒。要「每天 07:40 给某项目发一句话」，用 systemd timer + 现成的
`mailbox-send`（投不进就丢弃，不会堆积），完整示例见 `docs/schedules.md`。

## 装载

`~/.pi/agent/settings.json` 的 `packages` 指向本目录即可（`pi.extensions` 会自动加载主入口 + boot/lease 两个薄入口）；
也可以直接从 npm 装：

```bash
pi install npm:pi-auto-unattended
# 或（本地检出）"packages": ["<本包绝对路径>"]
```

## 排障（失败看哪里）

- **审计流水是唯一账本**：状态根 = `PI_AUTO_AGENT_STATE`（默认 `<agentDir>/state/auto`），
  `audit.log` 一行一条 JSON（超 2 MiB 轮转成带 pid 的唯一名，**所有会话共用**），同根下还有
  `session-<pid>.json`、`timers/`、`bg/`、`next/<cwd 短哈希>.json`、`boot-done/<sessionId>.json`、
  `takeover/trigger`（handoff-watch 事件触发文件，`session_shutdown` 时 touch）。
- **当前读数**：`/auto status`（或 `auto_switch({action:"status"})`）；计时器看 `auto_timer list`
  （会单独列一行「另休眠 N 条」），后台命令看 `auto_bg list`（带剩余时间）/ `auto_bg tail`。
- **交接线到了但没动静**：看 `PI_AUTO_HANDOFF`（默认 `off` 不提醒；显式 `remind` 时开关关着的会话只 `ui.notify`，agent 看不到）；
  交接实现不可用/未派发时审计落 `handoff-skip`；provider 版本对不上报 `version-mismatch:<got>:<want>`
  （不再降级成「没装」）。`auto_switch({action:"handoff"})` 落 `handoff-deprecated-alias`。
- **干完播报没发出去**：`boot-done-broadcast skip reason=not-boot|no-gateway|already-sent|send-failed`
  （`not-boot` = 没有 `PI_HUB_BOOT=1`，`already-sent` = 本会话已发过一条）。
- **后台命令被结单**：`bg-timeout`（超时保底默认 6 h，`PI_AUTO_BG_TIMEOUT_MS` 或单条 `timeout` 覆盖，**关不掉**）；
  会话重开自清孤儿条目落 `bg-lost`，回收旧索引落 `bg-index-pruned`；别的会话的命令不给本会话叫醒，
  终态落 `bg-done-foreign` / `bg-lost foreign:true`。
- **已知限制**：本包不拉会话、不跨进程唤醒、不用 tmux/守护进程/文件信箱（见文首与
  「跳天 / 会话没开时的到点提醒」）；`off` 抵的是**本会话**的待响计时器与后台轮询，
  后台进程/索引/out.log 一概不动（`off-cleared.keptShared` = 保留了 N 条显式共享等待件）。

## 验证

```bash
npm test          # node --test：151 个用例（投递/开关/交接/brief/计时器/夜间/后台命令/reload 后对齐/交棒确认/会话归属/session_start owner/结构不变量/错误轻推判据与预算）
npm run check     # 入口 import 冒烟
npm run validate  # test + check + npm pack --dry-run
```

跨仓门（在 pi-plugins 检出里跑）：`node tests/contracts/contract-check.mjs`。

## 与 1.x 的差异（迁移必读）

- **自唤醒不再走文件信箱**：`from: "pi-auto"` 的 inbox 文件不会再出现。旧版 pi-mailbox 的
  「同批合并 / dedupeKey / 换会话扣旧 handoff 件」分支对新版不再生效（读侧代码保留兼容）。
- **不再靠环境变量判「是不是自动化会话」**（`PI_AUTO_SESSION_ID` 等已无意义）：`PI_AUTO_HANDOFF=auto`
  只看交接实现报的 `capability()`（3.0 起不再探测命令表）。
- **交棒入口收成一个**：`session_handoff`（交接实现）。`auto_switch({action:"handoff"})` 是 deprecated alias，
  行为不变但落 `handoff-deprecated-alias`，下一个 minor 删；`on`/`off`/`status` 与 `off+next` 的 marker 语义不变。
**首装 `config.json` 删除**：默认 off（最小侵入），显式 `PI_AUTO_DEFAULT_ON=1` 才默认 on。
- 两个扩展入口合并为 `extensions/pi-auto.ts`；`src/state.ts` 公共出口改为 `src/contract.ts`。
- 0.x 的服务侧（CLI、daemon、systemd、lib.sh、tmux 托管、plan.json、retired/）在 1.0 已删，2.0 不回头。
