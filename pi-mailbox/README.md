# pi-mailbox

**给正在跑的交互式 pi 会话递一句话。** 外部脚本（夜间收尾、watchdog、微信网关、手工 nudge）把一个 JSON
落进文件信箱，插件在 4 秒内用 `pi.sendUserMessage(text, { deliverAs })` 注入 —— 等同于用户自己
敲了这句话，会真正起一轮。默认 `deliverAs="steer"`：**会话忙时在下一个窗口就插进去**
（当前 assistant turn 的工具调用跑完、下一次 LLM 调用之前），不等 agent 正式收尾。

不需要 tmux `send-keys`，也不需要 GUI 焦点。

![mailbox-send](docs/demo.png)

*实机截图：`mailbox-send --help`（名册、投递目标、选项与实现）。*

## 机制

```
名册：~/.pi/agent/mailbox/presence/<pid>.json     pid / sessionId / sessionFile / cwd / mode / boot / busy / labels / procStart / heartbeatAt
                 ▲ 每 15s 刷新，退出即删；死 pid 的残留文件由名册卫生清掉（60s 节流）
投递：~/.pi/agent/mailbox/inbox/<pid>/*.json      { text, from, ts, id?, expiresAt?, deliverAs? }
                 │ 每 4s 扫描 → 先改名认领（x.json.<pid>.delivering）再注入，失败放回，不重复投递
                 │ 认领后进程被杀（认领 pid 已死）由卫生放回；活着的慢投递只在超 3× stale 时放回
                 │ 幂等键 id / pi-auto dedupeKey 命中 <root>/state/delivered-ids.json ⇒ 扣下，不投第二遍
                 ▼
            该会话上下文（steer：下一个窗口；跟 followUp 才等收尾）
```

`<root>` = 信箱根，默认 `~/.pi/agent/mailbox`（`PI_MAILBOX_DIR` 可改，`~` / `~/x` 会展开）。

- **信箱根只有一个解析口径**（`mailboxRoot(env)`）：`PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`。
  默认不跟 `PI_CODING_AGENT_DIR`（不迁移已有数据）。旧 env 别名（`PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX`）
  已于 0.15.0 删除，不再识别。
  字段表、3 个写方清单、时间戳口径见 [`docs/contract-mailbox.md`](../docs/contract-mailbox.md)（`contractVersion: 2`，导出常量
  `MAILBOX_API_VERSION`；旧名 `CONTRACT_VERSION` 是同值 alias）。
- **读方只记一个入口**：`pi-mailbox/addressing`（2026-12-12）—— `mailboxRoot()` / `presenceDir()` /
  `readPresence()` / `listPresence()` 都在这里；`pi-mailbox/contract` 是**写方**面（根解析 + 原子写 + 投递件 + 名册写），
  读方不必为「谁在线」去拿一份含写函数的契约。两个出口都是纯 `.mjs`（`node_modules` 里纯 Node 可直接 import；允许依赖零 runtime 依赖的 `pi-plugin-kit`，不需要 TS 剥离）。
pi-auto 2.0 起**不再是写方**（它叫醒自己所在会话走 `pi.sendUserMessage`）；下文 `from: "pi-auto"` 的
合并/去重/换会话扣件语义只对旧版 pi-auto（≤1.x）生效，读侧代码保留兼容。
- 只在**有 UI** 的会话注册（`tui` 与 `rpc`；pi-web 就是 rpc）；`pi -p` / `json` 模式不留名册。
- 子代理进程默认不加载 ambient 扩展，因此天然收不到外部消息。
- 自动化托管会话（tmux 里的 `boot-*`）照样留名册（`boot: true`），但发送方默认跳过（它们走启动器自己的通道，避免重复投递）。
- 投递入口的异常不阻断会话，日志写入 `<root>/logs/{error,expired,teardown,delivered,dropped,requeued}.log`。
  `delivered.log` 每行带 `file`（消费了哪个 inbox 文件）/ `claimedPid`（谁认领的）/ `sha12`（正文指纹）——
  同一段内容投两遍时，一眼能分出「同一文件重投」还是「两份文件各投一次」（字段表见 `docs/contract-mailbox.md` §6）。
  `requeued.log` 每次「放回」一行（`file` / `claimedPid` / `ageMs` / `staleMs` / `dead`），否则消息默默晚投查不出来。

## 在线名册

安装一次即可，包内有两个独立入口。`index.ts` 处理收件和 `/mailbox`，仅读名册；
[`extensions/presence-writer.ts`](extensions/presence-writer.ts) 是唯一维护在线名册的扩展，不注册命令或工具，也不发送消息。不要额外加载旧 writer。

- `session_start` 原子写入 `<root>/presence/<pid>.json`。`session_info_changed`、`agent_start`、`agent_settled` 刷新身份和忙闲状态。每 15 秒刷新心跳；超过 90 秒没有更新的记录默认不再列出。
- 启动时立即清扫，运行中每 60 秒清扫一次。死进程残留文件有 5 分钟宽限期；不会仅因心跳过期就删除活进程的名册。
- 退出或上下文失效时停止心跳，只有盘上的 `token` 仍属于本实例才删除记录。换会话后若新实例已覆盖文件，旧实例不会误删。
- 路径、字段、标签、判活、清扫和原子写复用 [pi-presence-contract](../pi-presence-contract/README.md)。磁盘契约仍为 `contractVersion: 2`；写方不记录投递计数 `delivered`。

## 环境变量

| 变量 | 默认 | 关掉 / 改法 |
|---|---|---|
| `PI_MAILBOX_DIR` | 未设置 ⇒ `~/.pi/agent/mailbox` | 指向别的根（两侧都认 `~` 前缀）；删键即回默认 |
| `PI_MAILBOX_DELIVER` | `steer`（下一个窗口就插） | `followUp` = 等本轮收尾再插（旧口径）；写错的值当没写，不吞消息 |
| `PI_MAILBOX_RESUME_IF_OFFLINE` | 普通发送和任务板创建者自订阅默认关闭；peer 和其他精确会话完成回调默认 `1` | 发送端设 `1` 允许精确离线目标尝试恢复；`0` 只排队 |
| `PI_MAILBOX_LABELS` | 未设置 ⇒ 回退 `<cwd>/.pi/mailbox-target` | 逗号分隔，整体**覆盖**标签文件；删键即用文件。条数默认不限制（`PI_MAILBOX_LABELS_MAX` 可设）、每条 ≤64 字符，非法条目逐条丢弃 |
| `PI_MAILBOX_INSTANCE_GUARD` | 开 | 置 `0` = 关掉收件实例指纹校验（运行期 kill switch，退化为旧口径 fail-open）；**已弃用**（0.10.4 起，1.0.0 移除），命中时警告一次 |
| `PI_MAILBOX_CLAIMED_TASKS` | 开（读认领任务） | 置 `0`/`off`/`false`/`no` = 关掉 `--list` 的 `claimedTask`/`handoffContext` 与 `--avoid-claimed` 任务读取，全部按「无活跃认领」回退旧模式 |
| `PI_MAILBOX_INJECT` | 开（注入） | `off` / `0` / `false` / `no` = 注入总开关关掉：`drain()` 立即返回 0（不读 inbox、不投递、不写审计），inbox 里的件与队列语义原样保留；`session_start` 也不再装轮询定时器 |
| `PI_MAILBOX_POLL_MS` | `4000` | 轮询间隔毫秒；非负整数才生效（空 / 非法回落 4000），`0` = 不装 `setInterval`（只在 `session_start` 时尝试 drain 一次） |
| `PI_MAILBOX_STARTUP_PENDING_GRACE_MS` | `1000` | 冷启动时离线 pending 的投递宽限（毫秒，非负整数，`0` = session_start 立即 drain）；让 hub 用户 kickoff 先落地，避免被系统注入抢跑 |
| `PI_SESSION_REGISTRY_OFF` | 未设置 | 兼容旧开关：`off` / `0` / `false` / `no` 只关闭名册心跳与定时清扫；启动清扫、事件刷新和收件轮询不受影响 |
| `PI_RUNTIME_QUIET` | 未设置 | `1` / `on` / `true` / `yes` 同样停止名册定时器，另外停止收件轮询和启动自动投递；显式 `/mailbox` 仍可用 |
| `PI_MAILBOX_EMPTY_DIR_TTL_MS` | `300000`（5 min） | 非负毫秒数（诊断/测试用）；空/非法回落默认，没有「关掉」——它只是「空死目录」的早删阈值 |
| `PI_WECHAT_INBOX_TTL_MS` | 未设置（停用） | 历史写方（旧版微信网关 mailbox 模式）自己读的入站有效期（当时默认 12 小时、`0` = 不过期）；本包不读它——过期只看件里的 `expiresAt`，不设即可 |

另会读取下列宿主/兼容位：`PI_CODING_AGENT_DIR`（用于附件根及名册日志，**不影响信箱根**）、
`PI_BOOT` / `PI_HUB_BOOT`、`PI_BOOT_SESSION` / `PI_BOOT_SESSION_ID`、`PI_RUN_DIR`、`PI_GUARD_DIR`、`PI_SUBAGENT_*`、`PI_ASYNC_NATIVE_RUNNER`、
`PI_FABRIC_*`、`PI_AUTO_STATE_DIR` / `PI_AUTO_AGENT_STATE` / `PI_AUTO_SESSION_ID` / `PI_AUTO_SKIP_DAEMON_CHECK`、
`PI_AGENT_HANDOFF_CONFIG` —— 它们归宿主/兄弟包，本包只读不设。

## 弃用与不兼容预告（Deprecations）

> **给 `npm i pi-mailbox` 的人**：下面每一项**现在仍然能用**，但已经登记移除。它们每一条都是
> **不兼容变更**（不是「提示一下」）：升到 `removeIn` 版本后，按老写法配置/调用的部署会以表中「移除后会发生什么」
> 的方式坏掉，而且多数是**静默**坏（消息投不出去、旧件不回收），不会报错。
>
> 登记表真源是 `src/deprecations.mjs`（每条都有 `since` / `removeIn` / 替代写法 / 具体影响），
> 判据是 `test/deprecations.test.mjs`：① 本表与 CHANGELOG 必须逐字含每个 id；② 每个 id 的触发点必须在源码里
> 真的调 `warnDeprecated()`（登记了不警告 = 用户看不到 = 用例红）；③ 运行时同进程同 id 只警告一次。

| id | 现在是什么 | 自 | 移除于 | 改成什么 | 移除后会发生什么 |
|---|---|---|---|---|---|
| `env:PI_MAILBOX_INSTANCE_GUARD=0` | 关掉收件实例校验的 kill switch | 0.10.4 | 1.0.0 | 不用设（默认就校验） | 该 env 失效：重新按 `pid`+`sessionId`+`labels` 扣件，`/new` 之前写进 inbox 的旧件不再投给新实例 |
| `cli:--no-pin` | `mailbox-send` 不盖收件实例指纹的逃生口 | 0.10.4 | 1.0.0 | 不给（默认 `--pin`） | 靠它广播的脚本退化成「只发给发件时名册里那个实例」，目标换过实例就收不到（`--pin` 下这类件会被扣成 `.wrong-recipient`） |
| `format:delivering-without-pid` | 兼容读旧认领名 `x.json.delivering` | 0.10.4 | 1.0.0 | 新写方写 `x.json.<pid>.delivering` | 仍在跑旧版写方（≤0.10.2）留在 inbox 里的旧名文件不再被回收：既不投递也不清走，只能人工删 |
| `format:legacy-auto-delivery` | 旧 Auto 合并、键判重与交接处理 | 0.22.2 | 1.0.0 | 停用旧 Auto 写方，清点旧交接件；普通重试复用稳定的 `id` | 普通件按条投递，不再按 `dedupeKey` 判重；同时带 `from: "pi-auto"` 和 `kind: "handoff"` 的件认领时隔离，不再注入 |
| `export:pi-mailbox-index-legacy-names` | `index.ts` 对 0.6.x 老导出名的 re-export | 0.10.4 | 1.0.0 | 从 `pi-mailbox/contract` 导入 | 按老名 `import { planDelivery } from "pi-mailbox"` 的脚本运行时报 `SyntaxError`（ESM 取不到导出名） |

## 同批合并

**失败后暂停自动回调**：[Auto 准入](../pi-auto-unified/pi-auto-core/README.md#完成回调准入) 为 `paused` 或 `stopped` 时，按来源和稳定 ID 识别的任务板与 peer 纯文本完成回调不尝试离线恢复。离线仍留 pending；认领后与在线件一样，投递前逐件检查。扣下的原件改名为 `.json.held`，按收件箱证据规则清理；`logs/held.log` 记录会话、消息 ID 和原因，不记正文。不计已投递，不自动重放；任务结果仍从 `/board inbox` 核验。发送端成功仅代表写入。普通信件、复用 kickoff 和附件不变；无准入记录或不可判定时保持原行为。发件 CLI 和接收端需共用 Auto 状态根。

**完成回调**：peer 和任务板的纯文本完成通知统一用 `pi.sendUserMessage(text, { deliverAs: "steer" })` 插队，包括旧版写成 `followUp` 的通知和离线补投。同轮相邻回调按行合成一次注入，每件仍单独校验实例、有效期和投递 ID，成功后逐件记账。普通消息、复用 kickoff 和附件分开投递，保留原时机。

**旧版 pi-auto 兼容**：2.0 起自唤醒走 `pi.sendUserMessage`，不再写信箱。旧版合并/去重/整批时机由 `pi-plugin-kit` 的 `mergeBatch()` 处理。

同一批扫描到的 **`from: "pi-auto"`** 消息（计时器/轻推/交接）合并成一条注入：

```
【pi:batch】同批 3 条（同一轮到点的几条），按序处理：
1) 【pi:auto:timer】 计时器到点（19:07）：…
2) 【pi:auto:timer】 计时器到点（19:07）：…
```

其他来源（微信网关、`mailbox-send` 手工投递）**一律原样单发**，不合并、不改写。
`dedupeKey` 相同的 pi-auto 消息只留最新一条（其余记 `logs/dropped.log`）。

理由（2026-12-05 实测）：一个长跑项目一轮忙完后信箱里躺着 6 条计时器消息，同一件收口活被叫 4 次、
每次都从 `git status` 重核一遍。消息没写错，错在一次投递拆成 N 轮。

## `expiresAt`：过期件不注入

发送方可以给消息写一个有效期。过期的消息**直接扣下**，改名留证并记 `logs/expired.log`，不注入上下文。

为什么需要：进程被杀的会话会把消息留在 `inbox/<pid>/`；pid 一旦被新会话复用，这条旧指令就会像「刚收到」
一样注入。微信网关据此给入站消息写 12 小时有效期（`PI_WECHAT_INBOX_TTL_MS`，`0` = 不过期）。
不带 `expiresAt` 的消息（如未给 `--expires-at` 的 `mailbox-send` 手工投递）照旧投递；`mailbox-send --expires-at <ISO>` 可显式写入。

## 换会话时扣下旧交接件（`/new`、`fork`；**legacy-only**）

> **legacy-only（2026-12-07 起）**：`src/gc.ts` 的 `dropStaleHandoffs()` / `isHandoffFromBeforeReplacement()`
> 只对 `from: "pi-auto"` + `kind: "handoff"` 生效 —— pi-auto 2.0 不再写信箱，这两道守卫现在对**现役写方
> 永远不命中**（它们的 `from` 不是 `pi-auto`，一条都不会被误扣）。代码保留给旧版（≤1.x）共存期会话。

信箱按 `inbox/<pid>/` 分箱，而 `session_start` 的 `reason` 为 `new` / `fork` 时是**同进程换实例**（pid 不变），
上一会话排的那条 `from: "pi-auto"` + `kind: "handoff"`（「本会话别再开新活、去写 brief」）会投给新会话，
诱发第二次交棒。所以读方在这两种情况下把它改名 `.stale` 并记 `logs/dropped.log`
（`reason: stale-after-session-replacement`）；其余 `kind`（`timer`/`bg`/`idle`/`nudge`/`null`）与所有非 `pi-auto`
来源**一律不动**（盘上计时器与进程同 pid 存活，它们是给新会话的合法唤醒），`resume` 也不扣。见 `docs/contract-mailbox.md` §2.7。

## 投递时机：默认「下一个窗口」（`steer`）

`followUp` 要等 agent「本轮所有工具调用跑完、正式收尾」才注入 —— 一条「后台命令结束」的通知会
排在一整轮长活后面，信箱里积压一串、时效性全丢（2026-12-05 实测：通知等了一整轮 40 分钟）。
所以默认改成 `steer`：当前 assistant turn 的工具调用跑完、下一次 LLM 调用之前就进上下文，
即「下一个窗口」；会话空闲时两种模式都是立即起一轮，没区别。

| 谁 | 怎么写 |
|---|---|
| 插队（默认；微信、`mailbox-send`、pi-auto 的 timer/nudge/bg-done） | 不写（`steer`），或 `mailbox-send --steer` / `--deliver-as steer` |
| 排队（必须等这一轮干完；pi-auto 的 `handoff`） | 消息里 `"deliverAs": "followUp"`（或 `mailbox-send --follow-up` / `--deliver-as followUp`） |
| 未指定时机的普通件默认排队（不影响完成回调） | `PI_MAILBOX_DELIVER=followUp` |

同一批合并的 pi-auto 消息取**保守**口径：批里只要有一条是 `followUp`，整批 `followUp`；全是 `steer` 才 `steer`
（不按「最后一条」定，否则同批晚到的 timer 会把 handoff 的「等收尾」抬成「插当前轮」）；写错的值当没写（不吞消息）。

## 发送端

```bash
mailbox-send --list                 # 谁在线、忙闲、cwd、labels、是否自动化托管
mailbox-send --to lane:L1 "消息…"     # 按名册 labels 选人（可重复/逗号；命中的会话必须恰好 1 个）
mailbox-send --to-role reviewer "…"    # 糖：等价 --to role:reviewer
mailbox-send --session-id <sid> "…"    # 钉住某个会话实例（UUID；/new 之后不会认错人）
mailbox-send --pid 12345 "消息"       # 指定进程
mailbox-send -C ~/some/repo --to lane:L1 "…"  # 范围（cwd 在目录下）× 身份：交集
mailbox-send -C ~/some/repo "消息"    # 该目录下**恰好一个**会话时才投；命中多个 = 歧义拒绝（exit 3）
mailbox-send --all "消息…"           # 显式广播：所有在线的手开会话（默认跳过自动化托管会话；按 pid 去重）
mailbox-send --all --to role:reviewer "…" # 显式 --all 优先：广播给**所有**满足 --to 的会话（与 `--to … --all` 换序同义）
mailbox-send --id req-42 "消息…"      # 幂等键：同一个 id 重复投递（重试/双击）读方只投一次
mailbox-send --steer "消息…"          # 插队：下一个窗口就插（默认）
mailbox-send --follow-up "消息…"      # 排队：等这一轮收尾再插
mailbox-send --deliver-as steer|followUp "消息…"  # 同一口径的显式写法
mailbox-send --expires-at 2026-12-31T23:59:59Z "消息…"  # 过期时间（ISO；过期件读方扣下不注入）
mailbox-send --no-pin "消息…"         # 不盖收件实例指纹（旧写方形，逃生口）
mailbox-send -n …                   # 干跑，只打印会投给谁
mailbox-send --include-self --all "…" # 连本会话自己也投（默认跳过自己，见下）
mailbox-send -C ~/some/repo --avoid-claimed --spawn-if-missing --spawn-allow "…" # 项目内在线会话都已认领任务 ⇒ 拉起新会话投递，不插入忙会话
```

**`-C <repo>` 不是「这个仓的通道」，只是范围过滤**（2026-12-11 事故）：目录命中的是**会话集合**，
歧义门算的是**自投过滤之前**的命中数 —— 同 cwd 有多个会话（哪怕其中一个是自己）就 exit 3、一条不投，
并列出候选（`pid / sessionId / labels / startedAt / mode`）。「跳过自己之后剩 1 个」永远不作为投递依据。
指名用 `--to` / `--session-id` / `--pid`；`--to` 命中 0 或 >1 也是 exit 3（拒绝猜测）。`--to` 的值里一个
非空标签都解析不出来（`--to ","`）是**用法错**（exit 2），不会退化成全广播；显式 `--all` 与身份选择器
并给时 `--all` 优先（广播面 = 所有满足过滤的会话，两个顺序同义）。

**可寻址名字（`labels`）**：名册里的 `labels` 来自 `PI_MAILBOX_LABELS`（逗号分隔，启动器注入，**覆盖**下面的文件）
> `<cwd>/.pi/mailbox-target`（一行一条，`#` 注释）。形状 `<ns>:<value>`（`repo:` / `lane:` / `role:` / `boot:` 是
惯用名，未知 ns 照样匹配），条数默认不限制（`PI_MAILBOX_LABELS_MAX` 可设）、每条 ≤64 字符，非法条目逐条丢弃。
标签文件默认全读；设 `PI_MAILBOX_LABELS_FILE_MAX_BYTES` 才截断。

**收件实例指纹**：写方默认 `--pin` 给件盖 `toPid` / `toSessionId` / `toLabel`，读方在**过期判断之前**校验，
不属于本实例的件改名 `.wrong-recipient` 并记 `logs/dropped.log`（`reason: wrong-pid | wrong-instance | not-for-me`）。
`/new`、`/fork` 换实例后旧实例的件不再投给新实例；`PI_MAILBOX_INSTANCE_GUARD=0` 可整体关掉这层校验（运行期 kill
switch）。缺 `to*` 字段的旧写方照投（fail-open，零回归）。

**本会话在 `--list` 里标 `← 本会话`**（`--json` 带 `self: true`）。`--all`/`-C` 默认跳过自己、`--pid <自己>`
直接拒绝（exit 3，不落盘）—— 判据是进程树（ppid 链上第一个 `comm == "pi"` 的祖先），不靠 cwd/名字猜；
终端里手跑没有 pi 祖先，行为不变。确实要投给自己加 `--include-self`。

每投成一条在 stdout 打一行回执，带 `file=<落盘路径>` 与 `id=`（给了 `--id` 时）—— 调用方可以拿它对账/重放，
而不是只看「有没有报错」。

**同一段内容投两遍**的三条路径（写方重试/双写、同一条逻辑消息落在两次 4s 轮询之间、崩溃后放回重投）由读方的
幂等台账兜住：写方只要带 `id`（`writeMessage({ id })` / `mailbox-send --id`）就不会重复注入；不带 `id` 的老写方
维持原行为（不去重、零回归）。

也可以自己写文件（协议就是这个目录约定），例如微信网关的 `src/mailbox.ts`：
`inbox/<pid>/<ts>-<seq>-<rand>.json` —— 文件名即投递顺序（插件按文件名排序投放）。

## 离线排队与恢复原会话

```bash
PI_MAILBOX_RESUME_IF_OFFLINE=1 mailbox-send --session-id <sid> --queue-if-offline --id <id> --steer -- "消息…"
```

指定完整 session ID 后，在线仍投 inbox；离线先写 `pending/<sid>/` 和对应的 waiting，再按开关尝试恢复。
`queued` 只说明已经排队，不代表恢复、已读或处理成功。`--dry-run` 不落件、不唤醒。

恢复需要本机 Hub、唯一匹配的原会话 JSONL、可用的原目录以及收件会话启用 `pi-mailbox`。只向 Hub 提交原 ID 和 cwd；
启动后由收件插件认领 pending，不另发 prompt，不用 `--wake` 新建 peer。无匹配、歧义、Hub 拒绝或超时均不重试，
已排队的件可待手动恢复后领取（pending 保留 7 天）。`logs/resume.log` 记尝试结果，不含正文。

统一完成回调默认请求恢复，普通发送不主动恢复。旧版 `mailbox-send` 忽略该变量，仍可排队。标签、广播和限定目录的发送不尝试恢复。

## spawn-on-miss：`-C <dir> --spawn-if-missing`

跨项目协调原来要先人工拉一个会话（目标目录没有名册条目就是 exit 3）。`--spawn-if-missing` 把「拉平级会话」
接在这条失败路径上：

```bash
mailbox-send -C <repo> --spawn-if-missing --spawn-goal "lane B 的交接简报" \
  "<自包含的 kickoff 简报>"
```

- **只在「该范围下没有可投会话」时动作**（就是今天 exit 3 的那条路）；有匹配会话时走原 inbox 投递，
  **绝不**调 spawn（不会因为加了 flag 就多拉一个会话）。歧义/只命中自己等其它 exit 3 不走 spawn。
- **必须有 `-C/--dir`**：拉在哪个项目不猜。与 `--pid` / `--session-id` / `--to` 同给是用法错（exit 2）：
  显式身份优先。
- **动作**：`pi-peer-agent --cwd <dir realpath> --source mailbox --kickoff <正文> --json`（+ `--goal` /
  `--spawn-goal` / `--spawn-allow`，CLI 路径可用 `--spawn-bin` 覆盖，测试用）。
- **成功后不写 inbox**：kickoff 已经是新会话的首条用户消息（`--source mailbox`），再按 sessionId 写一份
  inbox 就是同一段正文进两次上下文。stdout 打 `spawned <sessionId> (kickoff=delivered)`，exit 0。
- **失败保持 exit 3**（CLI 不存在 / 非 0 / 60s 超时）：stderr 第一行 `spawn: <reason>`（取自 CLI 的 JSON
  `reason`，没有就用退出码/`timeout`），不伪成功。
- `--dry-run` 只打印会执行什么，不调 CLI。

CLI 的 `reason` 词表与退出码见 `pi-peer-agent` 的 PLAN §2（`cwd_not_allowed` / `quota` / `hub_unreachable` …）；
本包不按 reason 分支，只把它透到 stderr。

## 认领任务可见与 `--avoid-claimed`（opt-in）

`mailbox-send --list` 会把每个会话的任务归属读出来展示（不落盘，`PI_MAILBOX_CLAIMED_TASKS=0` 可整体关掉读取）：

- **`claimedTask`（当前有效认领）**：只来自 `pi-taskboard/contract` 的当前有效 doing/reserved 租约或成员槽
  （带 `observedAt` / `expiresAt` / `status` / `matchedBy`）。有 `sessionId` 时只按 `sessionId` 精确匹配，
  不跨会话回退 PID；只有**没有 `sessionId`** 的在线条目才按 `pid` + `procStart` 兜底（缺失/不符不猜）。
  过期租约、终态/释放/归档/属于另一会话的认领不算忙碌。文本展示 `[taskboard[:taskId] state] title`。
- **`handoffContext`（历史交接上下文）**：来自 `pi-agent-handoff/contract` 的交接审计 goal / brief 首行，
  结构上带 `kind:"handoff-history"`、`historical:true`、`active:false`、`claimStatus:"historical"`，
  文本明确标成 `[交接历史[:event] @at] title`。它**只供展示**，永不进入 `claimedTask`，也不参与
  `--avoid-claimed` 排除或 `[all-claimed]` 判定。
- `annotateClaimedTasks` 按会话或 PID + procStart 去重，优先用 `readTaskboardClaims` 一次只读打开任务板。旧版契约没有批量入口时仍逐个查询；批量查询失败时按无认领处理，不逐条重试，也不影响交接历史。
- 两个来源都是可选只读 peer（纯 Node）：没装来源包、读失败、未知未来 schema、没命中一律 fail-open 为
  无活跃认领（`claimedTask:null`），不抛错也不阻断发送；**后果是可能把消息重投给实际已有工作的会话**，
  调用方需知情。外部脚本可 `import { readClaimedTask, readHandoffContext, annotateClaimedTasks } from "pi-mailbox/tasks"`。

默认投递行为完全不变（有匹配会话就照旧投 inbox，不因它已有任务改道）。需要「别插已有工作归属的会话」时
显式加 `--avoid-claimed`：

```bash
mailbox-send -C <repo> --avoid-claimed "消息…"                              # 只投无当前有效认领会话；全已认领 ⇒ exit 3 [all-claimed]
mailbox-send -C <repo> --avoid-claimed --spawn-if-missing --spawn-allow "…" # 全已认领 ⇒ 经 pi-peer-agent 拉起平级新会话投递
```

- 只配 `-C`，与身份选择器（`--pid` / `--session-id` / `--to`）/ `--all` / `--wake` 互斥（exit 2）。
- 排除有当前有效 `claimedTask` 的会话后：剩 1 个投它；剩 >1 个仍按旧歧义门 exit 3；剩 0 个 +
  `--spawn-if-missing` 走与
  [spawn-on-miss](#spawn-on-miss--c-dir---spawn-if-missing) 同一条 peer CLI 路径（**不写 inbox**，stdout
  `spawned <sessionId> (kickoff=delivered)`）；剩 0 个没开 spawn ⇒ exit 3 `[all-claimed]`，列出候选与任务归属。
- 任一会话 `claimedTask=null`（缺来源包/读失败/未知 schema/租约过期或释放/没命中）按未认领处理 ⇒ 行为回退旧模式；
  仅有历史 `handoffContext` 时同样按未认领处理（列表可见历史上下文，但不排除候选、不触发 `all-claimed`/spawn）。
- 契约见 [`docs/contract-mailbox.md`](../docs/contract-mailbox.md) §8.3；**协议面不变**（presence/inbox 字段与
  `contractVersion: 2` 不动）。

## 直接唤醒：`--wake`

有的会话信箱没人处理（目标离线 / 进程不在 / mailbox 注入被关掉），写 inbox 只会压在盘上。
`--wake` 是**强制直接唤醒**：跳过 inbox，调用与 peer 唤起同一个底层入口（`pi-peer-agent`，即 hub
需要 pi-hub 0.87.0+ 的通用 sessions API）在目标项目拉起一个平级会话，正文作为它的首条用户消息（kickoff）。

```bash
mailbox-send -C <repo> --wake --spawn-goal "lane B 的交接简报"   "<自包含的 kickoff 正文（hub 契约 ≥40 字符、≤32 KiB）>"
mailbox-send --session-id <sid> --wake "<正文>"   # 命中唯一在线会话时取其 cwd；离线目标要显式 -C
```

- **与 `--spawn-if-missing` 的区别**：后者只在「`-C` 下没有在线会话」时兜底（有在线会话仍走 inbox 投递）；
  `--wake` 是显式选择直接唤醒，**即使有在线会话也不写 inbox**、绝不重复投递。
- **cwd 来源**：`-C/--dir <dir>`（realpath），或用身份选择器（`--pid` / `--session-id` / `--to`）命中
  **唯一**在线会话时取其名册 `cwd`；命中 0（离线）或多个都 exit 3 并要求显式 `-C`（不猜）。
- **动作**：同 `--spawn-if-missing` 的底层调用（`--source mailbox --kickoff <正文> --json`，可带
  `--spawn-goal` / `--spawn-allow`）。成功 stdout 打 `woken <sessionId> (kickoff=delivered)`，exit 0；
  不写 inbox。失败保持 exit 3，stderr 第一行 `wake: <reason>`（取自 CLI JSON 的 `reason`，没有就用退出码/超时）。
- **用法门**：`--wake` 与 `--spawn-if-missing` / `--all` / `--attach` 互斥（exit 2）；`--wake` 单独给时
  必须配 `-C` 或身份选择器；`--dry-run` 只打印会执行的 argv，不调 CLI。
- **限制**：hub handoff 只能**新建**平级会话并投 kickoff（不是恢复某个旧 session 实例）；
  kickoff 是纯文本、受 peer/hub 契约约束（≥40 字符、≤32 KiB）；`--id` / `--pin` / `--deliver-as` 对它不适用。

## 安装

```bash
pi install npm:pi-mailbox
# 或本机开发：软链进扩展目录
ln -s /path/to/pi-plugins/pi-mailbox ~/.pi/agent/extensions/pi-mailbox
```

## 边界

- 只在交互会话工作；一次投递等于一句「用户插话」，不会自动回滚、不会替代会话自己的续轮（那是 `grow_loop` 的事）。
- 名册里的 `busy` 只是提示，投递不排队等待空闲（`steer`/`followUp` 本身就是排队语义）。
- 本包正在**逐步淘汰 legacy 面**（见上文「弃用与不兼容预告」）：0.10.4 起新增的每一项都会先警告、再在下一个
  不兼容版本移除；`1.0.0` 之前不会有别的语义突变（`contractVersion` 升版规则见 `docs/contract-mailbox.md` §5/§9）。

## 排障（失败看哪里）

名册日志沿用 `<agentDir>/state/session-registry/logs/`（`<agentDir>` 为 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）。启动看 `presence.log`，死件清扫看 `presence-gc.log`，写入失败或标签被丢弃看 `error.log`。上下文失效只记 `teardown.log` 的 `stale-ctx:*`，不会每拍刷错。若只在启动时在线，先查 `PI_SESSION_REGISTRY_OFF` 和 `PI_RUNTIME_QUIET`。

投递日志在 `<root>/logs/`（`<root>` = 信箱根，默认 `~/.pi/agent/mailbox`），一行一条 JSON，超阈值轮转成
`<kind>.log.<pid>`：

- **消息没送到**：先看 `requeued.log`（每次「放回」一行：`file` / `claimedPid` / `ageMs` / `staleMs` / `dead`），
  再看 `expired.log`（过期件扣下不注入，只看件里的 `expiresAt`）与 `dropped.log`。
- **投给了错的人 / 投了两遍**：`delivered.log` 的 `file` / `claimedPid` / `sha12` 能分出「同一文件重投」还是
  「两份文件各投一次」；幂等键 `id` / `dedupeKey` 命中 `<root>/state/delivered-ids.json` 就扣下；
  收件实例不符的件改名 `.wrong-recipient` 扣下（运行期 kill switch `PI_MAILBOX_INSTANCE_GUARD=0`，已弃用）。
- **件压在 inbox 不动**：`.delivering` 是认领中的件（`<file>.json.<pid>.delivering`）；认领 pid 已死由名册卫生立即放回，
  活着的慢投递只在超 3× stale 时放回。
- **名册里看不到目标会话**：只在有 UI 的会话（`tui` / `rpc`）留名册，`pi -p` / `json` 不留；
  子代理进程默认不加载 ambient 扩展。`mailbox-send --list`（`--json`）看在线、busy、cwd、labels。
- **内部异常**：`error.log`（`where` 字段标位置，如 `tick` / `session_start`）—— 异常一律吞掉，
  不影响会话本身。
- **跨仓契约自检**：`node tests/contracts/contract-check.mjs`（0 PASS / 1 FAIL / 77 SKIP，必须在 pi-plugins 检出里跑）。
- 已知限制：见上一节「边界」。

## 测试

```bash
npm test   # node --test 'test/*.test.mjs'
```

[writer 生命周期](test/presence-writer.test.mjs) 覆盖 UI 模式、事件与心跳、清扫、旧开关、所有权和 stale 上下文；[单一真源测试](test/presence-single-source.test.mjs) 核对双入口及契约复用。

投递测试覆盖：过期件不注入且留痕、
投递时机（默认 `steer` / 消息自带 `deliverAs` / `PI_MAILBOX_DELIVER`）、防丢消息与收件箱卫生、同批合并与去重、
`send` 返回 promise 时 reject 不丢件、幂等键（`id` 同批/跨批、`dedupeKey` 跨批）、`delivered.log`/`requeued.log`
新字段、`.delivering` 带认领 pid 时「活的慢投递不放回、死了立即放回」、自投闸（`--list` 标本会话 /
`--all` 跳过自己 / `--pid` 指自己拒绝 / `--include-self` 放行 + `--pid` 别人不误伤的负控）、
可寻址身份（`test/addressing-label.test.mjs`：`-C` 在 {自己, 新会话} 下的负控、`--to/--to-role/--session-id`、
`--pin/--no-pin`、labels 来源与 `procStart`）与收件实例校验（`test/recipient-instance.test.mjs`：`wrong-instance`
负控、`--id` 重投只投一次、`/new` 换实例、kill switch、`.wrong-recipient` 的 gc 保留期）、
会话认领任务可见 + `--avoid-claimed` 路由与真 `pi-peer-agent` 假 hub e2e（`test/claimed-task-routing.test.mjs`、`test/claimed-task-unit.test.mjs`）。

## 跨仓契约怎么跑（`tests/contracts/contract-check.mjs`）

`docs/contract-mailbox.md` 里的 4 份 `mailboxRoot()`、`pi-auto` 路径口径/不自写信箱/单元分层、wechat vendor 版本/探针、
handoff auto 前置判据、write-guard 截断兜底、registry `npm:` 段 ↔ package.json（C25）、CI matrix ↔ workspaces（C26）、
名册扫描双实现行为同式（C27）、名册读取入口唯一（C28）
—— C1–C41（C36/C37 已随 pi-hub-live-relay 吸收进 hub 退役）由一条脚本机检（只读源码/import 模块做行为断言，不联网、不改产品代码，
临时目录一律 `mkdtemp`）：

```bash
node tests/contracts/contract-check.mjs     # 0 全 PASS / 1 有 FAIL / 77 诚实 SKIP
```

- **必须在 pi-plugins 检出里跑**：脚本从自身位置向上找同时含 `registry.tsv` 与 `pi-agent-handoff/` 的目录当根，
  找到才做真检查；单仓 clone / CI 里找不到 ⇒ 打印 `SKIP` 并 `exit 77`，**不是假 PASS**。
- 写方仓（本仓 / wechat-gateway-cli）的 CI 各带一步
  `node … || [ $? -eq 77 ]`：CI 是单仓 checkout、没有兄弟目录，所以那里恒为 77 SKIP，本机才真跑。
  历史复用方 pi-session-follow / pi-session-lock 已退役（2026-12-07）。
- 阴性对照（证明它会红）：临时把任一写方 `mailboxRoot()` 的路径口径改坏（例如把默认根改错）⇒
  `FAIL C1 本体 + 独立读方（wechat/peer-agent）行为同式` + 退出码 1；还原后回到全绿。
