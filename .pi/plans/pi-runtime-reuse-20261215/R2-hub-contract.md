# R2 — pi-hub「一会话一 `pi --mode rpc` 子进程」到底承载了哪些契约

范围：只读 `/home/xuqianhui/pi-hub-suite/pi-hub/`（v0.49.1，`package.json:3`）。为判断「进程内 N 个 AgentSession」的可行性，额外只读了本机 pi 1.10.0 的 npm 包（`~/.pi/agent/install/releases/1.10.0/node_modules/@earendil-works/pi-coding-agent/dist/`）——那是 pi 的**库仓**，不是 hub 仓。

标注约定：**直接证据** = 代码/文档原文；**推断** = 我据原文推理；**未验证** = 明确没有证据。

---

## 0. 一句话结论

`--mode rpc` + 一子进程是**两条不同性质的约束绑在一起**：
- **「一子进程」本身大部分是实现选择**——单写者、MAX_LIVE、peek、SSE、handoff、boot 全部只依赖「有一个会话对象 + 一条事件源」，不依赖「那个对象有 pid」；
- **真正是契约的只有三条**：①会话文件布局（不加 `--session-dir`，与桌面 TUI 共用同一批文件，`src/pi-args.mjs:66-67`）；②owner 指针的**真源在 pi 子进程里的插件**、hub 只读不写（`src/session-owner.mjs:19-21`、`README.md:1035-1043`）；③hub 崩溃不得带走所有会话——这一条目前**完全**由「子进程」这一个事实兑现，代码里没有任何别的兜底。

所以进程内方案的技术门槛不是「能不能」，而是「崩溃隔离」和「owner 指针的 pid 身份模型」这两件事必须重新设计；pi 自己的库 API（`createAgentSession` / `resourceLoader` / `bindExtensions`）已经把其余 90% 铺好了。

---

## A. 能力清单表

| # | 能力 | 当前靠子进程怎么实现 | file:line | 若改进程内会话该怎么保 | 契约 or 实现选择 | 风险 |
|---|---|---|---|---|---|---|
| 1 | 崩溃隔离（一会话抛异常/内存爆是否拖垮 hub） | 子进程边界就是隔离边界：hub 只读 stdout 行，`error`/`exit` 回调转成 `closed` 事件 | `src/pi-session.mjs:222`（spawn）、`:231-240`（error/exit→`#shutdown`）、`:439-459`（stdin EPIPE 只让本次请求 5xx，注释明说「否则带走整个 hub」）、`src/rpc-once.mjs:38-51` 同款 | **无法原样保**。只能靠 per-session try/catch + `unhandledRejection` 归因 + 内存上限，或退到 worker_threads | **契约**（不是文档写的契约，是事实契约：代码里只有这一层兜底） | **高** |
| 2 | kill / restart 单个会话 | `live.stop(reason)` → `killChildTree`（SIGTERM，3 s 后 SIGKILL；Windows `taskkill /T`） | `src/pi-session.mjs:577-608`、`src/pi-spawn.mjs:79-115`；HTTP 面 `src/server.mjs:2439-2472`（`DELETE` 的 `stopped` vs `deleted` 两义） | `AgentSession.dispose()`（`dist/core/agent-session.d.ts:420`）+ `abort()`（`:706`）+ 队列清空；`closed` reason 集合照旧 | 实现选择（语义可由 dispose 兑现） | 中 |
| 3 | MAX_LIVE 槽位与淘汰 | 槽位 = registry 里 `LiveSession` 的条数；满了先淘汰最久空闲（`EVICT_IDLE_MS`=30 s）再 429 | `src/registry.mjs:104-134`、`:63-76`、`:37-40`、`src/config.mjs:52`、`src/config.mjs:55`、`src/settings.mjs:20-23`、`README.md:750` | 完全不变：槽位是 registry 概念，与进程无关 | 实现选择 | 低 |
| 4 | peek（只读跟随） | 活指针 `mode:"owner"` 且不是我 → `AttachedSession`：tail `.jsonl`（500 ms），不 spawn | `src/registry.mjs:146-161`、`src/attached-session.mjs:189-206`、`:274-342`（`#tick` 每次复查 owner 活否）、`docs/PROTOCOL.md:138` | 语义不变；但 `AttachedSession` 存在的前提是「pid 不是本进程」，进程内 hub 就是 owner（见 #6） | 实现选择（但被 #6 绑住） | 中 |
| 5 | attach 写语义（手机发到桌面那个写者） | `prompt/steer/follow_up` → `pi-mailbox` 投递到 owner pid 的 inbox；其余写命令 409 `attached_read_only` | `src/attached-session.mjs:483-541`、`src/session-owner.mjs:396-423`；`answerUi` 直接 409（`:596-598`） | 不变（mailbox 是真源 `pi-mailbox/contract`） | 契约（对外错误码 + 投递协议） | 低 |
| 6 | 桌面 TUI 与 hub 同会话（owner 指针） | 指针由**子进程里的** `pi-session-integrity` 扩展写（`pi.extensions: ./extensions/session-guard.ts`），hub 只读；判据 `livePlan(selfPid, childPid)` | `src/session-owner.mjs:1-26`（「一个字节都不写指针」）、`:209-216`、`src/pi-session.mjs:204-213`、`src/server.mjs:1012-1021`、`README.md:1030-1052` | 进程内 ⇒ 指针里的 pid = hub 的 pid，`selfPid` 分支恒命中；**hub 侧必须把身份从 pid 换成 (pid, sessionFile) 才能继续区分「哪些会话是我的」**；桌面侧会看到 hub 是 owner（语义上正确，但桌面行为变化需插件侧确认） | **契约**（跨仓：真源在 `pi-session-integrity`，含心跳 TTL 3×、`/proc` 写 fd 探测 `node_modules/pi-session-integrity/src/owner.mjs:427`） | **高** |
| 7 | SSE 事件流（含断线重连、gap、epoch） | hub 自己发 seq + 环形缓冲 `connection.ringMax`；子进程只是事件来源 | `src/pi-session.mjs:528-561`（`emit`/`replayWindow`）、`:162`（epoch=`pid:uuid`）、`src/server.mjs:1227-1267`（`sse()` 发 `gap`→`live`→status→工具补状态）、`docs/PROTOCOL.md:363-392` | 不变（事件源换成 `AgentSession.subscribe()`，`dist/core/agent-session.d.ts:413`）；**注意**：进程内「会话对象消失」不再伴随「进程退出」，`closed` 事件必须由 dispose 显式发 | 实现选择 | 低-中 |
| 8 | 扩展 UI 请求（rpc-extension-ui） | 子进程 stdout 发 `extension_ui_request`；hub 存 pending 表（默认 15 min TTL），`POST /ui/:uiId` 回 `extension_ui_response` | `src/pi-session.mjs:32-34`、`:365-378`、`:381-400`、`src/server.mjs:2540-2553` | 进程内可用 `bindExtensions({uiContext})` 直接给回调（`dist/core/agent-session.d.ts:168-175`、`:826`），**但 pending 表/TTL/409 `unknown_ui_request` 这套语义得自己重写**（现在那套是 jsonline 桥的产物） | 对外错误码是契约；桥本身是实现选择 | 中 |
| 9 | 审批 / 交互（approve/ask） | **没有独立审批协议**：pi core 里没有 approval 概念（`dist/core`、`dist/modes` grep 无命中），审批就是扩展 `ctx.ui.confirm` ⇒ 走 #8 的 `ui_request` | `src/pi-session.mjs:32`（`select/confirm/input/editor`）、`README.md:1054-1058`（pi 不处理后续命令响应、`/prompt` 等 5 min） | 同 #8；阻塞语义（对话框 await 期间不处理命令）在进程内**更强**（会阻塞整个 hub 的事件循环吗？见「未验证」） | 实现选择 | 中 |
| 10 | handoff | hub 侧实现（因为 rpc 下没有 TUI，`/handoff-new` 一律 `not-tui`）：`openSession` + 投 kickoff `prompt`（5 min 超时）+ 可选停旧会话 | `src/handoff.mjs:1-8`、`:22`、`:28-37`（`mode:"rpc"` 是常量）、`src/server.mjs:1525-1562` | 不变；`AgentSession` 同样不是 TUI，`mode:"rpc"` 绑定照旧（`ExtensionMode = "tui"\|"rpc"\|"json"\|"print"`，`dist/core/extensions/types.d.ts:238`） | 契约（`/v1/handoff` 形状 + 冻结文案） | 低 |
| 11 | subagent-runs | **纯读盘**：父会话 `.jsonl` 的 toolResult + `.active-runs` marker + `status.json` 的 pid/bootId 判活；本模块不 spawn | `src/subagent-runs.mjs:9-27`、`:55-59`、`src/server.mjs:1965-2050` | 完全不变。唯一耦合：`alive` 用 `/proc/<pid>`，子代理进程是 pi 自己起的，与 hub 是否进程内无关 | 无关 | 低 |
| 12 | boot（开机自动起会话） | 独立 oneshot unit 调 `pi-hub boot` → HTTP `POST /v1/sessions {boot:true}` → spawn，env 带 `PI_HUB_BOOT=1` | `systemd/pi-hub-boot.service.in:14-16`、`src/boot.mjs:1-60`、`src/pi-session.mjs:113-123` | 不变（boot 只认 HTTP + `GET /v1/sessions?live=1`，`src/boot.mjs:564`）；`PI_HUB_BOOT` 的注入面从「子进程 env」变成「进程内会话上下文」→ 插件怎么读到它需要新通道 | 实现选择（但 `PI_HUB_BOOT` 的**载体**是 env，动它会碰插件） | 中 |
| 13 | 手机端断连重连 | SSE `since=lastSeq` + ring 回放 + `gap` 帧 + `epoch` 重置游标；`POST /lease` 续命不 spawn；IDLE 10 min/60 s reaper 回收 | `src/server.mjs:2285-2291`、`:2509-2515`、`:1452`、`src/pi-session.mjs:543-561`、`src/config.mjs:46`、`docs/PROTOCOL.md:153` | 不变 | 契约（客户端依赖 epoch/gap） | 低 |
| 14 | `pi` 版本升级 / 运行中重载 | 升级 = 装包 + 重启 hub（`registry.closeAll()` 关全部子进程，`exitSoonForRestart`）；版本可见性靠 spawn `pi --version` | `src/server.mjs:1477-1491`、`:1449-1451`、`src/cli/update.mjs:373-388`、`src/rpc-once.mjs:12-83` | 进程内升级 = 必须重启 hub（无法再「只换子进程」）；好处：`AgentSession.reload()`（`dist/core/agent-session.d.ts:839`）可做扩展热重载 | 实现选择 | 中 |
| 15 | stderr / 日志归属 | 子进程 stderr 逐行进 `stderrTail`（保留 20 行）并打 `pi.stderr` 日志；启动失败时取末 3 行进 400 错误正文 | `src/pi-session.mjs:241-249`、`:256-264`、`:178` | **无法保**：进程内所有会话共用一个 stderr，逐会话归因只能靠结构化错误（`onError` 绑定，`dist/core/agent-session.d.ts:174`） | 实现选择，但**排障能力会实质退化** | 中 |
| 16 | cgroup / 资源限额能力 | **不存在 per-session 限额**：全仓 grep `cgroup\|MemoryMax\|CPUQuota\|rlimit\|prlimit` 只命中 CLI 的「归属判据」测试，无任何限额代码；`systemd/pi-hub.service:57` 只有注释「每个 pi 子进程 200-300MB」 | `systemd/pi-hub.service:12-61`（无 `MemoryMax`）、`README.md:773`、`src/cli-control.mjs` 仅读 `/proc/<pid>/cgroup` | 进程内 = 彻底失去「按会话核算/限额」的物理抓手（只能做应用层估算） | **实现选择**（不是契约，因为根本没实现）；但「一个会话 OOM 只死一个」是事实收益 | 中-高 |

---

## B. 进程内方案的最小改造面

### 必须动

| 模块 | 为什么 | 依据 |
|---|---|---|
| **新增** `src/agent-runtime.mjs`（≈ `LiveSession` 的进程内孪生） | spawn/stdout 解析/`#write`/`killChildTree` 全部无对象；改 `AgentSession` + `dispose()` | `src/pi-session.mjs:215-281`、`:439-459`、`:577-608` |
| **新增** `src/rpc-adapter.mjs`（命令面） | hub 用到的 19 个 RPC 命令要逐个对位到方法；pi 自己的等价实现是 676 行的 `dist/modes/rpc/rpc-mode.js:315-560` | `src/*.mjs` 里 `command("…")` 的 19 个不同命令；`dist/modes/rpc/rpc-mode.js` |
| **新增** `src/resources.mjs`（共享装载器池） | 共享 `ModelRuntime`/`ResourceLoader`/`SettingsManager`，但 **cwd 绑定的服务必须 per-cwd 重建**，不能全局单例 | `dist/core/sdk.d.ts:16,58,60,62`；`dist/core/agent-session-runtime.d.ts:19-31`（factory 注释原文 "recreates cwd-bound services for the effective cwd"） |
| `src/registry.mjs:146-161`（`#create`）、`:104-134`（`open`） | `LiveSession`/`AttachedSession` 二分之外多一档「in-process」；`AttachedSession` 的触发条件（pid≠self）需要新判据 | 同左 |
| `src/session-owner.mjs:209-216`（`livePlan` 的 `selfPid`/`childPid`）、`src/pi-session.mjs:204-213`、`src/server.mjs:1012-1021`（`peekHolder` 的 `live?.child?.pid`） | 身份从「pid」变「(pid, sessionFile)」；`childPid` 概念消失 | 同左 |
| `src/session-token.mjs:8-9`（mint/revoke 与「子进程退出」「注入 env」绑定） | 没有子进程就没有 env 注入面；`PI_HUB_TOKEN`（`src/pi-session.mjs:113-123`）怎么送到会话内插件要重新设计 | `src/session-token.mjs:1-9`、`docs/PROTOCOL.md:271-274` |
| `src/pi-session.mjs:241-249`（stderr）、`:113-123`（`PI_HUB_BOOT`/`PI_HUB`/`PI_HUB_URL` env 注入） | 进程内没有「给这个会话的 env」这个东西 | 同左 |
| 崩溃兜底（`src/server.mjs` 顶层） | 需要 per-session 的 `unhandledRejection`/`uncaughtException` 归因 + 内存看门狗 + 退化开关；这是唯一能部分替代隔离的东西 | `src/pi-session.mjs:439-459` 注释就是这件事的历史教训 |

### 可保持（不动）

- **全部 HTTP 路由与错误码**：`docs/PROTOCOL.md` 整张表；`src/server.mjs:1589-2554` 的分派结构。
- **SSE 帧形状**：`gap` / `live`(epoch) / status 补帧 / heartbeat / 环形缓冲 — `src/server.mjs:1227-1267`、`src/pi-session.mjs:528-561`。
- **`normalizeEvent`**：`src/pi-session.mjs:626-735`（纯函数，输入仍是 pi 的事件对象；但事件字段名是否与 rpc jsonline 完全同构 **未验证**）。
- **attach / peek 全套**：`src/attached-session.mjs` 整文件、`src/registry.mjs:146-161` 的 viewer 分支、`404 not_live`。
- **MAX_LIVE / reap / evict / settings**：`src/registry.mjs:63-134`、`src/config.mjs:46-55`、`src/settings.mjs`。
- **handoff / subagent-runs / boot CLI / 配对与设备 / web 面**：`src/handoff.mjs`、`src/subagent-runs.mjs`、`src/boot.mjs`、`src/pairing.mjs`、`src/web-auth.mjs`。

### 不能动

1. **单写者语义与其真源**：hub 依旧「不持锁、不抢锁、不释放」，指针只由 `pi-session-integrity` 写（`src/session-owner.mjs:19-21`、`README.md:1041-1042`）。
2. **会话文件布局**：不加 `--session-dir`，与桌面 TUI 共用同一批文件（`src/pi-args.mjs:66-67`）——进程内必须等价地 `SessionManager.open(path)` 打开同一个文件（`dist/core/session-manager.d.ts:395`），不能换成别的目录。
3. **`closed` 事件的 reason 值域**（`stop`/`idle`/`evicted`/`shutdown`/`owner_gone`/`deleted`/`stopped`）：`docs/PROTOCOL.md:392`、`src/server.mjs:2444-2446`。
4. **`GET /v1/sessions/:id` 的 `viewer` 字段与 `404 not_live`**：`docs/PROTOCOL.md:138`、`src/registry.mjs:152`。
5. **客户端 token / 配对 / devices**：`src/pairing.mjs`、`src/session-token.mjs:47-59` 的白名单五项。
6. **`PI_HUB=1` / `mode:"rpc"` 这个「我是谁」自述**：插件按它分流（`src/handoff.mjs:28-37`、`src/pi-session.mjs:114`）。

---

## C. 可行性与工作量

先说可行性：**pi 自己把库 API 摆在台面上了**，这不是逆向。
- `dist/index.d.ts:3` 导出 `AgentSession`；`:20` 导出 `createAgentSession` / `createAgentSessionRuntime` / `createAgentSessionServices`；`:21` 导出 `SessionManager`；`:22` `SettingsManager`；`:19` `DefaultResourceLoader`；`:36` `runRpcMode` / `RpcClient`。
- `createAgentSession({ resourceLoader, modelRuntime, settingsManager, sessionManager })` 四个依赖全部可注入（`dist/core/sdk.d.ts:16-62`）——「共享资源装载器 + 每会话 session/settings」是**被设计支持的用法**，不是黑魔法。
- `AgentSession` 的方法面覆盖 hub 需要的几乎全部命令（`prompt/steer/followUp/abort/clearQueue/compact/setModel/setThinkingLevel/setSessionName/getSessionStats/getContextUsage/exportToHtml/getUserMessagesForForking/navigateTree/executeBash/reload/dispose`，`dist/core/agent-session.d.ts:594-976`）。
- 扩展 UI 可直接绑回调：`bindExtensions({ uiContext, mode, onError })`（`:168-175`、`:826`）。

| 工作项 | 档位 | 说明 |
|---|---|---|
| 命令适配层（19 命令 → 方法，含 `get_entries`/`get_fork_messages`/`get_commands` 的等价实现） | **5 天** | 对位 pi 的 `rpc-mode.js:315-560`；`get_commands` 要从 `LoadExtensionsResult` 重算 |
| 共享资源装载器（`ModelRuntime` 单例 + per-cwd `ResourceLoader` 缓存 + 失效/重载） | **2 天** | `AgentSessionRuntime` 的 cwd-bound 语义必须照抄 |
| owner 身份模型改写（pid→(pid,file)）+ 插件契约协调 | **2 天**（hub 侧）+ **跨仓未知** | 见硬点 H2 |
| kill/restart/dispose 的语义补齐（在跑的 turn、队列、工具、UI pending） | **2 天** | `abort()` + `dispose()` 不等于现在的 SIGTERM 语义 |
| 崩溃兜底与内存看门狗 + `PI_HUB_INPROC=off` 回退开关 | **2 天** | 替代隔离的唯一手段 |
| 测试改造（`test/events-passthrough.mjs` 用假 child 喂行、`test/smoke.mjs`/`ui-bridge` spawn 真 pi、registry/evict/handoff/attach 大量依赖 spawn 路径） | **2 天** | `README.md:193-203` |
| 灰度（双栈共存：spawn 与 in-process 由开关选） | **1 天** | 强烈建议保留 |
| **合计** | **≈16 人日（2 周档）**，不含跨仓插件改动与 pi 版本漂移维护 | |

### 硬点（这里不通，整条路不成立）

- **H1（隔离）**：进程内 N 个 `AgentSession` 后，「一个会话 OOM / 死循环 / native 崩溃」= 全 hub 死。现有代码对这一点的唯一防线就是进程边界（`src/pi-session.mjs:439-459` 的注释记录了「/bin/true 拖死整个 hub」这类历史事故）。若产品不接受「一次爆内存就全灭」，纯进程内方案**不成立**，只有两条替代：worker_threads（每会话一线程，内存仍共享地址空间但可 `resourceLimits`）/ 维持子进程。**这是评审必答的第一个问题。**
- **H2（owner 指针的 pid 身份）**：`pi-session-integrity` 的判活是 `pid + /proc starttime + 心跳 TTL`，且 hub 明确「一个字节都不写指针」（`src/session-owner.mjs:19-21`）。进程内后 hub 一个 pid 拥有 N 份会话文件，`livePlan` 的 `selfPid` 分支恒命中、`/proc` 写 fd 探测（`node_modules/pi-session-integrity/src/owner.mjs:427`）也看不出「哪份文件是哪个会话在写」。**要么插件侧升 `CORE_API_VERSION`（现在硬要求 3，`src/session-owner.mjs:44`）引入会话级身份，要么接受「hub 一律 owner、桌面一律 follower」的退化语义。** 未验证插件能否在不改契约的情况下容忍同 pid 多指针。
- **H3（版本漂移，次要但真实）**：现在 hub 只依赖 pi 的**进程外**契约（stdin/stdout 的 rpc jsonline + CLI 参数），pi 升版基本无感；改用 `dist/index.js` 库 API 后，hub 就绑到 pi 的编译产物形状上（`dist/core/*.d.ts` 是他的公开面，但版本 1.10.0 与 hub 的兼容矩阵要自建）。这不是不可能，是把「pi 升级」从「改参数」变成「可能的适配开发」。

---

## D. 更小的中间档选项

| 选项 | 做法 | 收益 | 代价 | 我的取舍 |
|---|---|---|---|---|
| **D1 空闲回收收紧（零风险）** | 已具备 reap（`IDLE_MS` 10 min，60 s 扫一次 `src/server.mjs:1452`）与 evict（`EVICT_IDLE_MS` 30 s）；把 `IDLE_MS` 降到 2-3 min，客户端用现有 `POST /lease`（`:2509-2515`）保活 | 常驻进程数下降；`MAX_LIVE` 更少撞 429；**纯配置，0 行代码** | 会话冷启动延迟回到「秒级」；需要客户端确认 lease 节奏 | **先做这个** |
| **D2 空白会话进程池** | 预 spawn 几个 `pi --mode rpc --no-session`，新会话用 `switch_session`（`dist/modes/rpc/rpc-types.d.ts:104`）接手 | 消掉「点开会话等 spawn」的首字延迟；隔离模型完全不动 | 池里的进程也要吃 RSS（200-300MB，`README.md:773`）；`switch_session` 语义要与 index 的 live 行对齐 | 值得，但要先压测空进程 RSS |
| **D3 只读 peek 托管（一个进程 N 个 peek）** | 目前只读需求主要走 `AttachedSession`（tail 文件，0 进程）与 `GET /history`；只有「live 但无桌面写者」的 `/events` 需要真进程 | 收益有限：`/events` 的只读订阅本来就会被 `requireLive` 拉起一个写进程（`src/server.mjs:2285-2291` + `:1023-1037`），这才是槽位浪费点 | 新增「只读 RPC 会话」概念，要碰 `registry`/`peekHolder` 的判据；与 `not_live` 契约有边界争议 | **不推荐**，收益/风险比差 |
| **D4 `tasks:[...]` 批量化** | 一条 `rpc-once` 进程里顺序执行多个只读命令（如 `get_state`+`get_session_stats`+`get_commands`），减少 spawn 次数 | 现在 `listCommands()`/`listModels()` 已有 5 min 缓存（`src/rpc-once.mjs:88-102`、`README.md` 提到 5 s 轮询不新增 spawn），但冷启动仍要 2 次 spawn | **pi 的 rpc 协议里没有 `tasks` 命令**（`dist/modes/rpc/rpc-types.d.ts` 的命令全集里没有）⇒ 要么 pi 加，要么 hub 用多次 `command()` 复用一个 `rpcOnce` 连接（hub 侧可自己写，不改 pi） | 中庸：**hub 侧复用连接**可做，成本 0.5-1 天 |
| **D5 双栈 + 开关灰度（推荐路线）** | hub 同时保留 spawn 路径与 in-process 路径，用 `PI_HUB_INPROC=off`（默认 off）选；先让 in-process 只服务「非交互、短命」会话（handoff kickoff、boot 会话） | 用真实流量验证 H1/H2，失败可一键退回；不阻塞其它工作 | 两套路径的长期维护成本；`registry` 要抽象出「会话后端」接口 | **如果最终要做进程内，这是唯一合理的落地顺序** |

---

## 补：本次未能验证的事（不要当结论用）

1. `AgentSessionEvent`（in-process）与 rpc jsonline 的 `JsonAgentSessionEvent` 字段是否逐一对应 —— 决定 `normalizeEvent`（`src/pi-session.mjs:626-735`）能不能原样复用。**未验证**（需 0.5-1 天 spike：同一会话分别用 `runRpcMode` 与 `createAgentSession` 跑一遍 diff 事件名/字段）。
2. 多 `AgentSession` 同进程是否有共享可变全局态。`grep process.chdir` 命中 `dist/bundle/chunks/chunk-EANOEWGP.js`、`chunk-SZMATOSV.js`（bundle 入口，非 core 路径），`dist/core/*.js` 未见 `process.env.X =`。**未验证**（bundle 那两处是否会在库 API 路径被执行，未核）。
3. `pi-session-integrity` 是否容忍「同一 pid 持有 N 份 owner 指针」。只读了它的 `package.json`（`pi.extensions: ./extensions/session-guard.ts`）、`src/owner.mjs:427`、`src/proc.mjs` 的消费面。**未验证**（要读 `extensions/session-guard.ts` + `src/claim.mjs` 的判定，或直接跑双会话实验）。
4. 扩展 UI 对话框 `await` 期间，进程内是否阻塞 hub 的事件循环（现在靠「pi 是另一个进程」天然隔离；`README.md:1056-1058` 只记了 pi 侧行为）。**未验证**，但这是 H1 的一个子情形，属高风险。
5. 会话内插件怎么在进程内拿到 `PI_HUB_TOKEN`/`PI_HUB_BOOT`。没有任何现有机制 —— 只能改用扩展 `ExtensionContext` 的自定义字段/`customTools`/信箱，**未验证可行性**。

---

## Sources（本次实际读的原文）

Kept（primary，全部直读）：
- `src/pi-session.mjs`（LiveSession 全量、`normalizeEvent`、`uiRequestEvent`）
- `src/pi-args.mjs`（`--mode rpc` + 不加 `--session-dir` 的理由）
- `src/registry.mjs`（open/evict/reap/`#create` 三态）
- `src/attached-session.mjs`（attach 契约与被明确列出的 5 条边界）
- `src/session-owner.mjs`（`livePlan`/`readOwner`/mailbox，含「一个字节都不写指针」）
- `src/server.mjs`（`requireLive`/`peekHolder`/`sse`/`DELETE`/`lease`/`ui`/restart/health，grep 定位）
- `src/rpc-once.mjs`、`src/subagent-runs.mjs`、`src/handoff.mjs`、`src/session-token.mjs`、`src/pi-spawn.mjs`、`src/config.mjs`、`src/settings.mjs`
- `docs/PROTOCOL.md`（138/153/271-274/308-315/363-392/409）、`README.md`（5/193-203/651-654/750/766-780/1030-1058）、`CHANGELOG.md`（提及 spawn 代价的条目）
- `systemd/pi-hub.service`（19-22、57、61）、`systemd/pi-hub-boot.service.in`
- **pi 库仓**：`@earendil-works/pi-coding-agent@1.10.0` 的 `dist/index.d.ts`、`dist/core/sdk.d.ts`、`dist/core/agent-session.d.ts`、`dist/core/agent-session-runtime.d.ts`、`dist/core/session-manager.d.ts`、`dist/modes/rpc/rpc-mode.d.ts`、`rpc-client.d.ts`、`rpc-types.d.ts`、`dist/core/extensions/types.d.ts`
- `node_modules/pi-session-integrity/package.json`、`src/owner.mjs`、`src/proc.mjs`（只读了消费面）

Rejected：
- `docs/MIGRATION.md` / `docs/FIRST-RUN.md` / `docs/WEB-SURFACE.md` / `docs/UI-INTENTS.md` —— 与「一子进程」契约无交集。
- `test/*` 全量 —— 只用 `README.md:193-203` 的测试清单来估测试改造量，没有逐条读。
- `src/sessions-index.mjs` 全文 —— 只需 `findSession`（`:513-516`）与「桌面/hub 共用会话目录」这一事实，已从 `pi-args.mjs:66-67` 取得。
- `src/admin.mjs` / `src/update-install.mjs` 全文 —— 只用 grep 确认 pid 用途（`admin.mjs:147-236`）。
- 网络搜索 —— 本题所有事实都在本机源码里，无需要外部来源；没有做 web 取证（这本身是一个已知局限）。
