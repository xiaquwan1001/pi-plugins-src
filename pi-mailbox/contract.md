# pi-mailbox 文件契约（contractVersion: 1）

> 真源：本文件。3 个写方 + 1 个读方（`index.ts`）都指这一份；改字段先改这里，再改写方。
> **2026-12-07 起 `pi-auto` 不再是写方**：它叫醒自己所在会话走 `pi.sendUserMessage`（进程内直投，见其 README）。
> 下文 `from: "pi-auto"` 的合并/去重/换会话扣件语义只对**旧版 pi-auto（≤1.x）**生效，保留读侧代码兼容，
> 新代码不要再依赖这些分支。
> 读方在 `session_start` 会跑一次自检（`selfCheckMailbox()`）：目录可创建 + presence 可解析 +
> presence 里的 `contractVersion` 与本读方一致。**只有真失败**（目录不可创建 / presence 不可解析 /
> 缺必填字段 / 版本字段非整数）才 `ui.notify` 一次并写 `logs/error.log`；版本漂移（缺字段、旧版本、
> 更新的版本）只写 `logs/contract-selfcheck-note.log`，不弹窗、不计入失败。**绝不抛异常**。
> 自检只看**活 pid** 的名册条目（死 pid 的残留文件算垃圾，不算契约漂移）。

## 0. 信箱根（唯一解析口径）

```
PI_MAILBOX_DIR          # 唯一正式名（优先）
PI_AUTO_MAILBOX_DIR     # 旧名，只读别名（deprecated）
PI_WECHAT_MAILBOX       # 旧名，只读别名（deprecated）
~/.pi/agent/mailbox      # 默认根（前面都没设时）
```

优先级严格自上而下。默认根**不跟** `PI_CODING_AGENT_DIR`（保持现状，不迁移任何已有数据）。
取值里的 `~` / `~/…` 前缀**都展开成 home**（`src/paths.mjs:expandHomeTilde()` = `os.homedir()`）；`~user` 形式不支持，原样返回。

各语言的实现（必须同式）：

| 侧 | 位置 | 入口 |
|---|---|---|
| 读/写（唯一实现） | `pi-mailbox/src/contract.mjs`（出口 `pi-mailbox/contract`；纯 JS + `contract.d.mts`，安装态可被纯 Node import） | `mailboxRoot(env = process.env)` / `readPresence()` / `writeMessage()` / `atomicWriteJson()` / `rotateLog()` |
| 读（插件） | `pi-mailbox/index.ts` | re-export `mailboxRoot()`（扩展装配与事件在这里） |
| 写（CLI） | `pi-mailbox/bin/mailbox-send`（Node，2026-12-07 起不再是 Python） | `import { writeMessage } from "pi-mailbox/contract"` |
| 读（独立实现，只定位名册） | `pi-wechat-gateway/src/config.ts` | `mailboxRoot(env)` / `loadConfig().presenceDir`（故意不依赖 pi-mailbox；2026-12-07 起该仓不再写信箱，只用它读 `presence/`） |
| 写（转出） | 历史复用方已退役（2026-12-07）：原 `pi-session-follow/lib/mailbox.js`、`pi-session-lock/core.mjs` | — |
| 写（外部） | 任意脚本（托管会话的启动器、watchdog、手工 nudge） | 同上优先级的目录 |

根下四个子目录：`presence/`、`inbox/`、`logs/`、`state/`。
`state/` 只由**读方**写（投递台账 `delivered-ids.json`，见 §2 语义 9），写方不需要知道它。

## 1. `presence/<pid>.json` —— 在线名册（一个会话一份，每 15s 刷新，退出删除）

唯一写方：`pi-mailbox/index.ts`（`writePresence()`）。它同时是唯一清扫方：死 pid 的 `<pid>.json`
由 `collectPresenceGarbage()` 删掉（判据 = pid 已不在 且 mtime 超过 5 分钟宽限期；活 pid 与其名册一律不动）。

| 字段 | 必填 | 类型 / 取值 | 说明 |
|---|---|---|---|
| `pid` | ✅ | number | 写名册的进程 pid（也是文件名） |
| `contractVersion` | ✅ | `1` | 本契约版本；缺失或 ≠ `1` 见 §5（提示，不阻断） |
| `cwd` | ✅ | string | 会话工作目录（微信网关按它 + `slugFor` 路由） |
| `heartbeatAt` | ✅ | ISO-8601 UTC（`...Z`） | 心跳；超过 90s 视为僵尸（读方口径） |
| `busy` | 可选（写方总是写） | boolean | 是否正在跑一轮（会话锁据此判「在线且正在跑」）；缺 = 按「未知」处理 |
| `boot` | 可选（写方总是写） | boolean | 是否自动化托管（被启动器拉起的 `boot-*` 会话）；`mailbox-send` 默认跳过；缺 = 按「未知」处理 |
| `sessionId` | 可选 | string | |
| `sessionFile` | 可选 | string \| null | |
| `name` | 可选 | string \| null | 会话名 |
| `mode` | 可选 | `"tui"` \| `"rpc"` | 留名册的模式 |
| `bootSession` | 可选 | string \| null | `PI_BOOT_SESSION_ID`，否则 `PI_HUB_BOOT=1` 时固定为 `"hub-boot"`，都没有则 `null`（见下「boot 标记表」） |
| `tmux` | 可选 | boolean | |
| `delivered` | 可选 | number | 本进程已投递条数 |
| `startedAt` | 可选 | ISO-8601 UTC | |

**读方必须容忍的**：只有 `pid` / `cwd` / `heartbeatAt` 是历史读方（`pi-wechat-gateway` 的
`Presence` 类型、`mailbox-send`、`core.mjs:readPresence`）真正依赖的；其余字段缺失按「未知/默认」处理，
不得因此丢弃整条名册。

**代码判据就是这三个**：`PRESENCE_REQUIRED = ["pid", "cwd", "heartbeatAt"]`（`pi-mailbox/src/presence.mjs`，
`contract.mjs` 的自检按它判「缺字段」⇒ 这一条才是 `problems` 口径）。本表的**必填**列只表示「缺失会不会
让读方把它当失败」，`busy` / `boot` 标「可选（写方总是写）」：写方（`pi-mailbox/index.ts`）每次都写，
但读方**不许**因为缺这两个字段丢弃名册或判契约失败。

### boot 标记表（`boot` / `bootSession` 的判据）

写方（`pi-mailbox/index.ts`）按环境变量现算，读方不得自己猜：

| env | 生产者 | `boot` | `bootSession` |
|---|---|---|---|
| `PI_HUB_BOOT=1` | 外部 hub 项目开机拉起子进程时设（**唯一有生产者的一个**） | `true` | `"hub-boot"`（固定名；没有会话级 id 可拿） |
| `PI_BOOT_SESSION_ID` | 无（历史读侧兼容名） | `true` | 取它的值（优先于 `hub-boot`） |
| `PI_RUN_DIR` / `PI_GUARD_DIR` | 无（0.x 退役工具的旧名，只读兼容） | `true` | — |
| 都没有 | — | `false` | `null` |

`PI_HUB_BOOT` 是开关位，**只认字面量 `"1"`**（`0`/其它值不算）；其余三个历史名按「非空即真」。
同一口径也出现在消费侧：`pi-agent-handoff` 的 `isBootSession()`（`src/config.ts` 的 `BOOT_ENV` 认这五个名字）
与 `pi-auto` 的开机简报（只认 `PI_HUB_BOOT=1` 这一条闸）。

## 2. `inbox/<pid>/*.json` —— 收件箱（一条一个文件，文件名排序 = 投递顺序）

一个文件 = 一条消息。文件名用 `<毫秒时间戳>…` 前缀（便于排序与去重比较），内容为 JSON 对象：

| 字段 | 必填 | 类型 / 取值 | 说明 |
|---|---|---|---|
| `text` | ✅ | string（非空） | 注入的正文；空/纯空白 ⇒ 读方直接删掉，不投 |
| `from` | ✅ | string | 来源标识；`"pi-auto"` 有特殊语义（见下） |
| `ts` | ✅ | ISO-8601 UTC | 写方声明的时间（见 §3） |
| `id` | 可选 | string（≤128） | 发送方幂等键：读方把已投过的 `id` 记进 `state/delivered-ids.json`（24h / 环形 1000 条），再见到同 `id` 的件直接扣下（改名 `.dropped` + 记 `logs/dropped.log`，`reason: "duplicate-id"`）。**缺失 = 不去重**（老写方零回归）；空白/超 128/非字符串按「没写」处理（丢去重能力，不丢消息） |
| `expiresAt` | 可选 | ISO-8601 UTC | 过期即扣下（改名 `.expired` + 记 `logs/expired.log`），不执行；缺失 = 不过期，格式写错按「不过期」 |
| `cwd` | 可选 | string \| null | pi-auto 专用：这条属于哪个工作目录 |
| `kind` | 可选 | `timer` \| `nudge` \| `idle` \| `handoff` \| null | pi-auto 专用：类别 |
| `dedupeKey` | 可选 | string \| null | pi-auto 专用：同 key 的未投递件只留一条 |
| `deliverAs` | 可选 | `"steer"` \| `"followUp"` | 投递时机（见读方语义 6）；缺失 = 跟读方默认（`steer`） |
| `attachments` | 可选 | `Array<{ path: string; mimeType?: string; name?: string }>` | 附件路径引用（见读方语义 8）：只写路径、不传二进制；缺失/空数组 = 老行为（纯文本，零回归） |

读方语义（`planDelivery()` + `drainInbox()`）：

1. **全额投递**：非 `from === "pi-auto"` 的来源（微信、session-lock、外部脚本）一律原样逐条投递。
2. **合并**：同一批到达（同一轮扫描）的多条 `pi-auto` 消息合成一条投递，只起一轮。
3. **去重**：`from === "pi-auto"` 且 `dedupeKey` 相同的多条，只留最新（先比 `ts`，`ts` 相同比文件名）。
4. **过期**：`expiresAt` 已过 ⇒ 扣下留证。
5. 解析失败 ⇒ 改名 `.bad` 并记 `logs/error.log`（不静默丢）。
6. **投递时机（`deliverAs`，2026-12-05 新增）**：默认 `steer` —— 会话忙时在**下一个窗口**
   （当前 assistant turn 的工具调用跑完、下一次 LLM 调用之前）就进上下文，不等 agent 正式收尾；
   会话空闲时两种模式都立即起一轮，没有区别。发送方需要「等这一轮干完」时才写 `"followUp"`
   （pi-auto 的 `handoff` 就是这种）。优先级：消息 `deliverAs` > 环境变量 `PI_MAILBOX_DELIVER`
   > `steer`；写错的值当没写（不丢消息）。
   **同一批合并的 pi-auto 消息取保守口径（2026-12-07）**：批里只要有一条解析为 `followUp`，整批按 `followUp`
   投递；全都是 `steer` 才 `steer`（不按「最后一条」定）。单条消息不受影响（各自 `resolveDeliverAs`）。
   为什么保守：pi-auto 里写 `followUp` 的只有 `handoff`（「等这一轮干完再交接」），同批晚到的
   `timer` / `bg` / `idle` 是 `steer`（下一个窗口就插）；按「最新一条」定就会把「等本轮收尾」抬成
   「插进当前轮」，让 agent 半途扔下手上的活去写 brief。反过来把 `steer` 抬成 `followUp` 至多晚到本轮收尾，不误事。

为什么要区分：全口径 `followUp` 会让「后台命令结束」这类通知排在一整轮长活后面，信箱积压、通知过期
（实测等了一整轮）；`steer` 才是「下一个窗口就插」的口径。

7. **换会话扣旧交接件（2026-12-06 新增；2026-12-07 起只对旧版 pi-auto ≤1.x 生效）**：`session_start` 且 `reason` 为 `"new"` / `"fork"`（换会话实例；
   `startup` / `reload` / `resume` 不算）时，本收件箱里 `from === "pi-auto"` 且 `kind === "handoff"` 的件改名
   `<name>.json.stale` 并记 `logs/dropped.log`（`reason: "stale-after-session-replacement"`），**不投递**。
   其余 `kind`（`timer` / `bg` / `idle` / `nudge` / `null`）与所有非 `pi-auto` 来源**一律不动** ——
   它们是给新会话的合法唤醒。收件箱缺失/单件不可解析时静默跳过（不抛），`.stale` 与
   `.bad`/`.expired`/`.dropped`/`.rejected` 同保留期清理。
   为什么：信箱按 `inbox/<pid>/` 分箱，而 `/new` 与 pi-auto 交接换会话是**同进程换实例**（pid 不变），
   上一会话那条「本会话别再开新活、去写 brief」会投给新会话，诱发第二次交棒 —— 那件事已经发生了。
   上面这条**不只靠文件名**：`drainInbox()` 另有一道内容级守卫 —— 本进程换过会话（`session_start` 且
   `reason ∈ {new,fork}`，记下次时刻 `replacedAt`）时，投递前先比 `ts < replacedAt`，命中同样改名 `.stale`
   并记同一条 `reason`，并在**同一次 drain 里**跳过。判据只看 `from` / `kind` / `ts` 与换会话时刻，
   **与文件名、是否被认领过（`.json` / `.json.delivering`）无关** —— `.delivering` 在 10 分钟后被 requeue
   放回 `.json` 时仍会被扣下（否则那道文件名口径只管到下一次投递）。

8. **附件路径引用（`attachments`，2026-12-08 新增；兼容变更，版本不变）**：`path` 是绝对路径引用，
   读方把它变成模型能看的输入，**不复制字节、不把二进制写进信箱**：
   - **路径白名单（双根）**：`path` 必须落在 `mailboxRoot()` 子树或上传目录白名单子树内：
     - `PI_HUB_UPLOAD_DIR` 设了 ⇒ 白名单**只有它一个根**（外部 hub 项目显式 export 后的单源形态）；
     - 未设 ⇒ **双根**：`<agentDir>/uploads`（本包自己的默认根，`agentDir()` = `PI_CODING_AGENT_DIR`
       或 `~/.pi/agent`）与 `~/.cache/pi-hub/uploads`（外部 hub 项目的上传根，**兼容读**）。
       双根是**契约的永久形态**，不是过渡：hub 的 attached 模式把附件路径投给**桌面自己开的** pi 会话，
       那些会话不是 hub 拉起的子进程、继承不到它的环境变量，只能靠这个根认出 hub 落的文件。
       hub 显式 export `PI_HUB_UPLOAD_DIR`（2026-12-09 已落地：`pi-hub install` 写入 `hub.env` + unit）
       只让 hub 拉起的会话走单根；不影响未设 env 的会话。
     读方 `fs.realpathSync` 解析后**比前缀**
     （挡 `../` 穿越与符号链接绕过）；相对路径一律拒绝。`mimeType` 缺省按扩展名猜
     （`.png` / `.jpg` / `.jpeg` / `.gif` / `.webp` / `.bmp` / `.heic`）。
   - **失败只降级、不整条丢**：不在白名单 / 不存在 / 不是普通文件 / 单附件超过 32MB（与写方的落盘上限同口径）/ 读失败 ⇒ 该条降级为正文引用 `[附件] <path>`，并记一行
     `logs/error.log`（`where:"attachment"` + `reason`）；**不让整条消息 `.bad`**，其余附件与正文照常投递。
   - **读方不复制字节**：图片只在本次注入的 content 数组里持有一份 base64（pi 原生 `ImageContent`）；
     非图片不进 content（pi 没有通用文件附件输入），只在正文尾部追加 `[附件] <path>`；无 `attachments`
     字段时仍注入纯字符串，与改动前完全一致。
9. **幂等键（`id` / `dedupeKey`，2026-12-09 新增；兼容变更，版本不变）**：读方维护一份投递台账
   `<root>/state/delivered-ids.json`（原子写；写不进去只记 `logs/error.log`，**不阻断投递**），只记
   **投递成功**的件（放回/失败不记）。两条判据都在「认领之后、注入之前」：
   - **`id`**（任意来源）：24h 内已投过同 `id` ⇒ 扣下留证，`logs/dropped.log` 的 `reason: "duplicate-id"`。
     同一批里出现两份同 `id` 时，第二份**等第一份投成才扣**（第一份失败/未定论就放回）—— 否则副本先被扣、
     原件一失败这条消息就彻底没了。
   - **`dedupeKey`**（只对 `from: "pi-auto"`，台账键 `pi-auto:<key>:<sha12(text)>`）：**跨批**去重窗口 10 分钟
     （与「认领超时放回」同量级），命中同样扣下，`reason: "duplicate-key"`。单批内的同 key 去重仍走语义 3。
     **键里带正文指纹**（`sha12(text)` = `sha256(text)` 前 12 位）：只压**逐字重复**（写方重试/双写、同一条消息落在
     两次 4s 轮询之间）；同 key 但正文不同的两条是两次独立的消息，都投（pi-auto 的 `dedupeKey` 是稳定的，
     如 `timer:<cwd>` —— 只按 key 记窗口会把同 cwd 的第二个 timer 唤醒误扣）。
   上限：`id` 与 `dedupeKey` 各 1000 条环形（各按自己的 TTL 剔除）。
   为什么：认领是原子 `rename`（不会并发重复投），但「写方重试/双写两份文件」「同一条逻辑消息落在两次 4s
   轮询之间」「认领进程崩溃后 gc 放回重投」三条路径都会让同一段内容进上下文两次 —— 它们都不共享内存状态，
   只有落盘台账拦得住。

## 3. 时间戳口径

- **写方一律写 ISO-8601 UTC，毫秒精度，带 `Z`**：
  `new Date().toISOString()`（本仓全部写方，含 Node 版 `bin/mailbox-send`；Python 旧版写的是
  `datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00","Z")`，形状相同，
  如 `2026-12-05T15:00:00.123Z`）。
- 读方解析到**没有时区**的历史写法（`2026-12-05T23:40:00`）时，按**本地时间**解释
  （`Date.parse` 的行为；`bin/mailbox-send` 旧版这么写过）。
- 文件名里的毫秒前缀仅供排序，**不是**权威时间；权威时间是 `ts`。

## 4. 写方清单（新增写方 = 先改本文件）

| # | 写方 | 写什么 | 目录来源 |
|---|---|---|---|
| 1 | `pi-mailbox/bin/mailbox-send`（Node） | `inbox/<pid>/*.json`：`text` / `from` / `ts`（+ 可选 `deliverAs` / `attachments`，附件只写路径） | `mailboxRoot()` |
| 3 | 历史复用方已退役（2026-12-07）：原 `pi-session-follow/lib/mailbox.js:sendToMailbox` | — | — |
| 4 | 外部脚本（托管会话的启动器、watchdog、手工 nudge） | `inbox/<pid>/*.json` 或读 `presence/` | 自行按 §0 解析 |

唯一写 presence 的是 `pi-mailbox/index.ts`（走 `contract.writePresenceFile()`）；其余写方只写 inbox（+ 读 presence）。

## 5. 未知字段与版本策略

- **未知字段一律容忍、不得丢弃重建**：读方按需取字段，写回时不重写别人的文件（本协议只有「读 → 改名/删」，
  不存在原地改写的路径）。
- `contractVersion` 只出现在 presence 里。读方分两条通道（`SelfCheckResult`）：
  - `problems` = **真失败**：目录不可创建 / presence 不可解析 / 缺 `pid|cwd|heartbeatAt` / 版本字段有值但不是整数。
    一次 `ui.notify` + `logs/error.log`（`where:"contract-selfcheck"`），然后**照常工作**（不阻断投递）。
  - `notes` = **非失败提示**：缺 `contractVersion`（兼容期/旧写方）、版本是整数但 `<` 或 `>` 本读方。
    只记 `logs/contract-selfcheck-note.log`，**不弹窗、不计入 `ok=false`**。
    理由：滚动升级期活着的旧进程会一直写旧名册（每 15s 重写），按失败处理就是每次 reload 弹一次且永不消失。
- 加字段 = 兼容变更，`contractVersion` 不变；改名/改语义 = 升版本，并在本文件记一条变更。

## 6. 日志字段（`logs/*.log`）

一行一个 JSON（`src/log.mjs:logLine()`，自动带 `ts` / `pid`）。**只在读方写，写方不需要写日志**；
调查/复盘时这些字段是唯一的现场，字段名一旦改就按改名处理（先改本表再改代码）。

| 日志 | 触发 | 字段 |
|---|---|---|
| `delivered.log` | 注入成功一条（含合并批） | `from` / `deliverAs` / `chars` / `items`（本条消费了几件）/ `attachments` / `text`（前 200 字符）/ **`file`** / **`claimedPid`** / **`sha12`** |
| `dropped.log` | 扣下一件 | `file` / `reason` / `attachments`；`reason` 取值见下 |
| `expired.log` | `expiresAt` 已过 | `from` / `expiresAt` / `text` |
| `requeued.log` | gc 放回超时认领 | `file`（原文件名含 `.delivering`）/ `claimedPid` / `ageMs` / `staleMs` / `dead` |
| `error.log` | 解析/注入/写台账失败 | `where`（`parse` / `sendUserMessage` / `sendUserMessage-async` / `delivered-ledger` / `contract-selfcheck` …）+ `error`；异步注入失败那一行（`where: "sendUserMessage-async"`）带 `file`（死信的 inbox 文件名）与 `message`（宿主给的错误文本），**不记正文** |
| `teardown.log` | 会话收尾 | `reason` = 宿主给的 `event.reason`（`reload` / `quit` / `new` / `fork`…），没有 event 时 `"shutdown"` |

`delivered.log` 的三个新字段（2026-12-09）——**为的是把「同一段内容投两遍」的形态一眼分开**：

- **`file`**：本条投递消费的 inbox 文件名。`items:1` 时是字符串，合并批（`items>1`）时是文件名数组。
  「同一文件被投两次」（超时放回后重投）与「两份不同文件各投一次」（写方重试/双写）只能靠它区分。
- **`claimedPid`**：认领这一件的进程 pid，取自 `.delivering` 文件名的 pid 段（`x.json.<pid>.delivering`；
  合并批记第一条）。与行内的 `pid`（写日志的进程）不同：`pid` 是本轮 drain 的进程，`claimedPid` 是**当初**认领它的进程。
- **`sha12`**：`sha256(text)` 前 12 位十六进制。`text` 只存前 200 字符，用它做「同文本」统计会产生假重复
  （不同正文的前缀巧合）；判等一律用 `sha12`。

`dropped.log` 的 `reason` 取值（新增两个 2026-12-09：幂等键）：

| reason | 含义 |
|---|---|
| `stale-after-session-replacement` | 换会话（`new`/`fork`）前的 pi-auto `handoff` 件（见 §2 语义 7） |
| `dedupe:<key>` | 同一批里同 `dedupeKey` 的旧件（见 §2 语义 3） |
| `duplicate-id` | 台账里已有同 `id`（24h 内投过）⇒ 写方重试/双写的副本；行内带 `file` / `id` / `sha12` |
| `duplicate-key` | 台账里 10 分钟内投过同 `pi-auto:<dedupeKey>:<sha12(text)>` ⇒ 跨批重复件（只压逐字重复）；行内带 `file` / `dedupeKey`（= 台账键，含 sha12 后缀）/ `sha12` |

`requeued.log` 的 `dead`：认领 pid 是否已死（`kill(pid, 0)` 判据同 `pidAlive()`：`ESRCH` 算死、`EPERM` 算活）。
`true` = 认领进程没了（真残留）；`false` = 认领者还活着但件躺得太久（> `staleMs`）。旧格式 `.delivering`
（无 pid 段）没有认领 pid，`claimedPid` 退回 inbox 目录名、`staleMs` 仍是 `DELIVERING_STALE_MS`（10 分钟）。

### `.rejected` —— 异步投递失败的死信（2026-12-09）

证据后缀多一个 `.rejected`（`x.json.rejected`，与 `.dropped` 同族：由读方改名、不带 pid 段）：

- **谁改名**：`drainInbox()` 的异步分支 —— `send` 返回 thenable 且**最终 reject** 的那一件。合并批被拒时，
  整批**每份文件各改名一次**（各自一个 `.rejected`），也是每件一次 `onRejected` 回调。
- **同批同 `id` 的副本一起死信**：同批里同 `id` 的第二份先被 hold（等第一份的结果落定才判）；
  第一份被 reject ⇒ 副本也改名 `.rejected`，`logs/error.log` 另记一行 `where: "held-duplicate-rejected"` + `file` / `id`。
  为什么：第一份可能已入队，副本放回原件名就等于下一轮把**同一段正文**再发一遍。
  反过来第一份投成了 ⇒ 副本按 `duplicate-id` 扣下；第一份**还没定论**（promise 在飞）⇒ 副本原地不动，不提前放回。
- **例外：stale-ctx 不死信**（与同步抛错路径同口径）：reject 的错误文本命中 `isStaleCtx()`
  （`/stale after session replacement or reload/i`，即换会话/重载后 ctx 已失效）时，件**放回原件名**
  （`x.json`，留给新会话），不写 `.rejected`、不调 `onRejected`，只调一次 `DrainDeps.onStaleContext()`。
  理由：这条根本没进任何会话，不属于「可能已入队」。
- **为什么不放回**：宿主可能「已入队后又 reject」（压缩期拒绝提交）；放回原名就等于下一轮再投一遍，
  同一段内容进上下文两次。宁可让人看见失败，也不留一个可能已入队的件。**代价：不自动重试**。
- **怎么被看见**：`logs/error.log` 一行 `where: "sendUserMessage-async"` + `file` + `message`（不含正文）；
  扩展另接 `onRejected` → `ctx.ui.notify("信箱投递失败，已留证 .rejected：<file>（<error>）", "error")`
  （`<error>` 是宿主给的错误文本，实现取 `String(error)`；没有 UI 时只剩日志）。
- **保留期**：与 `.bad`/`.expired`/`.dropped`/`.stale` 同档（`GARBAGE_AGE_MS`，7 天）后由 `collectInboxGarbage()` 删除。

## 7. 变更记录

| 日期 | 版本 | 变更 |
|---|---|---|
| 2026-12-05 | 1 | 首版：统一信箱根（`PI_MAILBOX_DIR` 推定，旧名降级为别名）+ 两类文件字段表 + 5 写方清单 |
| 2026-12-05 | 1 | 加可选字段 `deliverAs`（兼容变更，版本不变）：投递时机从全口径 `followUp` 改为默认 `steer`，发送方可逐条回退 |
| 2026-12-06 | 1 | 读方语义加第 7 条（兼容变更，版本不变）：换会话（`reason` 为 `new` / `fork`）时把本收件箱里 `from:"pi-auto"` + `kind:"handoff"` 的件改名 `.stale` 并记 `logs/dropped.log`（`stale-after-session-replacement`），其余 kind 不动；新增证据后缀 `.stale` |
| 2026-12-07 | 1 | 读方语义第 6 条改口径（兼容变更，版本不变）：同批合并的 pi-auto 消息从「取最新一条的 `deliverAs`」改为**保守**口径——批里有一条 `followUp` 即整批 `followUp`，全 `steer` 才 `steer`（单条不受影响）；`planDelivery()` 的 `merged` 带出整批时机，`drainInbox()` 直接用它 |
| 2026-12-07 | 1 | **写方清单去 pi-auto**（pi-auto 2.0 自唤醒改走 `pi.sendUserMessage`，不再写 inbox）；`from:"pi-auto"` 的合并/去重/换会话扣件分支降级为旧版兼容（读侧代码保留，语义不再演进） |
| 2026-12-08 | 1 | 加可选字段 `attachments`（兼容变更，版本不变）：附件路径引用（白名单根 + 32MB 闸 + 失败降级为正文引用），读方把图片复用 pi 原生 `ImageContent` 注入，不复制字节；`bin/mailbox-send` 加 `--attach` / `--attach-mime` |
| 2026-12-09 | 1 | presence 表的必填口径写实（兼容变更，版本不变）：`busy` / `boot` 从 ✅ 改为「可选（写方总是写）」，并在「读方必须容忍的」里点明代码判据是 `PRESENCE_REQUIRED = pid/cwd/heartbeatAt`（此前表说必填、代码不判，读方按表实现就会误杀旧名册） |
| 2026-12-09 | 1 | 加可选字段 `id`（兼容变更，版本不变）+ 读方语义 9（投递台账 `state/delivered-ids.json`：`id` 24h / `pi-auto:<dedupeKey>` 10 分钟，各自环形 1000 条）+ 新增 `dropped.log` 的 `duplicate-id` / `duplicate-key`；`.delivering` 加认领 pid（`x.json.<pid>.delivering`，兼容读旧格式），gc 只在认领 pid 已死或年龄 > 3× stale 时放回；§6 新增「日志字段」把所有 `logs/*.log` 的字段与 reason 取值写实（`delivered.log` 加 `file` / `claimedPid` / `sha12`，`teardown.log` 透传 `event.reason`） |
| 2026-12-09 | 1 | 语义 9 的跨批台账键改为 `pi-auto:<dedupeKey>:<sha12(text)>`（兼容变更，版本不变）：只压逐字重复，同 key 不同文不再误扣；**异步注入 reject 改死信**——改写 `.rejected` 证据文件、不再放回队列（新增证据后缀 `.rejected`，与 `.bad`/`.expired`/`.dropped`/`.stale` 同保留期），`error.log` 那行加 `file` / `message`，扩展通过 `onRejected` 弹 UI |