# 轮询改事务触发 / 数据流形可行性调研（lane P）

- 仓库：`/home/xuqianhui/pi-plugins`，取证快照 **BASE=68977aa58a4933d795f7218eb15eec1ca6ee0bcd**（只读；全部经 `git show BASE:<path>` / `git grep BASE` / measure 脚本，未采信工作树未提交改动）。
- 执行日期：2026-12-19。只写本文件；未改任何源码、未跑写状态命令。

## 0 摘要

实测基线（脚本原样输出，可复算）：`sourceFiles=207`、`intervals=6`、`timeouts=23`、`timerUnits=7`、`pollMentions=68`；即 207 个源文件里共 **29 个定时站点**（6 个 `setInterval` + 23 个 `setTimeout`），另有 7 个 systemd `.timer` 单元与 68 处轮询词命中。逐项评估 **24 项** 周期/定时机制，结论：**A 直接可改 4 项 / B 有条件可改 5 项 / C 保留定时兜底 8 项 / D 不建议改 7 项**。

核心判断：
1. **真正"用定时器代替事件"的只有 3 类**——外部文件投递被读方定时扫（mailbox 4s、auto-bg 5s、wechat 登录/心跳等待），它们等待的状态都是**同机本地文件系统上的原子写产物**，可改为 `fs.watch`/目录 `rename` 事件 + debounce 的**数据流形**，定时器退为兜底（推荐保留 30s~60s 低频自愈，不删除）。
2. **心跳/租约类（registry 15s、integrity 15s、lease 10s、taskboard run ttl/3、claim --wait）本质上是"对抗超时回收的周期写"**，没有可等待的外部事件源（对端只认时间戳），**不该改成事件触发**；能做的只是"事件边沿先刷一次 + 定时兜底"（lease 已在 `refresh()` 里先 `tick()` 一次）。
3. **SQLite 事务触发器无法跨进程推送**（`pi-taskboard/src/db.mjs:173` `BEGIN IMMEDIATE` 只能串行写，WAL 不提供跨连接通知），最多用 `fs.watch(<db>-wal)` 或事务后 touch 唤醒文件做"软信号"，且 **pump 定时器必须保留**，否则任何一次漏事件就等于任务卡死。
4. **systemd 侧**：7 个 timer 中只有 `taskboard-pump.timer`（15s，见 `pi-taskboard/systemd/taskboard-pump.timer:6`）是周期泵，可加 `PathChanged=` 唤醒做**事务触发**但保留 timer 兜底（B）；`OnBootSec`/`OnCalendar` 是"时刻/开机"事件，改成 path 毫无收益（D/C）。

## 1 方法与复算命令

在仓根运行（只读）：

```bash
node .pi/plans/polling-trigger-investigation-20261219/legs/measure-poll.mjs
# 输出（2026-12-19 实测）：
# { "rev": "68977aa58a4933d795f7218eb15eec1ca6ee0bcd",
#   "sourceFiles": 207, "intervals": 6, "timeouts": 23,
#   "timerUnits": 7, "pollMentions": 68, "sites": [ ... 29 条 ] }
```

- 6 个 `setInterval`（`intervals=6`）：`pi-mailbox/index.ts:212`、`pi-peer-agent/src/peer-notice.mjs:361`、`pi-plugin-kit/src/time.mjs:96`、`pi-session-integrity/src/guard.mjs:387`、`pi-session-registry/extensions/pi-session-registry.ts:207`、`pi-taskboard/src/cli.mjs:209`。
- 23 个 `setTimeout`（`timeouts=23`）关键站点分布：`pi-agent-handoff/src/provider.ts:196`、`pi-agent-handoff/src/wait.ts:46`、`pi-auto-bg/src/index.ts:56`、`pi-auto/src/units/session/boot-done.ts:150`、`pi-plugin-kit/src/time.mjs:73`、`pi-project-rules/src/gate.mjs:67`、`pi-reload-queue/docs/rpc-commands-check.mjs:25` 与 `:55`、`pi-session-integrity/src/commands.mjs:27`、`pi-taskboard/extensions/pi-taskboard.ts:257`、`pi-taskboard/src/boot/decide.mjs:193`、`pi-taskboard/src/boot/run.mjs:61`、`pi-taskboard/src/cli.mjs:383`、`pi-wechat-gateway/src/gateway.ts:384`、`pi-wechat-gateway/src/ops.ts:130` 与 `:164`、`pi-wechat-gateway/src/qr.ts:20`、`web-search/bin/browserfetch.mjs:146/169/207/235`、`web-search/bin/exec.mjs:39`、`web-search/src/keyring.ts:68`。
- 7 个 timer 单元（`timerUnits=7`）：`pi-taskboard/systemd/taskboard-boot.timer`、`pi-taskboard/systemd/taskboard-boot-schedule.timer`、`pi-taskboard/systemd/taskboard-pump.timer`、`archive/systemd/pi-agents-cron.timer`、`archive/systemd/pi-boot-agents-watchdog.timer`、`archive/systemd/pi-limbus-morning.timer`、`archive/systemd/pi-nightly-wrapup.timer`；同目录共 9 个 `.service`、16 个 unit 文件。
- 源码计法外的"藏起来的轮询"（不计入 6，但必须纳入评估）：`pi-auto/src/units/lease/index.ts:162` 用 `every()` 包装的 10s 心跳；`pi-auto-bg/src/index.ts:130` 同样走 `every()`；`pi-wechat-gateway/src/ops.ts:130/164` 的 `for(;;)` + `sleep` 轮询；`pi-taskboard/src/boot/decide.mjs:215`、`pi-taskboard/src/cli.mjs:383` 的 500ms 循环。

宿主已有事件面（`git grep 'pi.on("' BASE` 统计，共 60 处注册）：`session_start`(17)、`session_shutdown`(12)、`agent_settled`(6)、`session_tree`(3)、`session_info_changed`(3)、`session_compact`(3)、`tool_result`(2)、`tool_call`(2)、`session_before_switch`(2)、`before_agent_start`(2)、`agent_start`(2)、`agent_end`(2)、`turn_end`(1)、`tool_execution_start`(1)、`agent_before_settle`(1)。**没有"任意文件写入"或"外部进程事件"钩子**——这是跨进程轮询无法全量去掉的根本约束。

仓内**当前没有任何 `fs.watch` / `watchFile` / inotify 调用**（`git grep -n 'fs\.watch|watchFile|inotify' BASE` 零命中），socket/pipe 只在 `web-search/bin/browserfetch.mjs:87`（临时 HTTP）和 `pi-wechat-gateway/src/login.ts:37`（`mkfifo`）出现。因此"数据流形"改造属于新增原语，需要统一封装。

## 2 轮询全量清单表

| # | 包 | 机制 / 间隔 | 位置(file:line) | 真正等待的状态 / 谁写 | 谁等 |
|---|---|---|---|---|---|
| 1 | pi-mailbox | `setInterval` 4000ms（`POLL_MS`） | `pi-mailbox/index.ts:93`、`pi-mailbox/index.ts:212`、`pi-mailbox/index.ts:218` | `inbox/<pid>/*.json` 新件；外部 `mailbox-send`/夜间脚本/网关写（`pi-mailbox/src/contract.mjs:103` 原子写） | 交互会话扩展 `drain()` |
| 2 | pi-session-registry | `setInterval` 15000ms 心跳 + 60s 节流 GC | `pi-session-registry/extensions/pi-session-registry.ts:207`、`pi-session-registry/src/registry.mjs:24`、`:27`(stale 90s)、`:33`(GC 60s) | 自写 `presence/<pid>.json` 的 `heartbeatAt`/`busy`；读方需 90s 内新鲜 | `mailbox-send`、peer-agent、taskboard |
| 3 | pi-session-integrity | `setInterval` 15000ms（`BEAT_MS`）扫描 + 5min claim 清理 | `pi-session-integrity/src/guard.mjs:38`、`pi-session-integrity/src/guard.mjs:352`、`pi-session-integrity/src/guard.mjs:387`、`pi-session-integrity/src/paths.mjs:16` | 会话文件 size/尾行是否被别的进程追加；owner 指针与 claim 心跳 | 本会话 guard |
| 4 | pi-auto（lease） | `every()` 10000ms（`DEFAULT_LEASE_MS`），`refresh()` 先续一次 | `pi-auto/src/units/lease/index.ts:20`、`:123`(3s 上限)、`pi-auto/src/units/lease/index.ts:162` | hub 的 `lastActivity` 不被空闲回收（hub 每 60s 扫，`IDLE_MS=600s`、`EVICT_IDLE_MS=30s`，注释见 `lease/index.ts:5`） | hub 回收器（纯时间驱动） |
| 5 | pi-auto-bg | `every()` 5000ms（`PI_AUTO_BG_POLL_MS`） | `pi-auto-bg/src/index.ts:129`、`pi-auto-bg/src/index.ts:130`、`pi-auto-bg/src/index.ts:152`、`pi-auto-bg/src/index.ts:387` | 子进程落 `rc` 文件（shell `printf > rcFile`，非原子，先截断后写）+ pid 存活 + deadline | 会话 `wake()` |
| 6 | pi-peer-agent | `setInterval` 5000ms（`peerPollMs`，500–60000 夹取） | `pi-peer-agent/src/peer-notice.mjs:62`、`pi-peer-agent/src/peer-notice.mjs:361` | presence 目录新条目 + peer-notice 点名件 | 同 cwd 会话 |
| 7 | pi-taskboard（cli run） | `setInterval` `ttl/3`（≥1000ms）续租 | `pi-taskboard/src/cli.mjs:209`、`pi-taskboard/src/cli.mjs:215` | SQLite `leases.expires_at`（reaper 按 TTL 收） | 其它抢任务的会话 |
| 8 | pi-plugin-kit | `setInterval` 通用原语 `every()` / `once()` | `pi-plugin-kit/src/time.mjs:73`、`pi-plugin-kit/src/time.mjs:96` | 无（库函数） | 调用方 |
| 9 | pi-auto（night） | 递归 `setTimeout` 到下个 `HH:MM` | `pi-auto/src/units/night.ts:38` | 墙上时钟到点（`PI_AUTO_NIGHT_REMIND` 默认 23:30） | 本会话 |
| 10 | pi-auto（boot-done） | 单次 `setTimeout` 硬超时（杀 CLI 子进程） | `pi-auto/src/units/session/boot-done.ts:150` | 子进程退出（已有 `exit` 事件，timer 只是上界） | 会话 |
| 11 | pi-auto-bg（kill grace） | 单次 `setTimeout` 10s 后 SIGKILL | `pi-auto-bg/src/index.ts:56` | 进程组退出 | 会话 |
| 12 | pi-auto-timer | 盘上 `timers/<pid>.json` 的 `setTimeout` 武装（不产生新站点） | `pi-auto-timer/src/store.ts:17`、`pi-auto/src/units/night.ts:38` | `dueAt` 时钟 | 会话 |
| 13 | pi-hub-client / pi-auto | HTTP 调用与 60s 能力缓存（`hubTtl`），无轮询 | `pi-hub-client/index.mjs:100`、`pi-hub-client/index.mjs:231`、`pi-agent-handoff/src/provider.ts:215` | hub HTTP 响应 | 调用方 |
| 14 | pi-taskboard（cli claim --wait） | `for(;;)` + 500ms sleep 轮询 SQLite | `pi-taskboard/src/cli.mjs:383`、`pi-taskboard/extensions/pi-taskboard.ts:257` | DB 里出现 ready 任务（其它进程 `withTx` 写入） | CLI / 工具调用 |
| 15 | pi-taskboard（boot） | `awaitDesktopGate` 5000ms 轮询 `probe()`；`waitReady` sleep 轮询 hub `/ready` | `pi-taskboard/src/boot/decide.mjs:8`、`pi-taskboard/src/boot/decide.mjs:193`、`pi-taskboard/src/boot/decide.mjs:215`、`pi-taskboard/src/boot/run.mjs:61` | systemd user unit 状态（`systemctl is-active` 外部状态）/ hub HTTP 就绪 | `taskboard boot` 一次性进程 |
| 16 | pi-wechat-gateway | 长轮询 `getUpdates(timeoutMs)` + 退避（1s→2s→4s… 上限 60s） | `pi-wechat-gateway/src/gateway.ts:422`、`:425`、`pi-wechat-gateway/src/gateway.ts:384` | iLink 服务端新消息（服务端长连接，已是事件形） | 网关主循环 |
| 17 | pi-wechat-gateway（ops） | `waitForLogin` 1500ms 轮询 `login.json`；`waitHealthy` 500ms 轮询 `heartbeat.json` | `pi-wechat-gateway/src/ops.ts:129`、`pi-wechat-gateway/src/ops.ts:130`、`pi-wechat-gateway/src/ops.ts:164` | 登录子进程经 FIFO/文件交换写的 stage；网关写的心跳（90s 内新鲜） | `pi-wechat-gateway login/start` CLI |
| 18 | pi-taskboard（systemd） | timer 15s 泵 + 5min 预约调度 + 开机 90s 一次性 | `pi-taskboard/systemd/taskboard-pump.timer:6`、`pi-taskboard/systemd/taskboard-boot-schedule.timer:6`、`pi-taskboard/systemd/taskboard-boot.timer:6` | DB ready 任务 / `at`/`every` 时间点 / 开机时刻 | systemd 触发 oneshot |
| 19 | archive（systemd） | 夜间 wrapup 23:00/5、cron、watchdog、limbus-morning 4 个 timer | `archive/systemd/pi-nightly-wrapup.timer`（`OnCalendar=*-*-* 23:00/5`）等 | 时刻/外部批处理 | 归档，不活跃 |
| 20 | web-search / 其它 | 一次性 HTTP/进程超时（`setTimeout` 仅作上界） | `web-search/src/keyring.ts:68`、`web-search/bin/browserfetch.mjs:146`、`pi-session-integrity/src/commands.mjs:27`、`pi-project-rules/src/gate.mjs:67` | 网络/子进程返回 | 单次调用 |
| 21 | pi-agent-handoff | `withTimeout` 竞速上界 + `pending` 窗口兜底 | `pi-agent-handoff/src/wait.ts:46`、`pi-agent-handoff/src/provider.ts:196` | 交接 Promise / 宿主 settle 事件（超时只是兜底） | 会话 |

## 3 可行性矩阵（24 项：A 4 / B 5 / C 8 / D 7）

| # | 项 | 判级 | 目标形态（事务触发 / 数据流） | 约束 / 风险 | 最小设计 |
|---|---|---|---|---|---|
| M1 | mailbox 4s 扫描 `pi-mailbox/index.ts:212` | **A** | 数据流：`fs.watch(inbox/<pid>)` 收到 `rename` 即 `drain()`，debounce 50–100ms | 原子写（tmp+rename）保证只见完整件；若写方直写会先见半截（现有 `.bad` 扣件已兜底）；NFS/网络盘 inotify 不可靠；高并发重命名可能合并事件 | 抽 `watch.ts`：`watch+debounce` 主路，保留 4s（可放宽 10s）interval 兜底 |
| M2 | auto-bg 5s 轮询 `pi-auto-bg/src/index.ts:130` | **A** | 数据流：watch `bg/<id>/` 目录，`rc` 文件出现/变化触发结单；deadline 用独立单次 `setTimeout` | `rc` 由 shell `> rcFile` 非原子写（`index.ts:387`），事件可能落在空文件窗口 → debounce 后重读直到稳定；进程被杀无 rc 时仍需 pid+deadline 兜底 | watch 目录 + 200ms 稳定重读 + 保留 5s（或 15s）兜底轮询 |
| M3 | wechat `waitForLogin` 1500ms `pi-wechat-gateway/src/ops.ts:130` | **A** | 数据流：watch 登录状态目录，`login.json` 变化即读；deadline 保留 | 写方是独立登录子进程，同机同一 stateDir；CLI 生命周期短，watch 句柄简单；需在 `finally` 关闭 watcher | watch dir + 100ms debounce + 原 deadline；兜底保留 1500ms→3s |
| M4 | wechat `waitHealthy` 500ms `pi-wechat-gateway/src/ops.ts:164` | **A** | 数据流：watch `heartbeat.json`（网关进程每拍重写/rename） | 需确认心跳是原子 rename（否则忽略空文件事件）；避免每次写入触发多次回调 | watch 文件/父目录 + debounce 100ms + 保留 500ms 兜底 |
| M5 | session-integrity 15s 扫描 `pi-session-integrity/src/guard.mjs:387` | **B** | 混合：会话文件增长用 watch 触发（**外部进程写会话文件是唯一事件源**），owner/claim 心跳与 5min prune 仍定时 | 会话文件被 pi 高频 `appendFileSync`（`proc.mjs:55` 注释），事件密集需 debounce；proc 扫描（`detectConflicts`）无事件源必须保留周期；watch 自身崩溃要降级回 timer | watch 会话文件父目录（`rename`/`change`）+ 2s debounce 触发 `scan()`；周期 timer 保留（可 15s→30s），`scanMs` 节流不改 |
| M6 | peer-notice 5s `pi-peer-agent/src/peer-notice.mjs:361` | **B** | 数据流：watch presence 目录 + notice 目录 | presence 每 15s 被所有会话重写 ⇒ 事件本身就是周期性噪声，收益只有"加入延迟 5s→<1s"；必须保留 `knownPids` 去重与基线语义 | watch 两目录 + 500ms debounce；保底 timer 保留；注意 `stop()` 时关闭 watcher |
| M7 | taskboard claim --wait 500ms `pi-taskboard/src/cli.mjs:383`、`extensions/pi-taskboard.ts:257` | **B** | 数据流：watch SQLite `-wal` 文件变化 + 500ms 兜底；或对端写 `ready` 通知表后 `touch` 唤醒文件 | SQLite 无跨连接 notify；WAL 被 checkpoint/rename 会丢失 watch inode（Linux 需 watch 目录而非文件）；写方多（CLI/工具/扩展）无法保证一致 touch | 封装 `watchWal(dbPath, onChange)`（watch 目录过滤 `-wal` 文件名）；`--wait` 循环里改 `await wakeOrSleep(500)`；事务后回调只在 taskboard core 单一出口加 `touch(wakeFile)`（可选增强） |
| M8 | taskboard-pump 15s timer `pi-taskboard/systemd/taskboard-pump.timer:6` | **B** | 事件+定时混合：`withTx` 成功后 touch `state/pump.wake`，配 `taskboard-pump-wake.path`（`PathChanged=`）立即起一次；timer 降频到 60–120s 兜底 | 需要**所有写方经同一 core 出口**（否则漏唤醒）；path unit 有 inotify 合并延迟；单实例 `flock`（`taskboard-pump.service:10`）已有，幂等安全；网络盘/NFS 不可用 | 新增 path unit + 保留 `OnUnitActiveSec=15s→60s`；服务内 flock 不动；先加成对开关灰度 |
| M9 | session-registry 15s 心跳 `pi-session-registry/extensions/pi-session-registry.ts:207` | **C** | 保留周期：心跳是"我还活着"的时间采样，事件无法生成心跳；已有 `agent_start`(:239)/`agent_settled`(:244)/`session_info_changed`(:232) 边沿刷新 | 读者按 `heartbeatAt` 90s 判过期（`registry.mjs:27`）；删 timer 会让空闲会话被当僵尸 | 不动 timer；仅可在 GC 触发点上避免与所有会话同拍（加 ±jitter） |
| M10 | auto lease 10s 心跳 `pi-auto/src/units/lease/index.ts:162` | **C** | 保留周期：对端 hub 是 60s 定时回收（时间驱动），无推送通道；`refresh()` 已做"等待件变化立即续一次"（`:161`） | 间隔必须显著小于 `EVICT_IDLE_MS=30s`；请求 ≤3s 超时(:123)；无事件可等 | 不改间隔；可加退避上限或 ±1s jitter 避免同刻风暴；可选在 `agent_start/agent_end` 再 `refresh()` |
| M11 | taskboard run 续租 `pi-taskboard/src/cli.mjs:209` | **C** | 保留周期：子进程退出已有 `child.on("exit")`（`:218`）事件驱动，timer 只为 TTL 续命 | TTL 默认由 claim 决定，reaper 时间驱动；改成"子进程有输出才续"会漏长静默任务 | 不动；可把间隔下限从 1000ms 提到 2000ms 减少写放大 |
| M12 | night timer `pi-auto/src/units/night.ts:38` | **C** | 保留定时（时钟事件）。可选方案：跨天提醒改 systemd timer + `mailbox-send`（`time.mjs:14` 与 `timer/store.ts:3` 注释已给此口径） | `setTimeout` 可靠上限（`store.ts:17` `MAX_TIMER_MS=7d`）；跨天重排已处理；会话内实现简单可靠 | 不动；若做，只在"会话已退出仍要提醒"场景加 timer+mailbox |
| M13 | taskboard-boot-schedule `OnCalendar=*:0/5` | **C** | 保留周期：`at/every` 是"未来时间点"驱动，事件源就是时钟；`Persistent=true` 补跑靠去重幂等 | 改成逐条目 transient timer 会引入大量 unit 且难补跑；误差 ≤5min 是已知口径 | 不动；可选把 `*/5` 提到 `*/1` 或 per-entry `systemd-run --on-calendar` |
| M14 | boot desktop_gate 5s 探针 `pi-taskboard/src/boot/decide.mjs:193` | **C** | 保留周期：探测的是 systemd user unit 外部状态，无廉价本地事件源（D-Bus signal 需引依赖且需 session bus 权限） | 仅开机一次性、`graceMs` 有限（几百秒）；改为 1s 更费 CPU；失败路径已宽松 | 不动；最多把 `DEFAULT_POLL_MS=5000` 设可配 |
| M15 | boot waitReady sleep `pi-taskboard/src/boot/run.mjs:61` | **C** | 保留周期：等 hub HTTP `/ready`，远程就绪只能轮询（或 SSE 不支持） | 一次性、有硬上限（`boot --wait-ready 60s`）；改事件需 hub 加协议（`pi-hub-client` 不含） | 不动 |
| M16 | archive nightly-wrapup timer `OnCalendar=*-*-* 23:00/5` | **C** | 保留周期：时刻驱动，去重靠脚本（`Persistent=false` 有意不补跑） | 归档目录不在活跃部署面 | 不动 |
| M17 | 通用原语 `every/once` `pi-plugin-kit/src/time.mjs:96`/`:73` | **D** | —（库函数；所有改造仍需要它做兜底） | 改它等于改所有调用方语义 | 不改；可另加 `watchUntil` 新原语而非改旧原语 |
| M18 | auto-bg kill grace 10s `pi-auto-bg/src/index.ts:56` | **D** | 保留：SIGTERM→SIGKILL 的延迟动作不是轮询 | 无状态可等（等进程退出应由 `exit` 事件，但 detached 跨进程拿不到）；身份复已核对 | 不改 |
| M19 | boot-done runCli 硬超时 `pi-auto/src/units/session/boot-done.ts:150` | **D** | 保留：子进程 `exit` 已是事件驱动，timer 只是上界 | 去掉会把播报卡死 | 不改 |
| M20 | handoff `withTimeout`/`pending` 兜底 `pi-agent-handoff/src/wait.ts:46`、`provider.ts:196` | **D** | 保留：宿主事件（`agent_settled`/切换）驱动主路径，timer 是"pending-lost"留证兜底 | 去 timer 会静默丢交接 | 不改 |
| M21 | wechat iLink 长轮询 `pi-wechat-gateway/src/gateway.ts:422`/`:425` | **D** | 保留长轮询：已是最接近数据流的形态（服务端 hold + 退避） | 改 webhook/推送需要公网回调入口与公网可达，本机无；改 SSE 依赖 vendor SDK | 不改；退避 1s→60s（STARTUP_POLL_BASE_MS=1000）保留 |
| M22 | taskboard-boot 一次性 `OnBootSec=90s` | **D** | 保留：开机事件只能由 systemd 表达 | 改 path/事务无意义；`Persistent=false` 防误重复拉起 | 不改 |
| M23 | 归档 3 个 timer（cron/watchdog/limbus-morning） | **D** | 保留（archive/ 下，不在活跃部署路径） | 已废弃，改造无收益 | 不改 |
| M24 | 一次性网络/CLI 超时 7+ 处（`web-search/src/keyring.ts:68`、`browserfetch.mjs:146` 等） | **D** | 保留：`setTimeout` 仅做调用上界，不是轮询 | 去超时会导致请求悬挂 | 不改 |

## 4 重点项详细改造设计

### 4.1 pi-mailbox 4s（`pi-mailbox/index.ts:212`，`POLL_MS=4000`）
- **现状**：`session_start` 起 `state.timer ??= setInterval(drain, 4000)`，`drain` 里 `fs.readdirSync(inboxDir)` 扫 `*.json`（`pi-mailbox/src/delivery/drain.ts:200`）；`drain` 内部用 `claim` 重命名抢占，天然幂等。写方只走 `writeMessage()` → `atomicWriteJson`（`pi-mailbox/src/contract.mjs:103`，tmp+rename）。
- **真正等待**：外部进程（`mailbox-send`、nightly、网关）在本地 `inbox/<pid>/` 落一个新文件名。这是典型"数据流"事件。
- **事务/数据流落点**：`fs.watch(inboxDir, { persistent:false })` 监听 `rename` 事件 → 100ms trailing debounce → `drain(pi)` 复用现有路径。保留现 4s interval 作为兜底（建议 4s→10s，避免重命名合并/网络盘漏事件）。`ctx.ui.notify` 与 `sendUserMessage` 路径零改动。
- **风险**：NFS/overlay 上的 dnotify/inotify 可能收不到事件（必须保留兜底）；目录被 `dropStaleHandoffs`/清理重命名时也会触发事件（无害，drain 幂等）；`state.timer` 清理点与 watcher 必须一起 `teardown`/`unref`，避免 reload 泄漏句柄；Linux `fs.watch` 单目录句柄数有限（每会话 1 个）。
- **最小设计**：新增原语建议落在 `pi-plugin-kit`（`time.mjs` 同级）或经 `pi-auto-core` 再导出（`pi-auto-core/src/ports.mjs:6` 的 change handler / waiting port 注释已提到「等待件变化 → pi-auto 刷底栏 + 续 lease」的进程内通知形）；在 `pi-mailbox` 新增 ~40 行 `watchInbox(dir, onChange)`（`fs.watch` + `setTimeout` debounce + `try/catch` 降级为只跑 timer），`session_start` 里与 `setInterval` 并列创建，`teardown` 双清。
- **优先级**：P0（延迟 0–4s→<0.2s，收益最直接、写方已原子写）。

### 4.2 pi-session-registry 15s（`pi-session-registry/extensions/pi-session-registry.ts:207`）
- **现状**：每 15s 跑 `maybeCollectGarbage` + `writePresence`，写 `presence/<pid>.json`（`heartbeatAt`、`busy`），stale 判定 90s（`registry.mjs:27`），GC 60s 节流（`registry.mjs:33`）；事件钩子已覆盖 `session_start`/`session_info_changed`/`agent_start`/`agent_settled`/`session_shutdown`。
- **真正等待**：读方（`mailbox-send` 的 `--stale 90s`、peer-agent、taskboard）要区分"会话在线但空闲"与"进程已死"。这是**时间戳证据**，不存在"被写触发"的事件源。
- **事务/数据流落点**：无（结论：保留定时）。能改的只是"减少写放大"：`agent_start`/`agent_settled` 已在 `:239/:244` 边沿写一次，timer 只负责续 `heartbeatAt`；可给 interval 加 0–2000ms jitter 避免同拍写风暴；`busy` 变化可考虑 `agent_end` 钩子（当前无）。
- **约束与兜底**：不能删 timer；若未来有 hub 推送/集中注册表再议。**优先级**：P3（不改，仅可选 jitter）。

### 4.3 pi-session-integrity 15s（`pi-session-integrity/src/guard.mjs:387`）
- **现状**：`BEAT_MS=15000`（`guard.mjs:38`），每拍 `scan()`：stat 会话文件 size 增长率、`detectConflicts`（含 `scanProc` 进程表扫描）、每 5min `pruneStaleClaims`（`:352`）；owner/claim 心跳也按拍写。
- **真正等待**：① 会话文件被别的进程追加（外部写方，有事件源：文件系统）；② 是否还有别的活进程写这个会话（进程表快照，无事件源）；③ 自己的 owner/claim 心跳保持不老（时间驱动）。
- **事务/数据流落点**：仅 ① 可事件化——`fs.watch` 会话文件父目录（或文件本身），`change`+500ms–2s debounce 触发 `scan(ctx,"fs-watch")`；②③ 保留周期。周期 timer 保留并可放宽到 30s（watch 负责低延迟，timer 负责兜底与 proc/claim 节拍）。
- **风险**：会话文件追加极频繁（每行每次 `appendFileSync`）导致事件风暴，必须 debounce+合并；watch 触发时 `scan` 里的增长阈值/软告警连击逻辑（`softStreak`）要防抖，否则误报；`force:true` 的 `selfCheck`（`:418`）不要被 watch 复用。
- **最小设计**：`startTimer` 旁增加 `startWatch(sessionFile)`；`scan` 加 `origin` 参数已存在（`:388` 传 `"timer"`），新增 `"watch"` 便于审计区分；测试用 `fs.appendFileSync` 触发 vs 无写入阴性对照。
- **优先级**：P1（多写冲突是安全议题，但收益中等；务必保留周期扫描）。

### 4.4 pi-auto-bg 轮询（`pi-auto-bg/src/index.ts:130`，默认 5000ms）
- **现状**：有未结单 job 就 `every(interval, ...)` 轮询：读 `jobs` 索引 → `readJobRc(job)`（空文件视为"写方截断中窗口"，`:152`）→ `pidAlive` 判死 → deadline 超时 `killJobGroup`（`:173`，`killJobGroup` 内 10s SIGKILL 宽限 `:56`）。命令以 detached 子进程跑，结束时 shell `printf '%s' "$?" > rcFile`（`:387`）落 rc。
- **真正等待**：外部子进程退出并把 rc 写到 `bg/<id>/rc`（或 out.log 增长）。事件源清楚、同机本地文件。
- **事务/数据流落点**：watch `bg/<id>/` 目录（`rc` 出现即触发）；由于 rc 非原子写，事件后等 100–200ms 再读，若读到空再延 200ms 重试至 1s；读到非空即走原"结单 + wake"路径。deadline 超时改由单个 `setTimeout`（已有 `bgDeadlineAt` 现算）触发 `killJobGroup`，避免轮询才发觉超时（迟到最多 5s）。保底仍留 5s~15s interval 轮询防丢事件/pid 复活判死。
- **风险**：目录不存在/被 prune（`pruneDeadBgDirs`）导致 watch 失效 → watch `bgRoot` 或每次 refresh 重建；`settledAt` 条目在可能被别的会话收养（`adoptWaiting`）后需要 refresh 重建 watcher；`unref` 必须保留，不能拖住宿主退出；wr 写 rc 与写 jobs 索引的竞态由现有 `refresh()` 空转逻辑兜底。
- **最小设计**：`createBgUnit` 内 `refresh()` 时对每个未结单 job 的目录建 watcher（Map<id, FSWatcher>），关闭时统一 close；`every` 轮询保留但间隔默认 5000→15000 作为兜底。
- **优先级**：P0（最直接的"等子进程结束"语义，延迟 5s→毫秒级）。

### 4.5 pi-auto lease 心跳（`pi-auto/src/units/lease/index.ts:162`，默认 10s）
- **现状**：`resolveLeaseEndpoint` 要求 `PI_HUB=1`+`PI_HUB_URL`+`PI_HUB_TOKEN`（`:66`）；`hasWaiting()`（timer/bg 计数>0）时 `refresh()` 先 `tick()` 一次再 `every(10s)`；请求 `POST /v1/sessions/:id/lease`，3s abort（`:123`），`inflight` 去重（`:146`）。
- **真正等待**：hub 的空闲回收器（注释 `:5`：每 60s 扫、`IDLE_MS=600s`、`EVICT_IDLE_MS=30s`），它只看 `lastActivity` 时间戳，**没有推送/订阅协议**（`pi-hub-client` 只有 request/response，`index.mjs:231`）。
- **事务/数据流落点**：不存在可等待事件；最接近的做法是等待件集合变化时立即续一次（已实现）。可选优化：在 `agent_start`/`agent_end`/`tool_call` 事件上也 `refresh()`（`pi-auto.ts:103` 等已多处调用），以及把 10s 改成"到期前 1/3 余量续租"的单一 deadline 调度（仍属定时，不是事务触发）。
- **约束**：不能把间隔拉到接近 30s（网络抖动/事件循环卡顿会导致被 evict）；`dispose` 与 `off` 必须停表（已有 `keepAlive` 闸）。**优先级**：P3（不改间隔，只可选 jitter）。

### 4.6 systemd timers（7 个）与 wechat 长轮询
- **pump（15s，`taskboard-pump.timer:6`）**：典型"有活才忙"的周期泵。事务/数据流落点：`taskboard` 所有写操作经 `withTx`（`pi-taskboard/src/db.mjs:173`，`BEGIN IMMEDIATE` + `COMMIT`）统一出口；在 `COMMIT` 成功后 `touch(state/pump.wake)`（原子写文件），配 `taskboard-pump-wake.path`（`PathChanged=`）立即触发 `taskboard-pump.service`；服务端 `flock -n`（`taskboard-pump.service:10`）已保证单实例幂等。**必须保留 timer 兜底**（改成 60s）覆盖：非 core 路径的写方、漏 touch、path unit 在 NFS/容器内不可用、inotify 队列溢出。也可用 SQLite trigger 写 `notify` 表 + 另起 watch 器，但跨进程仍需文件/watch 做桥，复杂度高于 touch 文件。判 **B**，优先级 P1。
- **boot-schedule（`OnCalendar=*:0/5`，`Persistent=true`）**：时间是唯一事件源，`at/every` 落点误差 ≤5min 是口径，保留（C）；若要求更准只能 per-entry `systemd-run --on-calendar`，不是事务触发。
- **boot（`OnBootSec=90s`）**：一次性开机事件，保留（D）。
- **archive 4 个**：归档，保留不动（D/C）。
- **wechat 长轮询（`gateway.ts:420-428`）**：`while(!signal?.aborted)` 中 `getUpdates(timeoutMs)` 服务端 hold，已是最优"事件形"；失败退避 `1s/2s/4s…60s` 与启动重试（`STARTUP_POLL_BASE_MS=1000`）保留（D）。仓库内 `.service` 用 `Restart=always` + `RestartSec=10` + `RestartPreventExitStatus=3 78` 做进程级兜底，也不应改。
- **wechat 文件等待（`ops.ts:130/164`）**：`waitForLogin` 等登录子进程写 `login.json`（子进程与 CLI 通过 FIFO/文件交换，`src/login.ts:37`），`waitHealthy` 等网关写 `heartbeat.json`；两者同机同 stateDir，改 `fs.watch`+debounce（A），保留原 interval 作兜底。

## 5 不该改 / 保留项及理由

1. **心跳/租约类周期写**（registry 15s、lease 10s、taskboard run `ttl/3`、integrity claim 心跳）：等待的对方是**时间驱动的回收器**，没有任何事件可订阅；删定时器等于让对方误判死亡。简单可靠优于复杂。
2. **纯上界 `setTimeout`**（`wait.ts:46`、`boot-done.ts:150`、`bg/index.ts:56`、`provider.ts:196`、`web-search` 各超时、`session-integrity/commands.mjs:27`、`project-rules/gate.mjs:67`）：它们不是轮询，是"永不悬挂"的安全网；事件驱动路径已存在（`child.on("exit")`、Promise、宿主 settle）。
3. **已事件化但保留兜底的**（handoff、boot-done）：去掉 timer 只会把失败变静默。
4. **时刻/开机驱动的 systemd timer**（boot 90s、boot-schedule 5min、nightly-wrapup、archive）：`at/every` 语义就是日历；改 path unit 是错配。
5. **iLink 长轮询**：已是服务端事件流；改 webhook 需公网可达的回调入口（本机/学校网络不可得），改 SSE 依赖 vendor SDK。
6. **库原语 `every/once`**（`time.mjs:73/96`）：所有改造的兜底依赖它；应新增 `watchUntil` 而不是改语义。
7. **低频（≥15s）且无本地事件源的探针**（desktop_gate 5s/systemd 状态）：一次开机任务，改 D-Bus 需引依赖与权限，收益 < 风险。
8. **通用风险提示**：`fs.watch` 不递归、事件可合并/丢失、NFS/SMB/容器 overlay 上不可靠、句柄泄漏会拖住进程（必须 `.unref()`+teardown 双清）、跨进程 rename 可能先见空文件（必须 debounce+稳定重读）。因此**任何改造都必须"事件主路 + 定时兜底"双轨**，而不是替换定时器。

## 6 后续门禁与测试建议（含阴性控制 / 自证）

- **门禁判据脚本**：已有 `.pi/plans/polling-trigger-investigation-20261219/legs/p1-polling.sh`（报告存在、≥120 行、覆盖 10 个包名、关键词、≥20 个 file:line 锚点、≥35 个数字 token、含 207/23/24 且 `measure-poll.mjs` 复算 `intervals=6,timeouts=23`）。
- **重算门禁**：改造落地前重新跑 `measure-poll.mjs`，确认 `setInterval` 数（现 6）变化符合预期（如 mailbox+auto-bg 改造后不新增裸 `setInterval`，新原语走 `pi-plugin-kit` 单点）。
- **阳性测试**：watch 收到真实原子写（tmp+rename）后应在 ≤200ms 内触发一次回调；mailbox 写新件应一次 `drain` 投递；auto-bg `printf > rc` 模拟空文件窗口后 300ms 内完成结单且只 wake 一次；claim --wait 在另一进程 `withTx` 提交 ready 任务后 ≤1s 返回。
- **阴性控制**：无写入时 watch 不触发（等待 5s 断言 0 次回调、CPU 不涨）；仅重写同一文件心跳而无新件时 peer-notice 不重复 `announce`（`knownPids` 去重）；mailbox 收到 `.bad`/`.dropped` 改名事件不得重复投递（幂等）。
- **丢事件/兜底自证**：强制关闭 watcher（测试注入 `watchImpl: () => ({ close(){}, on(){ throw new Error("ENOSYS") } })`）后，timer 兜底仍应在原间隔内投递——证明"删 timer"不是可选项；NFS/无 inotify 场景用 mock 抛错验证降级。
- **资源门禁**：reload/teardown 后 `process.getActiveResourcesInfo?.()` 不含多余 FSWatcher/Timer；`unref` 断言（子进程能正常退出）；每会话 watcher 数 ≤2（inbox + 可选 presence）。
- **竞态测试**：rc 空文件窗口（先截断再写，`bg/index.ts:152`）、owner 指针被外部释放（`guard` 降 follower 后重建）、`/new` 与 `/fork` 换会话时旧 watcher 关闭（`registry` v2 条目按 `sessionId` 归属鉴权，`timer/store.ts:17` 口径）。
- **分阶段落地顺序**：P0 mailbox → auto-bg（同属"文件投递事件化"，先抽共享 `watch` 原语）→ P1 integrity 文件增长 + wechat ops + pump path unit → P2 观察其余 B 项（peer-notice、claim --wait）；C/D 项只做文档与回归保护，不改行为。

## 7 附：关键事实与复算记录（直接证据）

- `measure-poll.mjs` 2026-12-19 实测输出已原样记录于 §1，字段 `sourceFiles=207`、`intervals=6`、`timeouts=23`、`timerUnits=7`、`pollMentions=68`；sites 数组 29 条（6 interval + 23 timeout）逐条列出路径与行号。
- `git grep -n 'fs\.watch|watchFile|inotify' 68977aa...` 零命中 ⇒ 本报告所有 `fs.watch` 方案均为**新增设计**，不是既有能力（属解释/建议，非现状陈述）。
- `pi.on("` 事件注册 60 处（`session_start` 17 次、`session_shutdown` 12 次、`agent_settled` 6 次…）经 `git grep` 统计；宿主事件面真实存在但仅限本会话生命周期，跨进程文件写无事件钩子（直接证据 + 推断）。
- SQLite 事务事实：`pi-taskboard/src/db.mjs:125` `PRAGMA busy_timeout=5000`、`:126` `journal_mode=WAL`、`:173` `BEGIN IMMEDIATE`；SQLite 不提供跨进程变更通知（技术常识，属推断，已据此把 claim --wait 与 pump 判 B 而非 A）。
