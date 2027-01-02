# Changelog

## 0.22.2 — 2027-01-02

- **不兼容变更**：不再合并或按 `dedupeKey` 过滤同源普通件。重试请使用稳定的 `id`；原台账有效 ID 继续生效。升级前请停用 ≤1.x 写方并核对遗留件。
- 同时标明 `from: "pi-auto"` 和 `kind: "handoff"` 的旧交接改在认领时隔离留证（`.stale` / `legacy-auto-handoff`），即使重启或恢复也不投递。`--from pi-auto` 本身不触发隔离。旧导出名保留；[迁移说明](README.md#旧版-auto-迁移)。
- **不兼容预告**：`format:legacy-auto-delivery` 计划于 1.0.0 移除；当前命中 `from: "pi-auto"` 旧来源时每进程提示一次，不打印消息内容。请停用旧 Auto 写方，清点旧交接件；普通重试复用稳定的 `id`。

## 0.22.1 — 2027-01-01

- `extensions/presence-writer.ts` 直接维护在线名册，不再依赖 `pi-session-registry`。投递与名册仍由两个入口分别加载；名册 v2、心跳、清扫、旧开关、日志路径与按实例清理行为不变。
- 直接依赖 `pi-presence-contract >=0.1.0`、`pi-plugin-kit >=0.6.22`、`pi-session-inject >=0.1.1`。迁入 writer 生命周期测试，包内类型检查覆盖扩展入口。

## 0.22.0 — 2026-12-31

- 任务板和 peer 完成回调在 Auto 暂停或停用期间只留回执，不注入或自动恢复。需配套 `pi-auto-core@^1.1.0`，由 `pi-auto-unattended@>=9.1.0` 写入暂停状态。
- 批注会话认领时优先使用 Taskboard 的批量只读接口；旧版继续逐条查询。

## 0.21.0 — 2026-12-31

- 等待箱改用 Auto Core 1.x 的 `/waiting`，认领过滤消费任务板新契约。

- `pi-mailbox/tasks`（`CLAIMED_TASK_API_VERSION=2`）：`claimedTask` 只接受 `pi-taskboard/contract` 的当前有效认领
  （`valid:true`/`status:"active"`），保留 `observedAt`/`expiresAt`/`taskExpiresAt`/`status`/`matchedBy`；
  非活跃/历史形状返回 `null`，不再回退到 handoff。新增 `readHandoffContext` 与 `annotateClaimedTasks` 的独立
  `handoffContext` 字段（`kind:"handoff-history"`、`historical:true`、`active:false`），交接审计只作历史上下文展示。
- `mailbox-send --list`：文本把历史交接标成 `[交接历史[:event] @at] title`，`--list --json` 增加派生字段
  `handoffContext`（不落盘）；`--avoid-claimed` 只按当前有效 `claimedTask` 排除，历史 handoff、过期/释放/
  另一会话的租约都不排除在线空闲会话，也不触发 `[all-claimed]` 或误 spawn。无 `sessionId` 的在线条目由任务板
  契约按 `pid`+`procStart` 兜底；有 `sessionId` 不跨会话回退。缺来源包/读失败/未知未来 schema 继续 fail-open
  为无活跃认领（文档写明可能重投的后果）。
- 用例：`test/claimed-task-unit.test.mjs` 与 `test/claimed-task-routing.test.mjs` 覆盖过期/释放/另一会话租约、
  PID/procStart 正反例、仅历史 handoff、未来 schema/坏库 fail-open、旧路由与 spawn/wake 用法门回归。


### 附件白名单变更与台账锁下沉

- **BREAKING**：`src/attachments.ts#uploadsDirs` 删除旧 hub 私有 env `PI_HUB_UPLOAD_DIR` 与 `<home>/.cache/pi-hub/uploads` 旧根。
  白名单现在只有两种形态：`PI_MAILBOX_UPLOAD_DIRS` 设了 ⇒ 只认这些根（`path.delimiter` 多根）；否则 ⇒ 单根 `<agentDir>/uploads`。
  旧 hub 根下的附件路径不再放行（降级为正文 `[附件] <path>` + `error.log` `outside-allowlist`）；需要多根就设 `PI_MAILBOX_UPLOAD_DIRS`。
  同步更新 `docs/contract-mailbox.md` §2 白名单段、`scripts/private-patterns.mjs` 的 `cache-private` allow 规则（移除该例外）、
  `scripts/prepublish-scan.mjs` 干净样本行与本包 README/测试。
- `src/delivery/ledger.ts` 的投递台账跨进程锁改为薄包装 `pi-plugin-kit` 的 `acquireFileLock` / `releaseFileLock`
  （token + 陈旧回收 + TOCTOU 复核算法与 `pi-auto-core` 等待锁共用一份）。保留默认 `attempts=15`（1 + 14 重试）、
  失败 `logLine("error", {where:"delivered-ledger-lock",...})` 与布尔返回；行为不变。
- `bin/mailbox-send` 的 `comm` / `ppidOf` / `owningPiPid` 改用 `pi-plugin-kit` 的 `procComm` / `procAncestors`（内部 `procPpid`），
  保留 `comm === "pi"` 优先、最多 64 跳、不查 pid 1 的上溯语义。
- 依赖下限 `pi-plugin-kit >=0.6.12` → `>=0.6.22`。
- 保留：`src/resume.mjs`、`pi-hub-client` 依赖、`src/contract.mjs`（不加 hub 退役范围以外的改动）。

## 0.20.0 — 2026-12-30（会话认领任务可见 + `--avoid-claimed` 路由）

- 新增纯 Node 只读读面 `pi-mailbox/tasks`（`readClaimedTask` / `annotateClaimedTasks`）：按在线会话条目合并
  `pi-taskboard/contract`（doing/reserved 租约与成员槽，sessionId 优先、pid+procStart 兜底）与
  `pi-agent-handoff/contract`（交接审计 goal / brief 首行）两个可选来源；缺包/读失败/未命中一律 fail-open `null`。
  `pi-taskboard` / `pi-agent-handoff` 以 optional peer dependency 声明，不装也能照旧跑。
- `mailbox-send --list` 文本追加 `[source[:taskId] state] title`，`--list --json` 派生字段 `claimedTask`（不落盘）；
  `PI_MAILBOX_CLAIMED_TASKS=0` 可关掉整层读取。
- 新增 opt-in `--avoid-claimed`（只配 `-C`、无身份选择器/`--all`/`--wake`）：排除已认领会话后再判命中/歧义；
  剩余 0 且配 `--spawn-if-missing` 走既有 `pi-peer-agent --source mailbox` 拉起新会话路径（不写 inbox），
  未配 spawn 则 exit 3 `[all-claimed]`；任务归属读不到时按未认领处理，默认行为与旧版完全一致。
- 文档：`docs/contract-mailbox.md` 新增 §8.3（协议字段/contractVersion 2 不变）；README 增补选项/环境变量/说明。
- 用例：新增 `test/claimed-task-routing.test.mjs`（两来源展示、混合/全认领/旧模式阴性控制、fail-open、用法门、
  真 `pi-peer-agent` + 假 hub e2e）与 `test/claimed-task-unit.test.mjs`（优先级/回退/缓存）。


## 0.19.0 — 2026-12-30

- 提高 `pi-plugin-kit` 和 `pi-session-registry` 依赖下限，确保文件时间读取和名册写入入口可用。

- 新增 `PI_MAILBOX_RESUME_IF_OFFLINE=1`：精确目标离线排队后尝试经本机 Hub 恢复原会话；相邻的纯文本 peer / 任务板完成回调合并后以原生 `steer` 插队、逐 ID 记账，包括旧版 `followUp` 和离线补投件。离线件保留过期时间，干跑不落件。

## 0.18.5 — 2026-12-29（投递账本短锁合并，修丢更新）

- `delivered-ids.json` 提交改为短锁内重读磁盘台账并与内存按 id 合并（同 id 取最大时间戳），再按 TTL 裁剪后原子写回；交错批次/多 pid 并发提交不再互相覆盖丢幂等键（`<state>/delivered-ids.json>.lock`，O_EXCL + token 复核 + 陈旧锁回收，拿不到锁时 fail-open 只记日志）。
- 新增 5 个回归用例（双实例交错、跨进程交错、延迟 resolve、TTL 裁剪、陈旧锁回收）；用例 165 → 176。README 同步。

## 0.18.4 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.18.3 — 2026-12-27（presence 读面改直接消费 pi-presence-contract）

- `src/presence.mjs` / `src/paths.mjs` / `src/contract.mjs`：名册读面（`pidAlive` / `PRESENCE_REQUIRED` / `readPresence` / `listPresence`、`registryRoot` / `presenceDir`、`writePresenceFile`）改为直接 import 零依赖 `pi-presence-contract`（不再经 `pi-session-registry/lib` 转一层）；`pi-session-registry` 依赖仍保留（writer 扩展入口 `pi-session-registry/extension`）。
- 新增依赖 `pi-presence-contract@^0.1.0`；行为与导出名完全不变（`pi-mailbox/contract` 与 `pi-mailbox/addressing` 仍是纯 Node 面）。

## 0.18.2 — 2026-12-27（冷启动 pending 宽限，避免抢在用户 kickoff 前起 run）

- `index.ts` `session_start`：启动时立刻投递 inbox，但把离线 `pending/<sessionId>/` 的认领/注入延后
  `PI_MAILBOX_STARTUP_PENDING_GRACE_MS`（默认 1000ms，0 = 旧同步行为）。原因：不活跃会话被 hub 用户发言
  唤醒时，session_start 立刻 drain pending 会先起 run，紧随其后的用户 prompt 因 pi streaming 且缺
  `streamingBehavior` 被 409 拒掉（2026-12-27 冷启动竞态）。宽限内若用户先起 run，pending 件按自身
  deliverAs 入队，不抢跑。
- 用例：`test/offline-queue.test.mjs` 新增宽限延后用例（旧同步用例显式置 0），全包 167 通过；README 环境变量表补充。

## 0.18.1 — 2026-12-27（自投闸 + `--queue-if-offline`：不再静默丢件）

- `bin/mailbox-send`：身份选择器只命中「本会话自己」且被防自投跳过时，若同时显式给了
  `--queue-if-offline`（自动化写方，按 `--session-id` 精确寻址），改为落 `pending/<sessionId>/`
  等读侧下一拍认领，而不是 exit 3 直接丢件；没给该选项的人工自投仍按旧口径拒绝（exit 3 + 提示加 `--include-self`）。
- 用例：`test/self-send.test.mjs` 新增该路径断言（5 条用例，全包通过）。

## 0.18.0 — 2026-12-26（`mailbox-send --expires-at <ISO>`）

- `bin/mailbox-send` 新增 `--expires-at <ISO>`：校验为合法 ISO 8601 日期时间（非法值 exit 2 + 明确报错），并透传到底层
  `writeMessage()` 的 `expiresAt` 字段（`contractVersion:2` / `MAILBOX_API_VERSION=2` 不变，字段在 v2 已声明）。
  stdout 回执格式不变；不传该选项时不写 `expiresAt`（保持既有行为）。
- 文档：README/HELP 同步选项说明；新增 `test/expires-at.test.mjs`（合法透传、非法用法错、回执可解析）。

## 0.17.0 — 2026-12-25（`--wake` 直接唤醒：跳过 inbox，复用 peer 唤起底层入口）

- `bin/mailbox-send` 新增 opt-in `--wake`：不写 inbox，直接调与 peer 唤起同一个底层入口
  （`pi-peer-agent --cwd … --source mailbox --kickoff <正文> --json`；主路径 hub 通用 sessions API，旧 hub 才回退 legacy `/v1/handoff`）在目标项目拉起
  平级会话、正文作为首条用户消息；用于「目标会话的 mailbox 无人处理」（离线 / 进程不在 / mailbox 注入关闭）。
  - cwd 取 `-C/--dir` 的 realpath，或身份选择器命中**唯一**在线会话的 cwd；命中 0/多个 ⇒ exit 3 要求显式 `-C`（不猜）。
  - 成功 stdout `woken <sessionId> (kickoff=delivered)`（exit 0）；失败保持 exit 3，stderr 首行 `wake: <reason>`；
    成功/失败都不写 inbox（与 `--spawn-if-missing` 的区别：后者有在线会话仍走 inbox，`--wake` 强制直接唤醒）。
  - 用法门：与 `--spawn-if-missing` / `--all` / `--attach` / `--queue-if-offline` 互斥（exit 2）；`--spawn-goal/--spawn-allow/--spawn-bin`
    同时可用于 `--wake`；`--dry-run` 不调 CLI。
- 文档：README 新增「直接唤醒：`--wake`」；`docs/contract-mailbox.md` 新增 §8.1 与变更记录（协议面不变，contractVersion 仍 2）。
- 用例 156 → 162（新增 `test/wake.test.mjs`：跳过 inbox 正控、身份取 cwd、离线命中 0 拒绝、失败 `wake:`、dry-run、用法门）。

## 0.16.1 — 2026-12-24（presenceDir 单一真源 + 文档清漂移）

- `src/paths.mjs#presenceDir` 改为从 `pi-session-registry/lib` 再导出（唯一实现，默认根同走 `registryRoot()`），不再本地重写；新增单一真源回归用例。
- README 删除已不存在的 `error.log` 路径/轮转描述，跨仓契约条数同步为 C1–C37（C37 条件注册）。

## 0.16.0 — 2026-12-24（收编 presence writer 入口）

- `pi.extensions` 增加第二入口 `./extensions/presence-writer.ts`（薄转出 `pi-session-registry/extension`，实现唯一、不复制代码）；`files` 增 `extensions`。
- 依赖 `pi-session-registry` 抬到 `^0.2.0`（修复 0.x 范围 `^0.1.4` 不覆盖 0.2.0 导致的嵌套旧副本）。
- 用户只需配置 `pi-mailbox`，`pi list` 不再单列内部库 `pi-session-registry`；用例口径不变。
## 0.15.0 — 2026-12-24（删除旧信箱根 env 别名；迁移已完成）

- 删除旧 env 别名 `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX`：`mailboxRoot()` 只认 `PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`，不再转发、不再警告；`src/deprecations.mjs` 与 README/契约文档/用例同步移除两条 env-alias 登记。
- 未设 `PI_MAILBOX_DIR` 的机器不受影响（仍落默认根 `~/.pi/agent/mailbox`）；仅设旧名的部署需改为 `PI_MAILBOX_DIR`。其余 legacy 面（`PI_MAILBOX_INSTANCE_GUARD=0` / `--no-pin` / 旧 `.delivering` 名 / 老导出名）保持原弃用登记。用例 155 未变。

## 0.14.5 — 2026-12-23（文档口径：网关 CLI 名 wechat-gateway-cli）

- 注释/README 同步网关包名 `pi-wechat-gateway` → `wechat-gateway-cli`；行为无变化，用例 155 未变。

## 0.14.4 — 2026-12-21（`/mailbox` 名册口径文案修正）

- `/mailbox` 命令描述、CHANGELOG、registry 行说明改为准确表述：名册只列**pid+cwd 齐且心跳未过期**的会话（缺 `heartbeatAt` 按不过期放行：`listPresence` 对缺心跳条目用 `ts || 0` 短路）；`listPresence` 行为未改。
- 描述/文档修正随 0.14.4 发布；用例 155 未变。

## 0.14.3 — 2026-12-21（`/mailbox` 名册改调 `listPresence`，注明收紧口径）

- `/mailbox` 名册扫描改调 `listPresence(presenceDir())`（复用 `pi-session-registry/lib`）：只列 **pid+cwd 齐且心跳未过期**的会话（缺 `heartbeatAt` 按不过期放行），坏 JSON / 非 json 静默跳过；目录缺失返回空名册（`[]`）而不是抛错。
- 命令描述补明该口径，避免相对旧版内联扫描的静默行为变化：旧实现会把缺字段/心跳过期的条目也列出来。
- 用例 154→155（新增空目录与坏 JSON 容错用例）。

## 0.14.2 — 2026-12-21（R5：拆分 drainInbox 为 claimOne/deliverClaimed/deliverPlan + 复用 ledger）

- `src/delivery/drain.ts#drainInbox` 拆为 `claimOne()`（认领+单件过滤）、`deliverClaimed()`（投递/异步死信/放回）、`deliverPlan()`（按 planDelivery 结果编排），drainInbox 只留卫生+扫描+上下文装配。
- `src/delivery/ledger.ts` 新增 `rememberDelivered()` 统一记账（幂等 id/dedupeKey），drain 复用 load/save/记账；无行为变化；用例 154 未变。

## 0.14.1 — 2026-12-20（P-5：跟随 pi-auto-core 0.4.0；版本漂移修复）

- 声明依赖 `pi-auto-core ^0.4.0`（等待箱 waiting helper：离线排队写/撤、认领/重复丢弃撤销与 GC 清理；P-3 已落代码与用例 148→154，因 core 0.4.0 未发布当时未抬版本）。
- 版本 `0.14.0 → 0.14.1`：patch 抬版以在已发布面携带 `pi-auto-core ^0.4.0` 与 waiting 联动；无其它代码/行为变化；发布由父会话收口（npm 仍 `0.14.0`，待父会话发布）。

## 0.14.0 — 2026-12-20（C2：--queue-if-offline 离线持久投递）

- `mailbox-send --queue-if-offline`（opt-in，只配 `--session-id`）：目标离线时原子写 `<root>/pending/<sessionId>/<id>.json`，stdout 打 `queued id=… session=… file=…` 回执（exit 0）；默认行为不变（仍 exit 3）。
- 读方 `session_start` 与 tick（`drain()` 同入口）把 `pending/<本 sessionId>/` 原子认领到 `inbox/<pid>/` 后投递；按 message `id` + sessionId 去重（已投 id 台账命中扣下不投）；坏件/重放不双投。
- `src/paths.mjs` 新增 `pendingDir()`；`collectPendingGarbage()` 清理 7 天前的 pending 文件/空目录；`docs/contract-mailbox.md` 同步 §2b。
- 用例 145 → 148（离线排队回执/用法门、session_start 认领与去重、GC 7 天）。

## 0.13.2 — 2026-12-19（注入/轮询/静默开关 + sha256 与 presence 读面收敛）

- `index.ts` 新增开关：`PI_MAILBOX_INJECT=off/0/false/no`（`drain()` 短路、不读 inbox/不投递/不写审计、不装轮询定时器）、`PI_MAILBOX_POLL_MS`（默认 4000，0 = 不装 `setInterval`）、`PI_RUNTIME_QUIET=1/on/true/yes`（不装定时器且不自动 drain，显式 `/mailbox` 仍可用）；默认行为不变。
- `src/delivery/plan.ts#sha12` 改调 kit `sha256Hex`；`src/contract.mjs#selfCheckMailbox` 的 presence 枚举报读走 `pi-session-registry/lib` 唯一读面（`presenceDir` + `readPresence`）；无行为变化；用例 145 未变。


## 0.13.1 — 2026-12-19（delivery.ts 拆 plan/drain 子模块）

- `src/delivery.ts`（730 行）拆为 `src/delivery/plan.ts`（纯决策：类型/常量/`planDelivery` 等）+ `src/delivery/drain.ts`（台账/`drainInbox` 等副作用）；`delivery.ts` 保留纯 re-export barrel，公开导出 13 值 + 8 类型不变，行为/文本/状态格式不变。
- 用例 144 → 145（新增 barrel 导出面回归断言）。

## 0.13.0 — 2026-12-19（发布面收口：契约 gate/快照/契约文档外置）

- 破坏性发布面：`bin/contract-check.mjs`、`bin/contract-c29.mjs`、`bin/core-exports.snapshot.txt`、`contract.md` 移出 tarball；契约门迁到仓级 `tests/contracts/`，契约文档迁 `docs/contract-mailbox.md`（仓外引用 `pi-mailbox/contract.md` 会断）。
- README/测试内的路径引用同步；无产品行为变化；用例 144 未变。

## 0.12.8 — 2026-12-19（发布面补 docs）

- `files` 补 `"docs"`（README 引用 `docs/demo.png`，此前 tarball 缺图）；无代码/行为变化；用例 144 未变。

## 0.12.7 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 144 未变。

## 0.12.6 — 2026-12-18（描述/README 刷新）

- 描述刷新（可寻址名册/附件白名单）+ kit pin 0.6.7；用例 144 未变。

## 0.12.5 — 2026-12-18（capability-converge3 收口）

- capability-converge3 lane I + mailbox API 收敛：attachments uploadsDirs 走 kit expandHome("~", env)，expandHomeTilde(p, env?) 透传 env；kit pin 0.6.6；用例 141→144。

## 0.12.4 — 2026-12-18（capability-converge2：去本地副本）

- `src/paths.mjs#mailboxRoot` 改薄包装转出 `pi-session-registry/lib` 的 `registryRoot`（保留旧 env 别名 `warnDeprecated` 副作用）；`expandHomeTilde` 委托 kit。
- `src/log.mjs#rotateLog` / `logLine` 委托 kit `rotateLogUnique` / `appendAuditLine`（保持签名/void/字段序 `ts,pid,...fields`/保留期/失败静默）；`src/contract.mjs#atomicWriteJson` 委托 kit `writeJsonAtomic`（compact + fsyncDir + mode 0600 + 失败抛错/清 tmp 语义保持）。
- `pi-plugin-kit` pin 0.6.1 → 0.6.5；`contract-check` C3 随根 owner 更新（保持强度）；README/contract 口径同步。
- 用例 141（未变）。

## 0.12.3 — 2026-12-18（名册读写收敛到 registry + 注入入口迁移）

- 在线名册（presence）读写收敛到 `pi-session-registry`：本包不再是名册写方（不再写 presence / 心跳 / labels / presence GC），presence 读取与 GC 判据转出 `pi-session-registry/lib`（`presence.mjs` / `contract.writePresenceFile` / `gc.ts` 改薄）；新增依赖 `pi-session-registry` 0.1.0。
- 消息注入改走 `pi-session-inject` 的 `injectUserMessage(pi, buildUserContent(...), { deliverAs })`（thenable 返回值保留）；`src/delivery.ts` 的 `isStaleCtx` 保留旧导出名、委托 `isStaleContextError`；新增依赖 `pi-session-inject` 0.1.0。
- `bin/contract-check.mjs` 与 `contract.md` 同步（C1/C20/C28 等读方/写方判据更新，契约版本不变）；用例 141（未变）。

## 0.12.2 — 2026-12-18

- `bin/contract-check.mjs` C16（pi-auto 会话状态回灌不变量）夹具显式设 `PI_AUTO_IDLE_NUDGE=5m`，配合
  pi-auto 6.0.0「idle 轻推标记过时废弃、默认关闭」：该用例仍覆盖 `armIdle`/`rearmAfterStart` 旧路径；
  判据与其它用例不变（用例 141 未变）。

## 0.12.1 — 2026-12-18

- README 补「排障（失败看哪里）」章节：`<root>/logs/` 各类证据日志（requeued/expired/dropped/delivered/error/teardown/presence）、`.delivering` 认领件与名册可见性、跨仓契约自检、已知限制。无代码/行为变化，用例数未变（141）。

## 0.12.0 — 2026-12-18

- **默认不限制各上限（只留设置变量启用）**：`labels` 条数改由 `PI_MAILBOX_LABELS_MAX` 控制（原固定 4 条）、
  标签文件读取上限改由 `PI_MAILBOX_LABELS_FILE_MAX_BYTES`（原 64KiB）、单附件上限改由 `PI_MAILBOX_MAX_ATTACHMENT_BYTES`
  （原 32MB）、投递台账环形上限改由 `PI_MAILBOX_DELIVERED_LEDGER_MAX`（原 1000）；均设正数才启用，`contract.md`/README 同步
  （`contractVersion` 不变）。
- **投递语义显式二选一（仍走 pi 原版 `pi.sendUserMessage(content, { deliverAs })`）**：`mailbox-send` 新增 `--deliver-as steer|followUp`（以及已有 `--steer` / `--follow-up` 补进 `--help`）：`steer` = 插队发送（忙时下一个窗口就注入，默认），`followUp` = 排队发送（等本轮收尾再注入）；消息字段 `deliverAs` 与读方 `PI_MAILBOX_DELIVER` 回退口径不变（`contractVersion` 不变）。
- `contract-check`：移除 C30/C31（pi-orchestrator 归档已删）、新增 C33（handoff ↔ peer-agent 两份 hub 端点解析实现行为对拍：
  env 优先级/回环归一/token 来源/attach 回退 + brief 常量 40/32768 对齐）；C1/C28 独立读方白名单同步去掉 orchestrator。
  用例 141（未变）。

## 0.11.3 — 2026-12-16

- `contract-check` C30 的 provider 失配夹具显式传 `source:"tool"`（配合 orchestrator 0.2.0 的 source 必填；版本失配判据不变）。

## 0.11.2 — 2026-12-16

**契约机检扩展：C30–C32 与 C1/C28 放宽到全 16 workspace**

- 新增 C30（spawn provider key/版本对拍，version=2 失配可诊断）、C31（orchestrator 配额读数 ↔ peer-agent ledger 同式）、
  C32（发布面运行时代码禁止 `export *` 整片泄漏）；C1 扩 4 份 `mailboxRoot()` 行为对拍，C28 扫描全部 16 个 workspace
  且独立读方逐文件白名单写理由。
- `node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=34 fail=0`。

## 0.11.1 — 2026-12-14

**跟随 `pi-session-spawn` → `pi-peer-agent` 改名（docs/CLI 调用面）**

- `bin/mailbox-send` 的 `--spawn-if-missing` 默认调用的 CLI 名改为 `pi-peer-agent`（旧名已退役并从
  `~/.pi/agent/bin` 摘掉；不跟着改，装已发布 `mailbox-send` 的机器会调到一个不存在的命令）。
- `contract.md` §5/§8 与 README 的同名引用同步（协议、字段、`contractVersion` **不变**，只是消费方名字）。
## 0.11.0 — 2026-12-14

**版本常量统一口径（加法，旧名保留 alias）**

- 新增导出 `MAILBOX_API_VERSION = 2`（`src/contract.mjs`；`index.ts` 与 `src/contract.d.mts` 同步）——
  跨包契约面版本统一为 `<面>_API_VERSION`。旧名 `CONTRACT_VERSION` 保留为同值 alias（兼容窗一个 minor，
  `contract-check.mjs` 的 C2 与既有用例继续用它）。用例兜底两者相等。
- `pi-mailbox/addressing` 出口**保留**：它是读方唯一入口（`contract-check.mjs` C28 的判据文本 + ownership §2），
  不是死出口；已登记进 `docs/ownership.md` 的对外契约段。
- 无行为变化。

## 0.10.5 — 2026-12-14

- `bin/contract-check.mjs` 的 C26 判据换数据源：CI 的 packages 矩阵从 `.github/workflows/ci.yml` 的静态
  `- { pkg: … }` include 行搬到 `scripts/ci-matrix.json`（唯一真源），并新增副判据「ci.yml 里不许再写死
  第二份静态 include」。不变量不变（包名集合 ↔ 根 `workspaces` 双向差集为空），C26 的 id 保留。
- 为什么补发：这段改动 2026-12-13 就进了仓，但 0.10.4 的 tarball 里还是旧实现 ⇒
  `verify.sh --content`（同版本内容 ↔ npm tarball）长期红，1 处差异 = 这个文件。代码无行为变化（门禁脚本）。
## 0.10.4 — 2026-12-13（**开始淘汰 legacy 面**；0.10.3 号被 npm 占用未生效）

**不兼容预告（本轮只警告、不移除；移除目标 1.0.0）**：新增 `src/deprecations.mjs` 作为「清理 legacy」的唯一真源，
每条登记都写成对 npm 用户的告知（`since` / `removeIn` / 替代写法 / **移除后具体会怎样坏**），README 新增
「弃用与不兼容预告」表，`contract.md` 新增 §9 时间表。本版登记的 6 条：

- `env:PI_AUTO_MAILBOX_DIR` / `env:PI_WECHAT_MAILBOX`：信箱根的旧 env 别名，改用 `PI_MAILBOX_DIR`；
- `env:PI_MAILBOX_INSTANCE_GUARD=0`：关掉收件实例校验的 kill switch；
- `cli:--no-pin`：`mailbox-send` 不盖收件实例指纹的逃生口；
- `format:delivering-without-pid`：兼容读旧认领名 `x.json.delivering`；
- `export:pi-mailbox-index-legacy-names`：`index.ts` 对 0.6.x 老导出名的 re-export（JSDoc `@deprecated`）。

运行时：命中旧 env 别名 / `--no-pin` / 旧认领名时**同进程同 id 只向 stderr 警告一次**（不进 agent 上下文：
那是它处理不了的噪声）；`warnDeprecated()` 对未登记的 id 也照出（不静默吞掉没走登记表的 legacy 面）。
判据在 `test/deprecations.test.mjs`：登记行自洽、每条 id 在 README/CHANGELOG 逐字出现、每条 id 的触发点
真的调了 `warnDeprecated()`、运行时一次性语义、旧 env 别名与旧 `.delivering` 名两条线的接线实测。

**同时带上本版早已写好但未发布的内容**（0.10.2 之后积压）：

- 读方面单一入口 `pi-mailbox/addressing`（`src/addressing.mjs` + 手写 `addressing.d.mts`，纯 `.mjs`）：
  `mailboxRoot()` / `presenceDir()` / `inboxRoot()` / `logsDir()` / `readPresence()` / `listPresence()` / `pidAlive()`。
  **读方只记这一个 import**；`pi-mailbox/contract` 仍是写方契约（根解析 + 原子写 + 投递件 + 名册写）。
- `src/presence.mjs` 新增 `listPresence(dir, {staleMs, now})`：「谁在线」的扫描判据（`pid`+`cwd` 齐、心跳未过期、
  坏件/非 json 静默跳过），与 `pi-wechat-gateway/src/presence.ts` 的独立实现同式。
- 契约门加两条：**C27** 名册扫描两份实现行为同式（同一夹具对拍 pid 集合）、**C28** 名册读取入口唯一
  （除契约出口与 wechat 独立实现外，任何文件再自己拼 `presence/<pid>.json` 即红；已用「造一个违规文件」做过阴性控制）。
- wechat 保持独立实现不变（它的硬约束是「不装 pi-mailbox 也能用」），只是注释指明 SSOT 与对拍门。
- 依赖 `pi-plugin-kit` 0.6.1；用例 132 → 138（新增 `deprecations.test.mjs` 6 条）。

## 0.10.2 — 2026-12-12

- 依赖 `pi-plugin-kit` 0.5.0 → 0.6.0；`contract.md` 的路径锚改成 `<root>/…`（§0 定义默认值），
  `bin/contract-check.mjs` 的 C20 改成结构性匹配，README 补 env 表与状态根说明。
- 名册写侧的 `boot` / `bootSession` 判据回到单源：`pi-mailbox/index.ts` 不再手抄四个 env 名，改调
  `pi-plugin-kit.bootMarker(process.env)`。两个可见变化：`PI_AUTO_SESSION_ID` 现在也算自动化托管（此前漏认
  这一个，于是 pi-auto 拉起的会话会被人当普通会话广播打扰）；`PI_BOOT_SESSION_ID` 去空白后为空（`""` / `"  "`）
  当没写（此前写成 `boot:false` + `bootSession:""` / 带空白的 id 这种自相矛盾名册）。用例 119 → 124
  （新增 `test/boot-marker.test.mjs`：4 正 + 1 阴性控制，旧实现跑必红 3 条）。

## 0.10.0 — 2026-12-11

**Breaking（行为变更，必须先读）：信箱可寻址身份（contractVersion 1 → 2）**

- 现场：上一会话跑 `mailbox-send -C <repo> "两条低风险通报"`（`<repo>` = 项目根），同 cwd 名册是
  `{自己, 2.5 分钟前刚起的新会话}`。旧歧义门算「跳过自己之后剩几个」⇒ 剩 1 个 ⇒ 门不触发 ⇒ 通报投给了
  那个无关会话。根因是**把目录当成了人**。
- **`-C` 降级为范围过滤**：歧义门改判**自投过滤之前**的命中数（含自己）—— 同 cwd 可投会话 >1 就 exit 3
  且一条不投，stderr 列候选 `pid / sessionId / labels / startedAt / mode` 与下一步。「剩 1 个」永远不作为
  投递依据；显式 `--all` 才广播（跳过自己的既有行为不变）。**存量 `-C` 调用会开始 exit 3**，改成
  `--to <label>` / `--session-id` / `--pid`，或确认要广播时加 `--all`。
- 新三条身份选择器（互斥；`-C` 可与任一组合成交集）：`--to <label>[,…]`（可重复）、`--to-role <role>`
  （= `--to role:<role>` 的糖）、`--session-id <sid>`。命中 0 或 >1 都 exit 3（拒绝猜测）；两个身份选择器
  同时给 = 用法错（exit 2，不再「窄者胜」）。
- 新可选字段：presence `labels`（≤4 条 `<ns>:<value>`；来源 `PI_MAILBOX_LABELS` 覆盖 `<cwd>/.pi/mailbox-target`；
  非法条目逐条丢弃并记 `logs/error.log`）、`labelSource`、`procStart`（与 `pi-plugin-kit.procStart()` 同口径，
  写时现取，为 L4 的 pid 复用判据预留）；inbox `toPid` / `toSessionId` / `toLabel`（写方默认 `--pin` 盖，
  `--no-pin` 退回旧写方形）。
- 读方语义 10：`wrongRecipientReason()` 在认领之后、过期判断之前按 `toPid` → `toSessionId` → `toLabel`
  校验，不属于本实例的件改名 `.wrong-recipient` + `logs/dropped.log`（`wrong-pid` / `wrong-instance` /
  `not-for-me`）；该后缀进 gc 证据保留期（7 天，期间可人工 `mv` 回去重投）。`self` 每轮现取（不在
  `session_start` 缓存）；`PI_MAILBOX_INSTANCE_GUARD=0` 是运行期 kill switch。缺 `to*` 的老写方 fail-open 照投。
- `contractVersion` 1 → 2：字段是加法，但读方从「只按 pid 分箱」变成「校验收件实例身份」是行为变化，
  按 C2（本文件版本号 == 读方常量）显式升版。旧名册只产生 `contract-selfcheck-note`，不弹窗。
- 用例 88 → 119：`test/addressing-label.test.mjs`（12 条发送侧 + 2 条 labels 写方；含「{自己, 新会话} + `-C` ⇒ exit 3、
  0 个 inbox 文件」的事故复现负控）与 `test/recipient-instance.test.mjs`（11 条读侧；含「显式目标必须收到 +
  `--id` 重投只投一次」与 `/new` 换实例的负控）。

## 0.9.1 — 2026-12-10

**Fixed：`mailbox-send` 不再把消息投给发信方自己（自投闸）**

- 现场：Median 会话（pid 1852688）跑 `mailbox-send --pid 1852688` 给「同仓另一个 Median 会话」发协调消息 ——
  `1852688` 就是它自己（名册里 `<pid>.json` 写的是上层 `pi` 进程，不是 `$$`）。消息绕一圈回到本上下文，
  被当成别人递来的协调，白跑一轮。
- 判据：沿 `/proc/<pid>/stat` 的 ppid 链上溯，第一个 `comm == "pi"` 的祖先即本会话（不猜 cwd/名字 ——
  同目录多会话时猜错就是本上下文被污染）。终端里直接手跑没有 pi 祖先 ⇒ 不存在「自己」，行为不变。
- 行为：`--list` 标 `← 本会话`（`--json` 给派生字段 `self: true`）；`--all`/`-C` 默认跳过自己并在 stderr
  留痕；`--pid <自己>` 直接拒绝（exit 3，一个字都不落盘）；确实要自投加 `--include-self`。
- 用例 `test/self-send.test.mjs`（4 条）：把 bash 软链成 `pi` 造出「我的祖先是 pi」的进程链，覆盖标记、
  拒绝、广播跳过、`--include-self` 放行，以及「`--pid` 别人不许被误伤」的负控。

## 0.9.0 — 2026-12-10

**消息来源标签（notify tag）：`【pi:<source>】` / `【pi:<source>:<kind>】`**

插件注入的消息（唤醒/提醒/投递/交接 kickoff/通道入站）一律以该标签开头，用来**机械区分**
「用户自己敲的话」（无标签）与「哪个插件、因哪件事注入的话」。语法与判据在 `pi-plugin-kit`
（`notifyTag` / `parseNotifyTag` / `tagMessage` / `NOTIFY_TAG_RE`）；`kind:"in"` 是约定：
带标签但内容是人的话（微信等通道转进来的用户输入）。

- 投递时给**没带标签**的件加 `【pi:mailbox】`（发送方自己带了合法标签就原样保留，不套娃）：
  外部脚本/看门狗替人递的话从此和用户输入机械可分。
- 合并抬头的口径跟着 kit 走（`【pi:batch】`），`delivered.log` 的 `sha12` 算的是**真正投出去**的文本。

## 0.8.2 — 2026-12-10

**Fixed：`-C <dir>` 在同 cwd 多会话时不再猜目标**

- 现场：`mailbox-send -C <某个多会话目录> "…"` 把一条本该给 reviewer 会话（pid 693249）的回复投给了同目录的
  另一个会话（pid 1426160）—— 目录是「项目」不是「人」，猜错一次就是别人的上下文被污染。
- 现在 `-C` 命中 >1 个在线会话 ⇒ **拒绝投递**（exit 3，前置不满足），stderr 列出候选
  `pid / 状态 / cwd` 并提示用 `--pid`；确实要广播就显式 `--all`（每个匹配会话各一份）。
- `--pid` 单目标路径不变；`--all` 语义不变。回执本来就有 `→ pid N`，不用另加。
- 新增 `test/send-dir-ambiguity.test.mjs`（拒绝 + 不落盘、`--all` 广播、`--pid` 单目标三种形状）。

## 0.8.1 — 2026-12-09

**Changed（兼容变更，`contractVersion` 仍 1；`writeMessage()` 契约不变）**

- **异步注入 reject 改死信、不放回队列**：`send()` 返回 thenable 且最终 reject 时（宿主可能「已入队后又 reject」，
  如压缩期拒绝提交），旧行为是把件放回原名等下一轮再投 —— 那等于把一段可能已经进上下文的内容再投一遍。
  现在改成**死信**：认领名改名 `<name>.json.rejected` 留证（改不动就删，与 `.dropped` 同取向），
  `logs/error.log` 每件一行 `where: "sendUserMessage-async"` + `file` + `message`（宿主错误文本，**不写正文**），
  并通过新的可选回调 `DrainDeps.onRejected(file, error)` 推到 UI（扩展接成
  `ctx.ui.notify("信箱投递失败，已留证 .rejected：<file>（<error>）", "error")`；合并批被拒时每份文件各一次）。
  **代价（已知并接受）：这条消息不自动重试**，要重发由写方/人重新投一次。`.rejected` 与
  `.bad`/`.expired`/`.dropped`/`.stale` 同保留期（7 天）后由 gc 清掉；同步抛错那条路径不变（仍放回）。
  两条边界（同属这条语义，写清免得读方按错口径实现）：**同批同 `id` 的 hold 副本**跟着第一份的结论走 ——
  第一份被 reject ⇒ 副本也死信（不放回，否则下一轮把同一段正文再发一遍）；**stale-ctx 例外** ——
  reject 文本命中 `isStaleCtx()` 时与同步抛错同口径：件放回原件名留给新会话、不死信、不调 `onRejected`。
- **跨批幂等台账键加正文指纹**：pi-auto 的 `dedupeKey` 台账键从 `pi-auto:<key>` 改成
  `pi-auto:<key>:<sha12(text)>`。旧键只含 key，而写方的 key 是稳定的（`timer:<cwd>`、`night:<cwd>:<date>`），
  同 cwd 的**第二个** timer 唤醒只要落在 10 分钟内就被误扣（正文不同也算）。加指纹后只压**逐字重复**
  （写方重试/双写、同一条消息落在两次 4s 轮询之间 —— 16s 双投那份正文逐字相同，仍被扣）。
  单批内同 key 去重（契约 §2 语义 3）不变；`dropped.log` 的 `duplicate-key` 行仍带 `file` / `dedupeKey`（台账键）/ `sha12`。
  契约 §2 语义 9 与 §6（`error.log` 字段、新增「`.rejected` —— 异步投递失败的死信」节）已同步改写。
- **附件白名单「双根」改口径为永久形态**（文档与注释，行为不变）：hub 侧已于 2026-12-09 显式 export
  `PI_HUB_UPLOAD_DIR`（`pi-hub install` 写入 `hub.env` + unit），但它只让 **hub 拉起的子进程**走单根；
  桌面自开的会话继承不到该 env，而 hub 的 attached 模式正是往那些会话投附件路径 ⇒ `<home>/.cache/pi-hub/uploads`
  兼容根不能收敛。`contract.md` §2.8 与 `src/attachments.ts` 的注释已改写，不再写「待 hub export 后收敛」。

## 0.8.0 — 2026-12-09

**Added（兼容变更，`contractVersion` 不变；「同一段内容投两遍」调查报告的建议 1–3）**

- **观测补齐（先做的那条）**：`logs/delivered.log` 每行加 `file`（本条消费的 inbox 文件名；合并批是数组）、
  `claimedPid`（`.delivering` 文件名里的认领 pid）、`sha12`（`sha256(text)` 前 12 位 —— `text` 只存 200 字符，
  同文本判等只能靠指纹）。`teardown.log` 的 `reason` 改为透传宿主 `event.reason`（原来恒写 `"shutdown"`，
  近 7 天 4490 行分不出 reload/quit/new/fork）。字段表与 `dropped.log` 的 reason 取值写进 `contract.md` §6。
- **契约加可选 `id` + 读方投递台账**：`writeMessage()` 接可选 `id`（≤128，**缺省不生成** —— 写方不升级也能用），
  读方把已投的 `id` 记进 `<root>/state/delivered-ids.json`（原子写，24h / 环形 1000 条），再见同 id 的件直接
  扣下并记 `logs/dropped.log`（`reason: "duplicate-id"`，带 `file`/`id`/`sha12`）；台账写不进去只记
  `error.log`（`where: "delivered-ledger"`），不阻断投递。
- **pi-auto `dedupeKey` 跨批去重**：同一份台账里另记 `pi-auto:<dedupeKey>` + 时间戳，窗口 **10 分钟**
  （与「认领超时放回」同量级），命中记 `dropped.log` 的 `reason: "duplicate-key"`。此前去重只在单次
  `drainInbox()` 的一批里（两次 4s 轮询之间落地就失效，实测有 16s 双投）。
- **gc 不再误杀慢投递**：`.delivering` 文件名带认领 pid（`x.json.<pid>.delivering`，**兼容读旧格式**
  `x.json.delivering`）；`collectInboxGarbage()` 只在「认领 pid 已死」或「年龄 > 3× `DELIVERING_STALE_MS`」时
  放回，活着的慢投递不再被判 10 分钟超时（那是「同一文件投两次」的成因之一）；`requeued.log` 加 `dead` 字段。
- **`bin/mailbox-send`**：加 `--id`（透传幂等键，>128 或空 ⇒ 用法错退出 2）；`--all` 按 **pid** 去重
  （两份名册文件解析出同一个 pid 时只写一份，此前会写两份）；成功回执在 stdout 带 `file=<落盘路径>` 与 `id=`。

**Changed（兼容读）**

- **附件白名单改双根（`src/attachments.ts`）**：`PI_HUB_UPLOAD_DIR` 设了仍**只有它一个根**；未设时白名单变成
  `[<agentDir>/uploads, <home>/.cache/pi-hub/uploads]` —— 前者是本包自己的新默认，后者是旧默认，**只作兼容读**
  （老部署零回归）。待外部 hub 项目显式 export `PI_HUB_UPLOAD_DIR` 后，旧根从白名单里收敛掉（只改一处）。
  口径同步写进 `contract.md` §2；补 2 条用例（未设 env ⇒ 两个根内的文件都合法、根外仍拒绝；设了 env ⇒ 单根）。
- **`boot` / `bootSession` 认 `PI_HUB_BOOT=1`（`index.ts`）**：`PI_HUB_BOOT=1` 是外部 hub 项目开机拉起子进程的
  唯一标记（其余三个 env 是历史读侧兼容名，无生产者）。`bootSession` 取值顺序：`PI_BOOT_SESSION_ID` 优先，
  否则 `PI_HUB_BOOT === "1"` 时固定为 `"hub-boot"`，都没有则 `null`。`contract.md` 新增「boot 标记表」。

**文档（行为不变）**

- `contract.md` / `README.md` / `index.ts` / `bin/mailbox-send` 里的写方示例与 stderr 中性化：
  `boot-agents` → 「托管会话的启动器」，`nudge.sh` → 「启动器自己的通道」（上一轮只删了路径，名字还在）。
- 契约里对另一个项目的称呼改成「外部 hub 项目 / 外部消费方」；环境变量名 `PI_HUB_UPLOAD_DIR` / `PI_HUB_BOOT`
  一律保留（它们是契约，不是叙述）。
- `src/gc.ts` 注释里的本机实测计数只留结论（计数属 CHANGELOG 面，历史条目保留）。

## 0.7.4 — 2026-12-09

- **`@earendil-works/pi-coding-agent` 的 peer 标 optional**：加 `peerDependenciesMeta."@earendil-works/pi-coding-agent".optional = true`。
  理由：pi 宿主自带该包；只有要跑扩展入口（`pi.extensions` 里的 `./index.ts`）时才需要它，而外部消费方
  只 import `./contract`，运行期不需要它。改前 npm 7+ 会把整棵 `pi-coding-agent`（125 包 / 171 MB）自动装进消费者；
  改后同一消费者只装 4 个包（含根；实测 `npm ls --all --parseable | wc -l` 125 → 4）。无代码变化。

## 0.7.3 — 2026-12-09

- 文档与注释去本机痕迹（行为不变）：README 的合并理由不再点名本机项目；`index.ts` / `bin/mailbox-send` 不再写本机 `~/.pi/boot-agents/*.sh` 路径；契约门夹具注释去掉本机项目名。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（此前指向私有开发仓，npm 页面上的链接对读者是 404）。
- 依赖 pin：`pi-plugin-kit` 0.2.1。

## 0.7.2 — 2026-12-09

**第 7 轮审计整改（投递语义 × 收件箱卫生 × 契约门；无 version bump）**

- **落选件的附件不再丢（A1-F9）**：`planDelivery()` 里被 `dedupeKey` 扣下的旧件若带 `attachments`，按 `path`
  去重后并进 `merged.attachments`（逐条仍走 `attachments.ts` 的白名单校验）；没有合并条时附件无处投递，但
  `dropped[].attachments` 记下条数，`drainInbox()` 的 `logs/dropped.log` 带上它 —— 扣的是重复文字，不是附件。
- **`orderOf` 改数值序（A1-F10）**：`planDelivery()` 调 `kit.mergeBatch` 时显式传 `orderOf = parseInt(文件名)`。
  此前传文件名字符串，`kit` 用 `>` 比 ⇒ 退化成字典序（`"10-…" < "2-…"`），`ts` 相同时反而留成旧件。
- **空死目录早删（A3-P3-1）**：新增 `EMPTY_INBOX_DIR_AGE_MS`（默认 5 分钟，env `PI_MAILBOX_EMPTY_DIR_TTL_MS`）。
  `inbox/<pid>/` 一个文件都没有 + pid 已死 + 超过该阈值 ⇒ 直接删；**有件**的死 pid 目录仍按
  `DEAD_INBOX_AGE_MS`（1 天）留够看现场的时间。fanout 会话留下的空壳不再按天攒到 ~300 个。
- **契约门 C25/C26**：`bin/contract-check.mjs` 新增 C25（registry.tsv 第 6 列 `npm:<pkg>@<ver>` 段 ↔ 包
  `package.json` 的 name/version，支持“`npm:pkg@ver（本地 X 未发布）`”形态；无 npm 段的行跳过；**不联网**）
  与 C26（`.github/workflows/ci.yml` packages matrix 的 `pkg:` 集合 ↔ 根 `workspaces`，双向差集为空）。
  契约门 25 → 27 条 PASS。
- **永久 SKIP 消灭（A4-F9）**：`test/contract.test.mjs` 的「真对拍」不再动态 import 已删/已退役的兄弟仓写方。
  三条写方 payload 冻结在 `test/fixtures/writer-payloads.json`；现役写方 `bin/mailbox-send` 仍真跑一次 CLI，
  把它落盘的字段集与 fixture 对拍。用例 63 → 66（63 pass + 1 skip → 66 pass）。


## 0.7.1 — 2026-12-09

**S1 批合并单点化 + 观测/口径收口（2026-12-09 P2 批）**

- **`planDelivery()` 改调 `pi-plugin-kit` 的 `mergeBatch()`（S1 单点化）**：同批合并 / `dedupeKey` 只留最新 /
  「任一条 `followUp` ⇒ 整批 `followUp`」三条规则不再写在 `src/delivery.ts`，与 pi-auto 的 `mergeWakes()`
  同调一个纯函数（此前两份实现已漂移：信箱按文件名做同刻序，wake 按入队序）。`planDelivery()` 仍负责
  信箱字段口径（`isSource`/`keyOf`/`tsOf`/`orderOf=文件名`/`deliverAsOf=resolveDeliverAs` 含 env 回退）与把
  结果翻译成投递计划（`files`/`attachments`/`dropped[].file`）；**行为零变化**，既有 8 条合并/去重用例全绿。
- **`.delivering` 放回可观测**：收件箱卫生把超期认领（`DELIVERING_STALE_MS` 10 分钟）放回时记一行
  `logs/requeued.log`（`file` = 原文件名含 `.delivering`、`claimedPid` = inbox 目录名即原认领进程、
  `ageMs`、`staleMs`）。此前「放回」没有任何观测通道，消息默默晚投十分钟也查不出来。阈值与放回语义不变。
- **presence 必填口径写实（P2-1）**：`contract.md` 的 presence 表把 `busy` / `boot` 从 ✅ 改成
  「可选（写方总是写）」，并点明代码判据是 `PRESENCE_REQUIRED = pid/cwd/heartbeatAt`
  （`src/presence.mjs`）；实现未变（判据一直是这三个），改的是「按表实现就会误杀旧名册」的文档漂移。
- **pi-auto 兼容读侧标 legacy-only**：README 把「同批合并」与「换会话扣旧交接件」两节标成 legacy-only
  （pi-auto 2.0 已不写信箱，现役写方一条都不命中这两条分支），并明确这两处是 `delivery` 的
  `from === "pi-auto"` 合并语义与 `gc` 的 pi-auto 分支 —— 读侧代码保留（1.x 会话仍可能共存），语义不再演进。
- 用例 61 → 62（`test/presence.test.mjs` 加一条 `logs/requeued.log` 的读数断言）。阴性控制：把
  `planDelivery()` 还原成旧实现 ⇒ gate `A:w2 mailbox 与 auto 都调 kit` 红（行为用例仍绿 ⇒ 说明等价）；
  删掉放回处的 `logLine` ⇒ 新用例红。
**异步投递失败不再静默丢件（2026-12-09 审计 P1-6）**

- 宿主 `pi.sendUserMessage()` 返回 `void`，内部把 reject 吞成 `emitError`（`agent-session.js:2909-2917`）⇒
  `drainInbox()` 原来的 `try/catch` 只接得住**同步**抛，异步失败（如压缩期拒绝提交）照样删件 + `delivered++`，
  消息静默丢失且盘上无件可重试。
- `DrainDeps.send` 的返回类型改成 `void | Promise<void>`（`index.ts` 的 `send:` 也把返回值交出去）；
  `drainInbox()` 用 `isThenable()` 判返回：同步/`undefined` 一律现行行为不变；thenable 则**先不删件**，
  resolve 后才删件 + `delivered++` + `onDelivered()` + `delivered.log`，reject 则 `requeueClaimed()` 放回原名 +
  `error.log`（`where: "sendUserMessage-async"`）。`.delivering` 认领保证不会重复投递；`drainInbox()` 的返回仍是
  **同步**语义（thenable 那一批不计入本轮返回值）。
- 本轮放回逻辑跳过「已发出、结果未定」的件（`pendingAsync`），否则会边等 promise 边放回 ⇒ 重复投递。
- `test/async-delivery.test.mjs` 4 条：reject ⇒ 件仍在 `inbox/` 原名 + error 日志 + delivered 不增；resolve ⇒
  删件且 delivered+1；同步 `undefined` 与同步抛两条零回归。阴性控制：摘掉 rejection 处理器 ⇒ reject 用例红。

## 0.7.0 — 2026-12-08

**消息带附件路径引用，投递复用 pi 原生 content 数组**

- `inbox/<pid>/*.json` 新增可选字段 `attachments: [{path, mimeType?, name?}]`：只存绝对路径地址、不复制字节；缺字段 = 老行为，`contractVersion` 仍为 1。
- 投递层（`src/attachments.ts`）把图片读成 pi 原生 `ImageContent`（`[{type:"text",text},{type:"image",data,mimeType}]`）；非图片保持 `[附件] <path>` 正文引用（pi 没有通用文件附件输入）。
- 安全边界：路径必须 `realpath` 后落在 `mailboxRoot()` 或上传目录 `UPLOAD_DIR` 子树内（比前缀，挡 `../` 穿越与符号链接）；单附件 ≤32MB；不合格条目只降级为正文引用，不让整条消息失败。
- `bin/mailbox-send` 增 `--attach`（可重复）与 `--attach-mime`（作用于最后一个 `--attach`）。
- `test/attachments.test.mjs` 7 条用例：图片转 `ImageContent`、非图片文本引用、白名单外/`../` 穿越不读文件、超 32MB 降级、无 `attachments` 字段零回归。

## 0.6.2 — 2026-12-08

**内部整理与发布面收口（本次补记；0.6.2 已于 2026-12-08 07:55 发布到 npm，代码即本段各条）**

- **发布面（2026-12-08 发布前收口，不 bump 版本）**：`repository`/`bugs`/`homepage` 指向 monorepo `xiaquwan1001/pi-plugins`（`directory` = 本目录）；`files` 白名单复核——`test/`、`.pi/` 内部计划、本机绝对路径、截图外泄项都不在 tarball 内；仓库根新增 `scripts/prepublish-scan.mjs`，按真实 `npm pack --dry-run --json` 清单扫隐私模式（本包 0 违规）。
- **新增机检 C19：systemd 单元模板渲染（2026-12-08 审计 §4）**：`bin/contract-check.mjs` 用假 node
  （`/nonexistent-node/bin/node`）与假包根直接调 `renderUnit()`（不 spawn systemd），断言渲染后无 `@…@`
  残留、`ExecStart` 指向 `bin/*.mjs`、`RestartPreventExitStatus` 同时含 3 与 78、仓内模板本身只含
  `@NODE@`/`@PKG_ROOT@`/`@BIN@`；`SUMMARY` 编号 C1–C19 连续。理由：模板与已装单元已悄悄漂移过一次
  （注释段与 `PI_WECHAT_DELIVER`）。只加判据，本包行为未变。
- **名册卫生：死 pid 的 presence 文件会被清掉（2026-12-07 审计）**：实测 `~/.pi/agent/mailbox/presence`
  有 138 份文件、只有 8 个 pid 活着（含 0 字节半截文件）—— 读方按 `readdirSync` 遍历名册，
  幽灵会话会让 `mailbox-send --list` / `status.online` 说谎。新增 `collectPresenceGarbage()`：
  只删 **pid 已不在 且 文件 mtime 超过 5 分钟宽限期** 的 `<pid>.json`（活 pid 哪怕心跳很旧一律不动，
  避免 pid 复用误删活会话名册；自己的 pid 永不删），由 `drainInbox()` 每轮调用、内部 60s 节流。
  本机实跑一次：138 → 8（删 130 份死 pid 文件）。

- **拆文件（审计 §2.4）**：780 行的 `index.ts` 拆成 `src/paths.ts`（根与子目录）/ `src/presence.ts`（名册只读面）/
  `src/delivery.ts`（`planDelivery()` + `drainInbox()`）/ `src/gc.ts`（收件箱卫生 + 换会话扣件）/
  `src/log.ts`（`logLine()` + 原子轮转）/ `src/contract.ts`（对外纯 Node 面）。`index.ts` 只留扩展装配与事件，
  老名（`CONTRACT_VERSION` / `planDelivery` / `collectInboxGarbage` / `selfCheckMailbox`…）继续 re-export，import 不用改。
- **目录常量改函数（审计 §2.4）**：删掉模块级 `const MAILBOX/PRESENCE_DIR/INBOX_DIR/LOG_DIR`（import 时固化 env），
  改成 `mailboxRoot()/presenceDir()/inboxRoot()/logsDir()` 调用点现取；补一条用例「import 之后再设
  `PI_MAILBOX_DIR` 仍生效」。
- **新增纯 Node 出口 `pi-mailbox/contract`（审计 §2.2）**：`mailboxRoot` / `expandHomeTilde` / `writePresenceFile` /
  `readPresence` / `writeMessage` / `atomicWriteJson` / `rotateLog`（+ `selfCheckMailbox`、`CONTRACT_VERSION`）。
  `pi-session-follow` 与 `pi-session-lock` 改为依赖并 import 它（不再各抄一份信箱根/原子写）；
  `pi-wechat-gateway` 保持独立实现，两份行为由 `bin/contract-check.mjs` 的 C1 对拍。包加 `exports`
  （`"."` → `index.ts`，`"./contract"` → `src/contract.ts`），`files` 加 `src`。
- **`bin/mailbox-send` 改 Node（审计 §2.9）**：参数/输出/`--list`/`--pid`/`--follow-up`/`-n` 全保留，写盘走
  `contract.writeMessage()`（原子写）；退出码统一 0 成功 / 2 用法 / 3 前置不满足（无匹配会话）/
  4 环境不可用（一条都没写进去）。删 `bin/__pycache__` 与 `files` 里的 `!bin/__pycache__`。
- **日志轮转原子（审计 §3.2）**：不再 `stat → rename(file, file+".1")` 覆盖，改成 `rename` 到带 pid 的唯一名字
  （谁都不覆盖谁），顺手清旧 `.1` 残留、按保留期清历史 `<log>.<pid>`。
- **包元数据（审计 §2.8）**：`repository` 改 `https://github.com/xiaquwan1001/pi-plugins` + `directory: "pi-mailbox"`，
  `homepage`/`bugs` 同步到 monorepo。
- **用例：requeue 路径不再多躺一轮**（无行为改动）：`src/delivery.ts` 的 `isHandoffFromBeforeReplacement()` 在
  **认领阶段**就已经命中，所以 `requeueClaimed()` 不可能把上一会话的交接件放回 `*.json` —— 补一条不变量用例
  锁住它（认领后 `send` 抛错 ⇒ 命中件直接 `.stale` + `logs/dropped.log`，inbox 里没有放回的 `.json`，同批
  `timer` 照常放回）。原 P2-3 工单要求在 `requeueClaimed()` 里再加一次同一守卫，那是不可区分的死代码，未做。
- **发布面改纯 JS（审计 L0 追加待办）**：`src/paths|presence|log|contract` 从 `.ts` 改成同名 `.mjs`（行为/导出/
  `0o600` 原子写/fsync 目录/轮转/env 优先级/`~` 展开逐字不变），各配一份手写同名 `.d.mts` 兜住 TS 消费面；
  `exports["./contract"]` → `./src/contract.mjs`，`bin/mailbox-send` 改 import `../src/contract.mjs`。
  原因：装进 `node_modules` 后 Node 拒绝剥离那儿的 `.ts`（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），
  安装态的 `mailbox-send` 与 follow/lock 的库面会直接崩。新增 `test/npm-install.test.mjs` 把安装态钉住。

## 0.6.1 — 2026-12-07

- **合并批的 `deliverAs` 改成保守口径（2026-12-07）**：同批合并的 pi-auto 消息不再取「最新一条」的时机，
  而是**批里只要有一条解析为 `followUp`，整批 `followUp`；全是 `steer` 才 `steer`**（单条消息不变）。
  为什么：pi-auto 里写 `followUp` 的只有 `handoff`（`src/session/handoff.ts:128`，等这一轮干完再交接），
  同批晚到的 `timer` / `bg` / `idle` 是 `steer`；按「最后一条」定时机，一条晚到的 timer 就会把
  「等本轮收尾」抬成「插进当前轮」，让 agent 半途扔下手上的活去写 brief。
  `planDelivery()` 的 `merged` 现在带出整批 `deliverAs`（纯函数可断言），`drainInbox()` 直接用它，
  删掉了 `[...plan.merged.files].reverse()` 取最新那条的实现。契约兼容变更，`contractVersion` 不变（`contract.md` §2.6 + §7）。

## 0.6.0 — 2026-12-06

- **读方语义 7（换会话扣旧 handoff 件）**：`session_start` 且 `reason ∈ {"new","fork"}` 时，把本收件箱里
  `from==="pi-auto" && kind==="handoff"` 的件改名 `.stale` 并记 `logs/dropped.log`
  （`reason:"stale-after-session-replacement"`）；其余 kind（`timer`/`bg`/`idle`/`nudge`）不动。
  同时扫 `*.json.delivering`（上一个进程认领到一半、十分钟后会被放回）——只扫 `*.json` 会漏扣，
  旧 handoff 仍会投给新会话；扣下时统一改成 `.stale`（`x.json.delivering` → `x.json.stale`）。
- **内容级守卫（补 P2-4 的 requeue 窗口）**：扣件原来只按文件名（`*.json` / `*.json.delivering`）判，
  被认领的件十分钟后被 `requeueClaimed()` 放回 `*.json` 时，文件名/认领状态都恢复成「没投过」，新会话仍会
  被投一次。现在 `drainInbox()` 也按内容判：换过会话（`session_start` 且 `reason ∈ {new,fork}`，记下
  `replacedAt`）时，`from==="pi-auto" && kind==="handoff"` 且 `ts < replacedAt` 的一并扣下（改名 `.stale` +
  `logs/dropped.log`，`reason:"stale-after-session-replacement"`），并在同一次 drain 里跳过。
  判据与文件名、认领状态无关；`timer`/`bg`/`idle`/`nudge` 与非 pi-auto 来源一律不动。
- **C14–C17 机检化**：`bin/contract-check.mjs` 新增命令名同源、brief 上限同源、pi-auto 会话状态回灌不变量、
  交棒停滞支可触发 + sync 调用点，跨仓契约从 13 条 → 17 条（`SUMMARY pass=17 fail=0`）。

## 0.5.0 — 2026-12-06

- 新增 `bin/contract-check.mjs`：**跨仓契约 gate**（13 条，源自 2026-12-05 的 C1–C13，删掉退役插件
  pi-sub-view / pi-sessions-index / pi-undo / pi-review-chain 的 7 条）。检查 5 份 `mailboxRoot()` 行为同式、
  `contract.md` 与读方 `CONTRACT_VERSION` 一致、`core.mjs` 的 `CORE_API_VERSION`、`pi-auto` 的 `autoRoot()`
  与 bash↔TS 三路径逐字一致、`plan.json` v>2 拒写与未知顶层键保留、wechat vendor 精确版本+探针、
  handoff auto 前置判据、write-guard 缺 `truncation` 按截断。从脚本自身位置向上找 `pi-plugins` 根，
  找不到（单仓 clone / CI）打印 `SKIP` 并 `exit 77`，不假 PASS；阴性对照：改坏一份 `mailboxRoot()` 优先级即 `FAIL`。
- 5 个写方仓（本仓 / pi-auto / pi-session-lock / pi-session-follow / pi-wechat-gateway）CI 各加一步
  `node … || [ $? -eq 77 ]`：CI 单仓 checkout 恒为 77 SKIP，本机 monorepo 检出下才是真检查。
- README 新增「跨仓契约怎么跑」一节。

## 0.4.1 — 2026-12-06

- 新增 `.github/workflows/ci.yml`（单独 clone 时跨包契约用例诚实 SKIP，其余照跑）。
- **跨包契约测试修复**：写方 #4 在 2026-12-06 从 `pi-session-lock/follow.mjs` 拆到 `pi-session-follow/lib/mailbox.js`，`test/contract.test.mjs` 仍 import 旧路径 ⇒ `npm test` 直接 `ERR_MODULE_NOT_FOUND`、整份「4 写方 → 读方」对拍不再运行。现改为「先按包名 `pi-session-follow/mailbox` 解析、退回同 checkout 兄弟目录」；写方模块缺失时该条用例**诚实 SKIP**（不假红、不拿桩数据假绿）。`contract.md` 的写方表同步改到新位置。测试 17 → 26 条全绿。
- 仓库卫生：`bin/__pycache__/*.pyc` 已从版本库移除，`.gitignore` 补 `__pycache__/`、`*.pyc`（此前每跑一次 Python 就产生二进制 diff）。

## 0.4.0 — 2026-12-05

- **投递时机修正：`followUp` → 默认 `steer`**（用户反馈）。`followUp` 要等 agent「本轮所有工具调用
  跑完、正式收尾」才注入，于是「后台命令结束」这类通知会排在一整轮长活后面 —— 信箱里越堆越多，
  时效性全丢（实测一条 bg-done 通知等了一整轮）。现在忙时在**下一个窗口**（当前 assistant turn 的
  工具调用跑完、下一次 LLM 调用之前）就进上下文；会话空闲时两种模式都是立即起一轮，没区别。
- 新增可选字段 `deliverAs`（`"steer"` / `"followUp"`）+ 环境变量 `PI_MAILBOX_DELIVER`：
  优先级「消息 > env > steer」，写错的值当没写（不丢消息）。同批合并的 pi-auto 消息取最新一条的时机。
  `contract.md` §2 新增字段与读方语义 6，`contractVersion` 不变（加字段 = 兼容变更）。
- `bin/mailbox-send`：新增 `--follow-up` / `--steer`（不写则不落字段，跟读方默认）。
- 新增导出 `resolveDeliverAs(message, env)`（纯函数），`test/presence.test.mjs` 断言三种优先级 +
  `delivered.log` 里记上了 `deliverAs`。

## 0.3.0 — 2026-12-05

- **信箱根单一真源**（审计 §1.1）：新增导出 `mailboxRoot(env)` —— `PI_MAILBOX_DIR` > 旧名
  `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`；默认仍不跟
  `PI_CODING_AGENT_DIR`，不迁移任何已有数据。`index.ts` 的四个路径常量与 `bin/mailbox-send`
  都改走它（此前读方硬编码 home，任一方设了覆盖名就「发了没反应」）。
- 新增 `contract.md`（`contractVersion: 1`）：presence / inbox 字段表（必填、可选、未知字段策略）、
  写方清单、时间戳口径。
- 读方在 `session_start` 做一次契约自检（`selfCheckMailbox()`）：目录可创建 + presence 可解析 +
  `contractVersion` 一致。**版本漂移与缺字段只算提示**（`SelfCheckResult.notes` → `logs/contract-selfcheck-note.log`，
  不弹窗、不计入 `ok=false`）：滚动升级期活着的旧进程会一直写旧名册，按失败处理就是每次 `reload` 弹一次且永不消失。
  `problems`（目录不可创建 / presence 不可解析 / 缺必填字段 / 版本字段非整数）才 `ui.notify` 一次 +
  写 `logs/error.log`（`where:"contract-selfcheck"`），绝不抛。presence 新增 `contractVersion` 字段。
- 新增导出 `isExpired(message, now)`：把 `drainInbox` 里原来内联的过期判据抽成纯函数，
  跟 `planDelivery` 一样可被跨包用例直接断言（语义不变）。
- `mailboxRoot()` 现在展开取值里的 `~` / `~/…` 前缀（与 `bin/mailbox-send` 的 `os.path.expanduser` 同式；
  `~user` 不支持）：此前 `PI_MAILBOX_DIR=~/mbox` 在 TS 侧是字面量 `<cwd>/~/mbox`，与 Python 写方不是同一个目录。
- `bin/mailbox-send` 的 `ts` 改写成与 TS 侧完全同口径的 ISO-8601 UTC（毫秒 + `Z`，
  `datetime.now(timezone.utc).isoformat(timespec="milliseconds")`），`contract.md` §3 只留这一种表述。
- `test/contract.test.mjs`：4 个写方**真实落盘**的 payload（mailbox-send 真跑 Python，其余直接 import 写方函数）
  → `planDelivery()`，断言全额投递 / 去重 / 过期三条语义；写方一改字段名这条就红。
  另加自检的版本漂移用例（缺字段/旧版本/新版本 ⇒ 仅 notes；不可解析/非整数 ⇒ problems）。

## 0.2.0 — 2026-12-05

- 同批到达的 pi-auto 消息**合成一条**只起一轮（`planDelivery`）；`dedupeKey` 相同的只留最新
  （2026-12-05 事故：6 条计时器消息让同一件事被叫了 4 次）。
- `bin/mailbox-send` 收进本仓（`package.json` 的 `bin`），此前它只存在于 `~/.pi/agent/bin/`，
  npm 装下来的包没有任何可用入口。
- 修**投递失败丢消息**：整批先改名 `.delivering` 认领，`singles` 循环第一次失败就 `break`，
  剩余已认领文件既不发也不放回，而扫描只认 `*.json` ⇒ 永久滞留。现在这一轮没投出去的
  一律放回收件箱，下一轮重试。
- 新增收件箱卫生 `collectInboxGarbage()`（每次 drain 顺手跑一次）：
  认领超过 10 分钟的 `.json.delivering` 放回重投；`.bad/.expired/.dropped` 证据文件留 7 天；
  死 pid 的 `inbox/<pid>/` 目录留 1 天（审计实测 576 个死目录、5.4 MB，此前零清理）。

## 0.1.0

- 首个版本：presence 名册（每 15s 心跳）+ `inbox/<pid>/*.json` 文件信箱，
  插件每 4s 扫描并用 `sendUserMessage(deliverAs="followUp")` 注入；`expiresAt` 拦住过期指令；
  `tui` 与 `rpc` 都进名册（pi-web 走 rpc）。
