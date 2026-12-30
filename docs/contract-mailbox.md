# pi-mailbox 文件契约（contractVersion: 2）

> 真源：本文件。所有写方与读方（`index.ts`）都指这一份；改字段先改这里，再改写方。
> **2026-12-07 起 `pi-auto` 不再是写方**：它叫醒自己所在会话走 `pi.sendUserMessage`（进程内直投，见其 README）。
> 下文 `from: "pi-auto"` 的合并/去重/换会话扣件语义只对**旧版 pi-auto（≤1.x）**生效，保留读侧代码兼容，
> 新代码不要再依赖这些分支。
> 读方在 `session_start` 会跑一次自检（`selfCheckMailbox()`）：目录可创建 + presence 可解析 +
> presence 里的 `contractVersion` 与本读方一致。**只有真失败**（目录不可创建 / presence 不可解析 /
> 缺必填字段 / 版本字段非整数）才 `ui.notify` 一次并写 `<root>/logs/error.log`；版本漂移（缺字段、旧版本、
> 更新的版本）只写 `<root>/logs/contract-selfcheck-note.log`，不弹窗、不计入失败。**绝不抛异常**。
> 自检只看**活 pid** 的名册条目（死 pid 的残留文件算垃圾，不算契约漂移）。

## 0. 信箱根（唯一解析口径）

**`<root>` = 信箱根**，默认 `~/.pi/agent/mailbox`（下面优先级表最后一行）；可用 `PI_MAILBOX_DIR` 改。
**本文所有路径均相对 `<root>`**，下文一律写成 `<root>/…`。

```
PI_MAILBOX_DIR          # 唯一正式名（优先）
~/.pi/agent/mailbox      # 默认根（未设 PI_MAILBOX_DIR 时）
```

优先级严格自上而下。默认根**不跟** `PI_CODING_AGENT_DIR`（保持现状，不迁移任何已有数据）。
取值里的 `~` / `~/…` 前缀**都展开成 home**（`pi-mailbox/src/paths.mjs:expandHomeTilde(p, env?)` 委托 kit `expandHome`；`env.HOME` trim 后优先，否则 `os.homedir()`）；`~user` 形式不支持，原样返回。

各语言的实现（必须同式）：

| 侧 | 位置 | 入口 |
|---|---|---|
| 读/写（唯一实现） | `pi-mailbox/src/contract.mjs`（出口 `pi-mailbox/contract`；纯 JS + `contract.d.mts`，安装态可被纯 Node import） | `mailboxRoot(env = process.env)` / `readPresence()` / `writeMessage()` / `atomicWriteJson()` / `rotateLog()` |
| 读（插件） | `pi-mailbox/index.ts` | re-export `mailboxRoot()`（扩展装配与事件在这里） |
| 写（CLI） | `pi-mailbox/bin/mailbox-send`（Node，2026-12-07 起不再是 Python） | `import { writeMessage } from "pi-mailbox/contract"` |
| 读（独立实现，只定位名册） | `../../npm-packages/wechat-gateway/src/config.ts`（npm 包名 `wechat-gateway-cli`） | `mailboxRoot(env)` / `loadConfig().presenceDir`（故意不依赖 pi-mailbox；2026-12-07 起该仓不再写信箱，只用它读 `<root>/presence/`） |
| 写（外部） | 任意脚本（托管会话的启动器、watchdog、手工 nudge） | 同上优先级的目录 |

根下五个子目录：`<root>/presence/`、`<root>/inbox/`、`<root>/pending/`、`<root>/logs/`、`<root>/state/`。
`<root>/state/` 只由**读方**写（投递台账 `delivered-ids.json`，见 §2 语义 9），写方不需要知道它。

## 1. `<root>/presence/<pid>.json` —— 在线名册（一个会话一份，每 15s 刷新，退出删除）

唯一写方：`pi-session-registry`（writer 扩展 `extensions/pi-session-registry.ts` + 零依赖契约库
`pi-presence-contract`；2026-12-18 起名册从 pi-mailbox 独立为运行时状态服务，2026-12-27 契约抽到 `pi-presence-contract`）。
它同时是唯一清扫方：死 pid 的 `<pid>.json` 由库的 `collectPresenceGarbage()` 删掉
（判据 = pid 已不在 且 mtime 超过 5 分钟宽限期；活 pid 与其名册一律不动）。
`pi-mailbox/index.ts` 只读名册（收件实例校验、`/mailbox` 展示），不再写/删/清扫名册。

| 字段 | 必填 | 类型 / 取值 | 说明 |
|---|---|---|---|
| `pid` | ✅ | number | 写名册的进程 pid（也是文件名） |
| `contractVersion` | ✅ | `2` | 本契约版本；缺失或 ≠ `2` 见 §5（提示，不阻断） |
| `cwd` | ✅ | string | 会话工作目录（微信网关按它 + `slugFor` 路由） |
| `heartbeatAt` | ✅ | ISO-8601 UTC（`...Z`） | 心跳；超过 90s 视为僵尸（读方口径） |
| `busy` | 可选（写方总是写） | boolean | 是否正在跑一轮（会话锁据此判「在线且正在跑」）；缺 = 按「未知」处理 |
| `boot` | 可选（写方总是写） | boolean | 是否自动化托管（被启动器拉起的 `boot-*` 会话）；`mailbox-send` 默认跳过；缺 = 按「未知」处理 |
| `sessionId` | 可选 | string | 会话实例 id（UUID）；`mailbox-send --session-id` 按它钉住实例，读方按它判「件是不是给本实例的」 |
| `labels` | 可选 | `string[]`（条数默认不限，`PI_MAILBOX_LABELS_MAX` 可设；每条 `<ns>:<value>`，≤64 字符，全小写） | **可寻址名字**（2026-12-11）：`mailbox-send --to <label>` 按它选人。缺失 = 只能按 pid / sessionId / cwd 找它。来源见下「labels 来源」 |
| `labelSource` | 可选 | `"env"` \| `"file"` \| `"none"` | 排障用：本进程的 `labels` 从哪来（`none` = 没有标签，此时不写 `labels` 字段） |
| `procStart` | 可选 | string（`/proc/<pid>/stat` 第 22 字段，十进制） | 进程 starttime，与 `pi-plugin-kit.procStart()` 同口径，**写时现取**（2026-12-11 起写）。给 pid 复用判据用（L4 预留）；非 Linux / 读不到就不写，读侧缺省不影响任何判据 |
| `token` | 可选 | string | 写方本实例随机串（2026-12-18）：`session_shutdown`/teardown 先读盘上 JSON，只有 `token` 相符才删自己的 `<pid>.json`（防 `/reload`、`/new` 乱序误删新实例名册）；读方忽略 |
| `sessionFile` | 可选 | string \| null | |
| `name` | 可选 | string \| null | 会话名 |
| `mode` | 可选 | `"tui"` \| `"rpc"` | 留名册的模式 |
| `bootSession` | 可选 | string \| null | `PI_BOOT_SESSION`（通用名，或兼容 `PI_BOOT_SESSION_ID`；去空白后非空）优先，否则开关位 `PI_BOOT=1`/兼容 `PI_HUB_BOOT=1` 时固定为 `"hub-boot"`，都没有则 `null`（见下「boot 标记表」） |
| `tmux` | 可选 | boolean | |
| `delivered` | 可选 | number | 本进程已投递条数 |
| `startedAt` | 可选 | ISO-8601 UTC | |

**读方必须容忍的**：只有 `pid` / `cwd` / `heartbeatAt` 是历史读方（`wechat-gateway-cli` 的
`Presence` 类型、`mailbox-send`、`core.mjs:readPresence`）真正依赖的；其余字段缺失按「未知/默认」处理，
不得因此丢弃整条名册。

### labels 来源（写方现算，2026-12-11）

优先级严格自上而下（**整体覆盖**，不合并 —— 同一个会话在两种来源下有两种身份，确定性优先）：

1. `PI_MAILBOX_LABELS`（逗号分隔；启动器 / hub / 外部脚本注入）—— 给了就**只看它**，不读文件；
2. `<cwd>/.pi/mailbox-target`（会话 cwd 下，一行一条，`#` 注释与空行忽略，`~` 不展开）—— 项目默认标签；
3. 都没有 ⇒ `labels: []`（不写字段）。

规范化：`trim` + 全小写；形状 `^[a-z][a-z0-9-]{0,15}:[a-z0-9][a-z0-9._-]{0,46}$`（总长 ≤64）。`ns` **不强制枚举**
（`repo` / `lane` / `role` / `boot` 是惯用名，未知 ns 照样匹配）。非法条目**逐条丢弃**——不阻断写名册；
设了条数上限时截断、超出的同样丢弃。
`<cwd>/.pi/mailbox-target` 只读前 **64KiB**（超限截断到最后一整行）：心跳 15s 现读一次，
不设上限就是周期性重复解析大文件。

boot 会话（被启动器拉起的 `boot-*`）通常跑在任意 cwd，读不到项目文件 ⇒ **只认 env**：
启动器给它注入 `PI_MAILBOX_LABELS=boot:hub-boot,role:hub` 之后，`--to boot:hub-boot` / `--to-role hub`
才有名字可寻址。

**代码判据就是这三个**：`PRESENCE_REQUIRED = ["pid", "cwd", "heartbeatAt"]`（真源 `pi-presence-contract/index.mjs`，
`pi-mailbox/src/presence.mjs` 与 `contract.mjs` 转出；`selfCheckMailbox()` 的自检按它判「缺字段」⇒ 这一条才是 `problems` 口径）。本表的**必填**列只表示「缺失会不会
让读方把它当失败」，`busy` / `boot` 标「可选（写方总是写）」：写方（`pi-session-registry` writer 扩展）每次都写，
但读方**不许**因为缺这两个字段丢弃名册或判契约失败。

### boot 标记表（`boot` / `bootSession` 的判据）

写方（`pi-session-registry` writer 扩展）按环境变量现算，读方不得自己猜。**判据由 `pi-plugin-kit.bootMarker(env)` 给出**
（写方只调它、不自己拼 env 名字；名单与 trim 规则以 kit 为准），下表是它的口径：

| env | 生产者 | `boot` | `bootSession` |
|---|---|---|---|
| `PI_BOOT=1` / `PI_HUB_BOOT=1` | 外部启动方开机拉起子进程时设（`PI_BOOT` 通用名，`PI_HUB_BOOT` 兼容别名；当前 hub 仍注入 `PI_HUB_BOOT=1`） | `true` | `"hub-boot"`（固定名；没有会话级 id 可拿） |
| `PI_BOOT_SESSION` / `PI_BOOT_SESSION_ID` | 启动方显式指定会话名（`PI_BOOT_SESSION` 通用名，`PI_BOOT_SESSION_ID` 兼容名） | `true` | 取它的值（优先于 `hub-boot`） |
| `PI_AUTO_SESSION_ID` | 无（`pi-auto` 灰度自拉起用的会话 id） | `true` | — （只判 boot，不编名字） |
| `PI_RUN_DIR` / `PI_GUARD_DIR` | 无（0.x 退役工具的旧名，只读兼容） | `true` | — |
| 都没有 | — | `false` | `null` |

`PI_BOOT` / `PI_HUB_BOOT` 是开关位，**只认字面量 `"1"`**（`0`/其它值不算）；其余历史名按「trim 后非空即真」。
空串 / 纯空白一律当没写（否则会写出「`boot:false` 却有 `bootSession`」的自相矛盾记录）。
同一口径也出现在消费侧：`pi-agent-handoff` 的 `isBootSession()`（`pi-agent-handoff/src/config.ts` 的 `BOOT_ENV`）
与 `pi-auto` 的开机简报（`bootFlagEnabled()`，认 `PI_BOOT=1` 及兼容 `PI_HUB_BOOT=1` 这一条闸）。

## 2. `<root>/inbox/<pid>/*.json` —— 收件箱（一条一个文件，文件名排序 = 投递顺序）

一个文件 = 一条消息。文件名用 `<毫秒时间戳>…` 前缀（便于排序与去重比较），内容为 JSON 对象：

| 字段 | 必填 | 类型 / 取值 | 说明 |
|---|---|---|---|
| `text` | ✅ | string（非空） | 注入的正文；空/纯空白 ⇒ 读方直接删掉，不投 |
| `from` | ✅ | string | 来源标识；`"pi-auto"` 有特殊语义（见下） |
| `ts` | ✅ | ISO-8601 UTC | 写方声明的时间（见 §3） |
| `id` | 可选 | string（≤128） | 发送方幂等键：读方把已投过的 `id` 记进 `<root>/state/delivered-ids.json`（24h / 环形 1000 条），再见到同 `id` 的件直接扣下（改名 `.dropped` + 记 `<root>/logs/dropped.log`，`reason: "duplicate-id"`）。**缺失 = 不去重**（老写方零回归）；空白/超 128/非字符串按「没写」处理（丢去重能力，不丢消息） |
| `expiresAt` | 可选 | ISO-8601 UTC | 过期即扣下（改名 `.expired` + 记 `<root>/logs/expired.log`），不执行；缺失 = 不过期，格式写错按「不过期」 |
| `cwd` | 可选 | string \| null | pi-auto 专用：这条属于哪个工作目录 |
| `kind` | 可选 | `timer` \| `nudge` \| `idle` \| `handoff` \| null | pi-auto 专用：类别 |
| `dedupeKey` | 可选 | string \| null | pi-auto 专用：同 key 的未投递件只留一条 |
| `deliverAs` | 可选 | `"steer"` \| `"followUp"` | 投递时机（见读方语义 6）；缺失 = 跟读方默认（`steer`） |
| `attachments` | 可选 | `Array<{ path: string; mimeType?: string; name?: string }>` | 附件路径引用（见读方语义 8）：只写路径、不传二进制；缺失/空数组 = 老行为（纯文本，零回归） |
| `toPid` | 可选 | number | **收件实例指纹**（2026-12-11）：写方解析出的目标 pid。文件落错目录时读方也能看出来（`wrong-pid`） |
| `toSessionId` | 可选 | string | **实例钉**：写方发件时刻目标名册里的 `sessionId`。`/new` 换实例后旧件不再投给新实例（`wrong-instance`） |
| `toLabel` | 可选 | string | 写方用的寻址标签（仅 `--to` / `--to-role` 时写，记**实际命中的那一个**；`--pid` / `--session-id` 不写）。不属于本的会话按 `not-for-me` 扣件 |

三个 `to*` 字段由写方按 `--pin`（默认开）盖；`--no-pin` 退回旧写方形（三个都不写）。空白/超长按「没写」处理。
全部缺失 = 老写方形，读方 fail-open 照投（**零回归**，见语义 10）。

读方语义（`planDelivery()` + `drainInbox()`）：

1. **全额投递**：普通件逐条投递。例外：同轮相邻、无附件的完成回调按行合并注入（`from: "pi-peer-agent"` + `peer-agent:done:` ID，或 `from: "taskboard"` + 带 attempt、终态/blocked、version 的任务通知 ID）。原件各自过收件、有效期和幂等检查，成功逐 ID 记账；不与复用 kickoff 合并。
2. **合并**：同一批到达（同一轮扫描）的多条 `pi-auto` 消息合成一条投递，只起一轮。
3. **去重**：`from === "pi-auto"` 且 `dedupeKey` 相同的多条，只留最新（先比 `ts`，`ts` 相同比文件名）。
4. **过期**：`expiresAt` 已过 ⇒ 扣下留证。
5. 解析失败 ⇒ 改名 `.bad` 并记 `<root>/logs/error.log`（不静默丢）。
6. **投递时机（`deliverAs`，2026-12-05 新增）**：默认 `steer` —— 会话忙时在**下一个窗口**
   （当前 assistant turn 的工具调用跑完、下一次 LLM 调用之前）就进上下文，不等 agent 正式收尾；
   会话空闲时两种模式都立即起一轮，没有区别。第 1 条定义的纯文本完成回调始终用原生 `steer`，
   包括旧版显式 `followUp` 和离线补投件。其他消息的优先级：消息 `deliverAs` > 环境变量 `PI_MAILBOX_DELIVER`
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
   `<name>.json.stale` 并记 `<root>/logs/dropped.log`（`reason: "stale-after-session-replacement"`），**不投递**。
   其余 `kind`（`timer` / `bg` / `idle` / `nudge` / `null`）与所有非 `pi-auto` 来源**一律不动** ——
   它们是给新会话的合法唤醒。收件箱缺失/单件不可解析时静默跳过（不抛），`.stale` 与
   `.bad`/`.expired`/`.dropped`/`.rejected` 同保留期清理。
   为什么：信箱按 `<root>/inbox/<pid>/` 分箱，而 `/new` 与 pi-auto 交接换会话是**同进程换实例**（pid 不变），
   上一会话那条「本会话别再开新活、去写 brief」会投给新会话，诱发第二次交棒 —— 那件事已经发生了。
   上面这条**不只靠文件名**：`drainInbox()` 另有一道内容级守卫 —— 本进程换过会话（`session_start` 且
   `reason ∈ {new,fork}`，记下次时刻 `replacedAt`）时，投递前先比 `ts < replacedAt`，命中同样改名 `.stale`
   并记同一条 `reason`，并在**同一次 drain 里**跳过。判据只看 `from` / `kind` / `ts` 与换会话时刻，
   **与文件名、是否被认领过（`.json` / `.json.delivering`）无关** —— `.delivering` 在 10 分钟后被 requeue
   放回 `.json` 时仍会被扣下（否则那道文件名口径只管到下一次投递）。

8. **附件路径引用（`attachments`，2026-12-08 新增；兼容变更，版本不变）**：`path` 是绝对路径引用，
   读方把它变成模型能看的输入，**不复制字节、不把二进制写进信箱**：
   - **路径白名单（双根）**：`path` 必须落在 `mailboxRoot()` 子树或上传目录白名单子树内：
     - **默认（`PI_HUB_UPLOAD_DIR` 未设置）⇒ 双根**：`<agentDir>/uploads`（本包自己的默认根，`agentDir()` = `PI_CODING_AGENT_DIR`
       或 `~/.pi/agent`）与 `~/.cache/pi-hub/uploads`（外部 hub 项目的上传根，**兼容读**）。
     - `PI_HUB_UPLOAD_DIR` 设了 ⇒ 白名单**只有它一个根**（外部 hub 项目显式 export 后的单源形态）。
       双根是**契约的永久形态**，不是过渡：hub 的 attached 模式把附件路径投给**桌面自己开的** pi 会话，
       那些会话不是 hub 拉起的子进程、继承不到它的环境变量，只能靠这个根认出 hub 落的文件。
       hub 显式 export `PI_HUB_UPLOAD_DIR`（2026-12-09 已落地：`pi-hub install` 写入 `hub.env` + unit）
       只让 hub 拉起的会话走单根；不影响未设 env 的会话。
     读方 `fs.realpathSync` 解析后**比前缀**
     （挡 `../` 穿越与符号链接绕过）；相对路径一律拒绝。`mimeType` 缺省按扩展名猜
     （`.png` / `.jpg` / `.jpeg` / `.gif` / `.webp` / `.bmp` / `.heic`）。
   - **失败只降级、不整条丢**：不在白名单 / 不存在 / 不是普通文件 / 单附件超过上限（默认不限制，`PI_MAILBOX_MAX_ATTACHMENT_BYTES` 可设）/ 读失败 ⇒ 该条降级为正文引用 `[附件] <path>`，并记一行
     `<root>/logs/error.log`（`where:"attachment"` + `reason`）；**不让整条消息 `.bad`**，其余附件与正文照常投递。
   - **读方不复制字节**：图片只在本次注入的 content 数组里持有一份 base64（pi 原生 `ImageContent`）；
     非图片不进 content（pi 没有通用文件附件输入），只在正文尾部追加 `[附件] <path>`；无 `attachments`
     字段时仍注入纯字符串，与改动前完全一致。
9. **幂等键（`id` / `dedupeKey`，2026-12-09 新增；兼容变更，版本不变）**：读方维护一份投递台账
   `<root>/state/delivered-ids.json`（原子写；写不进去只记 `<root>/logs/error.log`，**不阻断投递**），只记
   **投递成功**的件（放回/失败不记）。两条判据都在「认领之后、注入之前」：
   - **`id`**（任意来源）：24h 内已投过同 `id` ⇒ 扣下留证，`<root>/logs/dropped.log` 的 `reason: "duplicate-id"`。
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

10. **收件实例校验（`to*`，2026-12-11 新增；兼容变更但版本升到 2，见 §7）**：认领（`rename` 成
    `.delivering`）解析成功之后、`isExpired()` **之前**判「这条件是不是给本实例的」——
    不是给我的件，谈过期没有意义（未指定 `--expires-at` 的旧实例件可能永不过期）。
    判序固定 `toPid` → `toSessionId` → `toLabel`（第一个不匹配即返回）：
    - `toPid` 有值且 ≠ 本进程 pid ⇒ `wrong-pid`（典型：手动把件塞进了别的 pid 的收件箱）；
    - `toSessionId` 有值且本进程名册有 `sessionId` 且不等 ⇒ `wrong-instance`（典型：`/new` / `fork` 换了实例）；
    - `toLabel` 有值且本会话 `labels` 非空且不含它 ⇒ `not-for-me`（典型：同名/撞名标签，或写方用了别的 lane 的名）。
    命中 ⇒ 改名 `<name>.json.wrong-recipient`（与 `.dropped` 同族）并记 `<root>/logs/dropped.log`
    （`reason` 取值见 §6，行内带 `toPid` / `toSessionId` / `toLabel` / `selfSessionId` / `sha12`），**不投递**。
    三条 fail-open 口径（滚动升级期不许丢件）：`toSessionId` 有值但本进程名册没有 `sessionId`、
    `toLabel` 有值但本会话没有 labels、三个字段都没有 ⇒ 照投。
    运行期 kill switch：`PI_MAILBOX_INSTANCE_GUARD=0` 关掉整层校验（退化为旧口径，不用退版本）。
    判据只依赖**实例身份**，与 `replacedAt` / `ts` 无关（那是语义 7 的交接件口径，只管 `pi-auto` 的 handoff）。
    为什么：信箱按 `<root>/inbox/<pid>/` 分箱，`/new` 是**同 pid 换实例** —— 只按 pid 分箱时上一实例的件会投给新实例；
    原有的 `expiresAt` 闸只对显式设置了过期时间的件生效。

## 2b. `<root>/pending/<sessionId>/<id>.json` —— 离线队列（C2，opt-in）

`mailbox-send --queue-if-offline`（**只配 `--session-id`**）在目标不在线时把这件写入
`<root>/pending/<sessionId>/<id>.json`（原子写，stdout 打 `queued id=… session=… file=…` 回执，exit 0）。
消息字段与 inbox 同形（`text`/`from`/`ts`/`id`/`deliverAs`/`expiresAt`/`attachments`，默认 `--pin` 写 `toSessionId`，不写 `toPid`）。
读方在 `session_start` 与每次 tick（`drain()` 同入口）把 `pending/<本 sessionId>/` 的文件原子认领到
`inbox/<pid>/` 后按普通件投递；按 message `id` + sessionId 去重（已投 id 台账命中即扣下不投）；
读方 GC 删除超过 **7 天**的 pending 文件与空目录（`collectPendingGarbage()`）。默认行为不变（不加该选项仍是 exit 3）。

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
| 1 | `pi-mailbox/bin/mailbox-send`（Node） | `<root>/inbox/<pid>/*.json` 或 §2b 离线件：`text` / `from` / `ts`（+ 可选 `id` / `deliverAs` / `expiresAt` / `attachments`，附件只写路径；默认 `--pin` 另写 `toPid` / `toSessionId` / `toLabel`，`--no-pin` 不写） | `mailboxRoot()` |
| 2 | 外部脚本（托管会话的启动器、watchdog、手工 nudge） | `<root>/inbox/<pid>/*.json` 或读 `<root>/presence/` | 自行按 §0 解析 |

唯一写 presence 的是 `pi-session-registry`（writer 扩展经 `pi-presence-contract` 的 `writePresenceFile()`）；`pi-mailbox/contract` 的 `writePresenceFile` 只是转出该库。其余写方按上表投件，不写 presence。

## 5. 未知字段与版本策略

- **未知字段一律容忍、不得丢弃重建**：读方按需取字段，写回时不重写别人的文件（本协议只有「读 → 改名/删」，
  不存在原地改写的路径）。
- `contractVersion` 只出现在 presence 里。读方分两条通道（`SelfCheckResult`）：
  - `problems` = **真失败**：目录不可创建 / presence 不可解析 / 缺 `pid|cwd|heartbeatAt` / 版本字段有值但不是整数。
    一次 `ui.notify` + `<root>/logs/error.log`（`where:"contract-selfcheck"`），然后**照常工作**（不阻断投递）。
  - `notes` = **非失败提示**：缺 `contractVersion`（兼容期/旧写方）、版本是整数但 `<` 或 `>` 本读方。
    只记 `<root>/logs/contract-selfcheck-note.log`，**不弹窗、不计入 `ok=false`**。
    理由：滚动升级期活着的旧进程会一直写旧名册（每 15s 重写），按失败处理就是每次 reload 弹一次且永不消失。
- 加字段 = 兼容变更，`contractVersion` 不变；改名/改语义 = 升版本，并在本文件记一条变更。
- **例外（2026-12-11，L1 信箱可寻址身份）：`contractVersion` 1 → 2**。字段本身是加法（presence 加
  `labels` / `labelSource` / `procStart`，inbox 加 `toPid` / `toSessionId` / `toLabel`），但**读方行为变了**：
  从「只按 pid 分箱」变成「校验收件实例身份并按 `.wrong-recipient` 扣件」。C2 要求本文件的版本号与读方
  `CONTRACT_VERSION` 严格一致，升版让运维一眼分出「新读方 + 旧写方」的滚动升级窗口（旧名册只产生
  `contract-selfcheck-note`，不弹窗）。

## 6. 日志字段（`<root>/logs/*.log`）

一行一个 JSON（`pi-mailbox/src/log.mjs:logLine()`，自动带 `ts` / `pid`）。除 `resume.log` 由发送方记录外，其余由读方写；
调查/复盘时这些字段是唯一的现场，字段名一旦改就按改名处理（先改本表再改代码）。

| 日志 | 触发 | 字段 |
|---|---|---|
| `resume.log` | 离线件尝试恢复原会话 | `sessionId` / `id` / `result`（不记正文） |
| `delivered.log` | 注入成功一条（含合并批） | `from` / `deliverAs` / `chars` / `items`（本条消费了几件）/ `attachments` / `text`（前 200 字符）/ **`file`** / **`claimedPid`** / **`sha12`** |
| `dropped.log` | 扣下一件 | `file` / `reason` / `attachments`；`reason` 取值见下 |
| `expired.log` | `expiresAt` 已过 | `from` / `expiresAt` / `text` |
| `requeued.log` | gc 放回超时认领 | `file`（原文件名含 `.delivering`）/ `claimedPid` / `ageMs` / `staleMs` / `dead` |
| `error.log` | 解析/注入/写台账失败、标签非法 | `where`（`parse` / `sendUserMessage` / `sendUserMessage-async` / `delivered-ledger` / `contract-selfcheck` / `labels` …）+ `error`（`where:"labels"` 那行带 `source` / `dropped` / `kept`）；异步注入失败那一行（`where: "sendUserMessage-async"`）带 `file`（死信的 inbox 文件名）与 `message`（宿主给的错误文本），**不记正文** |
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
| `wrong-pid` | `toPid` ≠ 本进程 pid（件不在该会话的箱子里）；行内带 `toPid` / `sha12` |
| `wrong-instance` | `toSessionId` ≠ 本会话**当前**实例的 `sessionId`（`/new`、`fork` 换了实例）；行内带 `toSessionId` / `selfSessionId` / `sha12` |
| `not-for-me` | `toLabel` 不在本会话的 `labels` 里（撞名标签 / 写方用了别的名字）；行内带 `toLabel` / `sha12` |

`requeued.log` 的 `dead`：认领 pid 是否已死（`kill(pid, 0)` 判据同 `pidAlive()`：`ESRCH` 算死、`EPERM` 算活）。
`true` = 认领进程没了（真残留）；`false` = 认领者还活着但件躺得太久（> `staleMs`）。旧格式 `.delivering`
（无 pid 段）没有认领 pid，`claimedPid` 退回 inbox 目录名、`staleMs` 仍是 `DELIVERING_STALE_MS`（10 分钟）。

### `.rejected` —— 异步投递失败的死信（2026-12-09）

证据后缀多一个 `.rejected`（`x.json.rejected`，与 `.dropped` 同族：由读方改名、不带 pid 段）：

- **谁改名**：`drainInbox()` 的异步分支 —— `send` 返回 thenable 且**最终 reject** 的那一件。合并批被拒时，
  整批**每份文件各改名一次**（各自一个 `.rejected`），也是每件一次 `onRejected` 回调。
- **同批同 `id` 的副本一起死信**：同批里同 `id` 的第二份先被 hold（等第一份的结果落定才判）；
  第一份被 reject ⇒ 副本也改名 `.rejected`，`<root>/logs/error.log` 另记一行 `where: "held-duplicate-rejected"` + `file` / `id`。
  为什么：第一份可能已入队，副本放回原件名就等于下一轮把**同一段正文**再发一遍。
  反过来第一份投成了 ⇒ 副本按 `duplicate-id` 扣下；第一份**还没定论**（promise 在飞）⇒ 副本原地不动，不提前放回。
- **例外：stale-ctx 不死信**（与同步抛错路径同口径）：reject 的错误文本命中 `isStaleCtx()`
  （`/stale after session replacement or reload/i`，即换会话/重载后 ctx 已失效）时，件**放回原件名**
  （`x.json`，留给新会话），不写 `.rejected`、不调 `onRejected`，只调一次 `DrainDeps.onStaleContext()`。
  理由：这条根本没进任何会话，不属于「可能已入队」。
- **为什么不放回**：宿主可能「已入队后又 reject」（压缩期拒绝提交）；放回原名就等于下一轮再投一遍，
  同一段内容进上下文两次。宁可让人看见失败，也不留一个可能已入队的件。**代价：不自动重试**。
- **怎么被看见**：`<root>/logs/error.log` 一行 `where: "sendUserMessage-async"` + `file` + `message`（不含正文）；
  扩展另接 `onRejected` → `ctx.ui.notify("信箱投递失败，已留证 .rejected：<file>（<error>）", "error")`
  （`<error>` 是宿主给的错误文本，实现取 `String(error)`；没有 UI 时只剩日志）。
- **保留期**：与 `.bad`/`.expired`/`.dropped`/`.stale` 同档（`GARBAGE_AGE_MS`，7 天）后由 `collectInboxGarbage()` 删除。

### `.wrong-recipient` —— 收件实例不符的扣件（2026-12-11）

- **谁改名**：`drainInbox()` 在认领之后、过期判断之前调到 `wrongRecipientReason()` 非 `undefined` 的那一件（语义 10）。
  证据名 `<name>.json.wrong-recipient`（不带 pid 段，与 `.dropped` 同族）。
- **同保留期**：`pi-mailbox/src/gc.ts` 的证据正则已含这个后缀，`GARBAGE_AGE_MS`（7 天）后删除 —— 期间可人工 `mv` 回
  `<name>.json` 重投（例如确认目标实例其实还在）。
- **怎么被看见**：`<root>/logs/dropped.log` 的 `reason`（`wrong-pid` / `wrong-instance` / `not-for-me`）+ 收件箱里的
  证据文件。扩展不额外弹窗：这是「件本来就不属于这个实例」，不是投递失败。

## 7. 变更记录

| 日期 | 版本 | 变更 |
|---|---|---|
| 2026-12-05 | 1 | 首版：统一信箱根（`PI_MAILBOX_DIR` 推定，旧名降级为别名）+ 两类文件字段表 + 5 写方清单 |
| 2026-12-05 | 1 | 加可选字段 `deliverAs`（兼容变更，版本不变）：投递时机从全口径 `followUp` 改为默认 `steer`，发送方可逐条回退 |
| 2026-12-06 | 1 | 读方语义加第 7 条（兼容变更，版本不变）：换会话（`reason` 为 `new` / `fork`）时把本收件箱里 `from:"pi-auto"` + `kind:"handoff"` 的件改名 `.stale` 并记 `<root>/logs/dropped.log`（`stale-after-session-replacement`），其余 kind 不动；新增证据后缀 `.stale` |
| 2026-12-07 | 1 | 读方语义第 6 条改口径（兼容变更，版本不变）：同批合并的 pi-auto 消息从「取最新一条的 `deliverAs`」改为**保守**口径——批里有一条 `followUp` 即整批 `followUp`，全 `steer` 才 `steer`（单条不受影响）；`planDelivery()` 的 `merged` 带出整批时机，`drainInbox()` 直接用它 |
| 2026-12-07 | 1 | **写方清单去 pi-auto**（pi-auto 2.0 自唤醒改走 `pi.sendUserMessage`，不再写 inbox）；`from:"pi-auto"` 的合并/去重/换会话扣件分支降级为旧版兼容（读侧代码保留，语义不再演进） |
| 2026-12-08 | 1 | 加可选字段 `attachments`（兼容变更，版本不变）：附件路径引用（白名单根 + 32MB 闸 + 失败降级为正文引用），读方把图片复用 pi 原生 `ImageContent` 注入，不复制字节；`bin/mailbox-send` 加 `--attach` / `--attach-mime` |
| 2026-12-09 | 1 | presence 表的必填口径写实（兼容变更，版本不变）：`busy` / `boot` 从 ✅ 改为「可选（写方总是写）」，并在「读方必须容忍的」里点明代码判据是 `PRESENCE_REQUIRED = pid/cwd/heartbeatAt`（此前表说必填、代码不判，读方按表实现就会误杀旧名册） |
| 2026-12-09 | 1 | 加可选字段 `id`（兼容变更，版本不变）+ 读方语义 9（投递台账 `<root>/state/delivered-ids.json`：`id` 24h / `pi-auto:<dedupeKey>` 10 分钟，各自环形 1000 条）+ 新增 `dropped.log` 的 `duplicate-id` / `duplicate-key`；`.delivering` 加认领 pid（`x.json.<pid>.delivering`，兼容读旧格式），gc 只在认领 pid 已死或年龄 > 3× stale 时放回；§6 新增「日志字段」把所有 `<root>/logs/*.log` 的字段与 reason 取值写实（`delivered.log` 加 `file` / `claimedPid` / `sha12`，`teardown.log` 透传 `event.reason`） |
| 2026-12-11 | 2 | **L1 信箱可寻址身份（升版）**：presence 加可选 `labels` / `labelSource` / `procStart`（来源 `PI_MAILBOX_LABELS` > `<cwd>/.pi/mailbox-target`）；inbox 加可选 `toPid` / `toSessionId` / `toLabel`（`mailbox-send` 默认 `--pin`，`--no-pin` 退回旧写方形）；读方语义 10 收件实例校验 + 证据后缀 `.wrong-recipient` + `dropped.log` 三个新 reason；`mailbox-send` 加 `--to` / `--to-role` / `--session-id`，`-C` 降级为范围过滤（歧义门改判**自投过滤之前**的命中数），两个身份选择器同时给 = 用法错（exit 2） |
| 2026-12-09 | 1 | 语义 9 的跨批台账键改为 `pi-auto:<dedupeKey>:<sha12(text)>`（兼容变更，版本不变）：只压逐字重复，同 key 不同文不再误扣；**异步注入 reject 改死信**——改写 `.rejected` 证据文件、不再放回队列（新增证据后缀 `.rejected`，与 `.bad`/`.expired`/`.dropped`/`.stale` 同保留期），`error.log` 那行加 `file` / `message`，扩展通过 `onRejected` 弹 UI |
| 2026-12-13 | 2 | 新增 §8 spawn-on-miss（兼容变更，版本不变）：`mailbox-send -C <dir> --spawn-if-missing` 在「范围下没有可投会话」的 exit 3 路上先调一次 `pi-peer-agent`，成功即视为投递（**不写 inbox**，避免同一段正文进两次上下文）；失败保持 exit 3 + stderr `spawn: <reason>`；协议/字段/写方清单不变 |
| 2026-12-25 | 2 | 新增 §8.1 直接唤醒（兼容变更，版本不变）：`mailbox-send --wake` 跳过 inbox 直接调同一个 `pi-peer-agent`（hub `POST /v1/handoff`）拉起平级会话并把正文当 kickoff；cwd 取 `-C` 或身份选择器命中唯一在线会话的 cwd；成功 `woken <sessionId> (kickoff=delivered)`、失败 stderr 首行 `wake: <reason>`；协议/字段/写方清单不变 |
| 2026-12-30 | 2 | 新增 §8.3 认领任务可见与 `--avoid-claimed`（兼容变更，版本不变）：新增纯 Node 只读契约 `pi-taskboard/contract` / `pi-agent-handoff/contract` 与 `pi-mailbox/tasks` 派生读面；`mailbox-send --list [--json]` 追加派生字段 `claimedTask`；新增 opt-in `--avoid-claimed`（只配 `-C`，排除已认领会话；剩 0 且配 `--spawn-if-missing` 走 §8 peer 拉起新会话，未配则 exit 3 `[all-claimed]`）；缺来源/读失败/未命中一律 fail-open 回退旧模式；`PI_MAILBOX_CLAIMED_TASKS=0` kill switch；presence/inbox 字段不变 |
| 2026-12-13 | 2 | 新增 §9 弃用与移除时间表（**协议面不变**，但对外行为有预告的不兼容点）：6 项 legacy 面（旧 env 别名 ×2 / `PI_MAILBOX_INSTANCE_GUARD=0` / `--no-pin` / 旧认领名 `x.json.delivering` / `index.ts` 老导出名）自 0.10.4 弃用、1.0.0 移除；真源 `pi-mailbox/src/deprecations.mjs`，判据 `pi-mailbox/test/deprecations.test.mjs` |
## 8. spawn-on-miss（`mailbox-send -C <dir> --spawn-if-missing`）

`mailbox-send` 在「范围 `-C` 下没有可投的在线会话」这条 **exit 3** 的路上可以改为先调一次
`pi-peer-agent` 拉一个平级会话并把消息正文当它的首条用户消息。

**协议面不变**：这条路**不写 inbox、不改 presence**，`contractVersion` 仍是 2（没有新增字段、没有新增写方）。
它只是把一个「投不出去」的终点换成了「换个终点投」：

| 项 | 口径 |
|---|---|
| 触发点 | 仅「范围下没有可投会话」的 exit 3。有匹配会话 ⇒ 走 §2 的原 inbox 投递且**不调** spawn；歧义门、只命中自己、身份选择器命中 0 等其它 exit 3 也不调 |
| 用法 | 必须配 `-C/--dir`；与 `--pid` / `--session-id` / `--to` 同给 = 用法错（exit 2，显式身份优先）；`--spawn-goal/--spawn-allow/--spawn-bin` 不给 `--spawn-if-missing` = 用法错 |
| CLI 调用 | `pi-peer-agent --cwd <dir realpath> --source mailbox --kickoff <正文> [--goal] [--allow] --json`，一次，60s 超时 |
| 成功 | **不写 inbox**（kickoff 已作为新会话首条用户消息投出，写第二份就是同一段正文进两次上下文）⇒ stdout `spawned <sessionId> (kickoff=delivered)`，exit 0 |
| 失败 | 保持 exit 3；stderr 第一行 `spawn: <reason>`（CLI JSON 的 `reason`，或 `timeout` / `exit_<rc>` / `signal_<sig>` / `cli 不存在` 的 errno），不伪成功 |
| `--dry-run` | 只打印会执行的 argv，不调 CLI |

read 方（`pi-mailbox` 扩展）对这套改动**零感知**：它只看到「inbox 里没有新件」。要看 spawn 的结果去看
`pi-peer-agent` 自己的 ledger/audit（`<agentDir>/state/session-spawn/**`，本包不写、只读不涉及）。

### 8.1 直接唤醒（`mailbox-send --wake`）

`--wake` 是 opt-in 的**强制直接唤醒**：跳过 inbox，调用与 §8 同一个底层入口（`pi-peer-agent`；主路径 hub
通用 sessions API，旧 hub 才回退 legacy `/v1/handoff`）在目标项目拉起平级会话，正文作为 kickoff。适用「目标会话的 mailbox 无人处理」
（离线 / 进程不在 / mailbox 注入关闭）——写 inbox 只会压在盘上。

| 项 | 口径 |
|---|---|
| cwd 来源 | `-C/--dir` 的 realpath；或身份选择器命中**唯一**在线会话时取其名册 `cwd`；命中 0/多个 ⇒ exit 3 要求显式 `-C`（不猜） |
| 与 inbox 关系 | **绝不写 inbox**（即使有在线会话也不走 mailbox 投递，避免同一段正文进两次上下文） |
| CLI 调用 | 与 §8 相同：`pi-peer-agent --cwd <dir> --source mailbox --kickoff <正文> [--goal/--allow] --json`，60s 超时 |
| 成功 | stdout `woken <sessionId> (kickoff=delivered)`，exit 0 |
| 失败 | 保持 exit 3；stderr 第一行 `wake: <reason>`（reason 取自 CLI JSON，或 `timeout` / `exit_<rc>` / `signal_<sig>` / no_session_id） |
| 用法门 | 与 `--spawn-if-missing` / `--all` / `--attach` 互斥（exit 2）；缺 cwd 来源 exit 2；`--dry-run` 不调 CLI |

协议面不变：不写 inbox、不改 presence、`contractVersion` 仍是 2。

### 8.2 精确会话离线恢复（`PI_MAILBOX_RESUME_IF_OFFLINE=1`）

只用于 §2b 的 `--session-id <id> --queue-if-offline`，默认钉住实例。在线仍投 inbox；离线先落 pending 并登记 waiting。
仅在名册确实未命中、未限定目录、非广播、未过期、件仍在且未关闭 pin 时，尝试一次本机 Hub `POST /v1/sessions {id, cwd}`（5 秒超时）。
会话文件必须唯一、未压缩、头中 ID 精确相符，原 cwd 存在。不给前缀、标签或不明身份猜目标。`--dry-run` 不排队也不恢复。

Hub 端点和授权由 `pi-hub-client` 解析；不跟随重定向、不在鉴权失败后改用另一身份。恢复不发 prompt，正文只由原会话启用的收件插件按 §2b 认领。
`logs/resume.log` 只记 ID 和结果等元数据。无法恢复不撤件、不改变 `queued` 回执；该回执非已读确认。
此行为不同于 §8.1 的 `--wake`，不经新 peer 兜底。peer 与任务板的完成回调默认开启，可在发送端设 `0` 关闭；普通发送默认关闭。

### 8.3 认领任务可见与 `--avoid-claimed` 路由（2026-12-30，兼容变更）

信箱名册只回答「谁在线」，不回答「这个会话已经接了哪件活」。本节补上**只读**任务归属读面与一条
**显式 opt-in** 的项目级路由过滤；协议字段（presence / inbox / contractVersion 2）不变，默认行为不变。

**两个只读来源契约**（纯 Node、零宿主 import，失败/缺包一律 fail-open）：

| 出口 | 真源 | 口径 |
|---|---|---|
| `pi-taskboard/contract` | `<stateRoot>/board.db`（`PI_TASKBOARD_STATE` > `<agentDir>/state/taskboard`）只读打开 | `readTaskboardClaim({sessionId,pid,procStart})`：`leases` 的 doing/reserved 租约 + `task_members` 的 doing 成员槽；先按 `sessionId` 精确匹配，没命中再按 `pid` 兜底（带 `procStart` 防 pid 复用）；未终态且未归档任务 |
| `pi-agent-handoff/contract` | `<agentDir>/state/agent-handoff/audit.log`（含轮转 `audit.log.<pid>`） | `readHandoffClaim({sessionId})`：匹配成功 `dispatch.toSessionId` / `swapped.replacementSessionId` 的最新记录；标题取 `goal`，无 goal 时取 `<briefsDir>` 子树内 `briefFile` 首行（越界路径不读） |

`pi-mailbox/tasks`（纯 Node 读面）把两来源合成派生字段：`readClaimedTask(entry) -> {source,taskId?,title,state?,...} | null`，
优先级 taskboard > handoff。**任何来源缺失/读失败/没命中 ⇒ `null`，按「未认领」处理（fail-open 回退旧模式）**；
`PI_MAILBOX_CLAIMED_TASKS=0` 可关掉整层读取。两个来源包在 `pi-mailbox` 里是 optional peer dependency（不装也能跑）。

**展示**：`mailbox-send --list` 文本行追加 `  [<source>[:<taskId>] <state>] <title>`；`--list --json` 每行追加
派生字段 **`claimedTask`**（结构同上，无归属为 `null`）。它是读时派生字段，**不写回 presence**（未知字段容忍口径不变）。

**路由（显式 opt-in `--avoid-claimed`）**：只配 `-C/--dir <项目>`，且不能与身份选择器（`--pid` / `--session-id` /
`--to`）/ `--all` / `--wake` 同给（exit 2，显式身份/广播优先）。开启后按项目路由时先排除已有 `claimedTask` 的会话：

- 剩余 1 个未认领会话 ⇒ 投它（原 inbox 投递）；
- 剩余 0 个且配 `--spawn-if-missing` ⇒ 走 §8 同一条 `pi-peer-agent --cwd <dir> --source mailbox --kickoff <正文> --json`
  路径拉起平级新会话（**不写 inbox**，stdout `spawned <sessionId> (kickoff=delivered)`）；
- 剩余 0 个且没开 spawn ⇒ exit 3，stderr `[all-claimed]` 并列出带任务归属的候选，一条不投；
- 剩余 >1 个 ⇒ 仍按原歧义门 exit 3；
- 任一会话 `claimedTask === null` ⇒ 视为未认领（旧模式），因此回退行为与未加该开关完全一致。

默认（不加 `--avoid-claimed`）不读任务、不按任务改道：即使已有会话认领了任务，有匹配就照旧投 inbox；
`--spawn-if-missing` 仍只在「没有匹配在线会话」时拉起。`--list` 的任务读取不影响投递默认行为。

## 9. 弃用与移除时间表（Deprecations）

本节的用途只有一个：**让「清理 legacy」不可悄悄进行**。每一项都是对 npm 下载者的**不兼容预告**：
现在仍能用，到 `removeIn` 版本按「移除后会发生什么」的方式坏（多数是静默坏）。
真源是代码里的 `pi-mailbox/src/deprecations.mjs` `DEPRECATIONS`（本表与它双向一致，由 `pi-mailbox/test/deprecations.test.mjs` 守）；
本节只写协议/行为面的判词，不抄它的实现细节。

| id | 类别 | 自 | 移除于 | 改成 |
|---|---|---|---|---|
| `env:PI_MAILBOX_INSTANCE_GUARD=0` | 读方语义 10 的 kill switch | 0.10.4 | 1.0.0 | 不设（默认校验） |
| `cli:--no-pin` | §2 写方实例指纹的逃生口 | 0.10.4 | 1.0.0 | 不给（默认 `--pin`） |
| `format:delivering-without-pid` | §2/§6 旧认领名兼容读 | 0.10.4 | 1.0.0 | `x.json.<pid>.delivering` |
| `export:pi-mailbox-index-legacy-names` | `index.ts` 老导出名 re-export | 0.10.4 | 1.0.0 | `pi-mailbox/contract` |

口径（三条，缺一条就不算登记）：

1. **不移除尚未公告的东西**：新 legacy 面要先在这张表 + README 表 + CHANGELOG 里出现，下一个不兼容版本才允许删；
2. **移除只能发生在 `x.0.0`**：`removeIn` 写成 `major.0.0` 是故意的 —— 在 patch/minor 里删会打断滚动升级的旧写方，
   而这类坏法是静默的（读方 fail-open/扣件，不报错）；
3. **两处读者都要覆盖**：`pi-mailbox` 扩展（装包的人）与直接 `import` 本包的外部脚本；只改一处的告知不算告知。

`contractVersion` 不因弃用升版：弃用不新增字段、不改现有字段语义；真正移除时按 §5 的口径升版（并在这张表
删掉对应行）。


> 根解析注：`mailboxRoot` 的 `~`/`~/x` 展开遵循 `env.HOME` trim 优先、否则 `os.homedir()`（与 `pi-presence-contract#registryRoot` 同口径；2026-12-27 起）。
