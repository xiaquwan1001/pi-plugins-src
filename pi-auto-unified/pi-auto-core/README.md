# pi-auto-core

**Auto 共享运行时（L1 库，不是 Pi 扩展）**：提供状态、唤醒合并、定时句柄、等待箱、只读判活契约和进程内控制接口。

本包只有库面：无 `extensions/`、无 `pi.extensions`、不注册 tool / command / 事件、不进 `settings.packages`。
仅依赖零 runtime 依赖的 `pi-plugin-kit`、无 `@earendil-works/*` 导入，纯 `.mjs` + 手写 `.d.mts`。

## 安装

随 `pi-auto-unattended`、`pi-taskboard`、`pi-mailbox` 或 `pi-agent-handoff` 安装，不作为插件单独加载。

## 用法

```js
import {
  AUTO_API_VERSION,
  autoRoot,
  createWaker,
  describeSession,
  readState,
  writeState,
} from "pi-auto-core";

const root = autoRoot();            // PI_AUTO_AGENT_STATE || <agentDir>/state/auto
const liveness = describeSession({ pid: process.pid });
const waker = createWaker((text, { deliverAs }) => {/* 注入本会话 */});
```

判活查询使用 `pi-auto-core/contract`（纯 Node，只读，支持 CJS `require()`）：

```js
import { describeSession, sessionParked } from "pi-auto-core/contract";
const parked = sessionParked({ pid, sessionId, cwd });
```

## 完成回调准入

[状态接口](src/wake-admission.d.mts) 由 `pi-auto-core/state` 导出。`inspectAutoWakeAdmission({ sessionId })` 只读；无标记时为 `allowed`，身份缺失、损坏或未知格式为 `unknown`。仅 Auto 会话所有者用 `recordAutoWakeAdmission` 写入暂停或停用事实。按完整会话 ID 隔离，独立于 PID、心跳和等待箱；负面状态原子保存到 `<autoRoot>/wake-admission/<会话 ID 摘要>.json`，不存模型错误正文。显式成功只清除普通暂停，不撤销上游明确停用。不是访问控制或自动重试许可。

## 等待箱写入口

从 1.0 起，等待箱写操作只能从 `pi-auto-core/waiting` 导入。按会话写入或撤销会维护离线记录和在线投影；按 pid 操作只处理在线投影。读取条目、清理过期记录也可从同一入口导入。

```js
import { writeWaitingForSession, removeWaitingForSession } from "pi-auto-core/waiting";
const entry = { source: "taskboard", ref: taskId };
writeWaitingForSession(sessionId, entry);
// 任务结束后只撤销自己的条目。
removeWaitingForSession(sessionId, entry);
```

- [Mailbox](../../pi-mailbox/src/delivery/pending.ts) 和 [Taskboard](../../pi-taskboard/src/core/tx.mjs) 已改用 `/waiting`。等待箱磁盘格式仍为 v3，判活 API 为 v5。
- **升级前检查旧消费者**：旧版插件使用宽松的 `>=` 依赖，可能解析到 1.x 却仍从根或 `/contract` 导入写操作。不能只升级 Core；旧环境应锁住兼容的 0.x 版本或一并迁移消费者。

## 下一批 marker（独立子路径）

`pi-auto-core/next-marker` 只定义数据，不读写文件或注册事件。`NextMarker` 的磁盘格式仍为 `version: 1`，基础键为 `version/at/pid/procStart/sessionId/cwd/next/todo/human`；`NextMarkerExtras` 的 `taskId/attempt/stage/checkpoints` 仅在有效时添加。`attempt` 接受有限数；缺失数组不补值，显式 `[]` 保留。

- `CHECKPOINT_STATUSES` 和 `CHECKPOINT_OPTIONAL_FIELDS` 供工具 schema 与解析共用。`parseCheckpoint` 返回 `{ checkpoint }` 或 `{ invalid }`，不抛业务错误。Taskboard progress 根据首个无效字段和下标报错，合法可选字符串保留原值。
- `parseMarkerExtras` 跳过无效检查点。Auto 写入时传 `{ optionalStrings: "trim" }`，仅丢弃不合法或空白的可选属性，其他字符串去首尾空白。写入权限、清除与触发仍归 Auto。
- Taskboard 匹配 cwd 后调用 `projectNextMarker`：`NextMarkerBrief` 只含 `next/todo/human/at/sessionId` 和合法增量，含非字符串证据的项整体跳过。Handoff 只引用类型，旧输入仍由展示层容错。

## 模型策略（独立子路径）

`pi-auto-core/model-policy` 的 `parseModelPolicy` 校验完整 v1 对象，`matchesModel` 匹配基础名单或精确的 `provider/id` 档案，`modelProfile` 查档案，`resolveModelPolicy` 返回当前目标的有效配置，`assessSession` 按有效配置判断预警、硬线和参考计数。`inspectContent` 在不改原对象的前提下检查风险和媒体能力，`findDuplicateDispatch` 只比较任务文本。仅隔离工具输出中的带密码 URL 用 `{ tool: true, credentials: false, modalities: null, urlUserinfo: true }`；`counts.urlUserinfo` 是 `structure` 的子集，`unchecked` 非零时调用者须隔离整份结果。它们不读环境、凭据或会话文件，不注册事件；模型名单、默认值和用户覆盖由 [Auto](../pi-auto/docs/model-policy.md) 提供。

## 导出面（`AUTO_API_VERSION = 5`）

- 状态根与审计：`autoRoot` / `statePath` / `timersPath` / `bgIndexPath` / `cwdTag` / `nextMarkerRoot` / `nextMarkerPath` /
  `bootConsumedRoot` / `audit` / `formatLocal` / `readJson`。
- 会话状态：`AutoState` / `WaitScope` / `WaitOrigin` / `readState` / `writeState` / `removeState` /
  `pruneDeadSessionStates` / `rehydrateState` / `initialKeepAlive`（默认 **false**；`PI_AUTO_DEFAULT_ON=1|on|true|yes` 才开）。
  `AutoState` 含 `handoffFired?: number[]`（交接已发阈值集合：同会话保留、换会话清零）。
- 投递与句柄：`createWaker` / `mergeWakes` / `coalesceMs` / `once` / `every` / `cancel` / `unref` / `guard` / `parseAfter`。
- 会话归属策略：`inheritPolicyFor` / `parentSessionOf`。
- `session_start` 纯函数：`sessionStartPolicy` / `planAdoptWaiting` / `sessionStartAudit` / `waitAdoptedAudit` / `timerAdoptedAudit` / `bgAdoptedAudit` / `timerPruneAudit` / `bgPruneAudit` / `statePruneAudit`。
- `/state`、`/schedule`、`/policy` 分别提供会话状态操作、定时句柄和会话继承、等待件收养、截止时间判据。
- `/ports` 提供 `offerAutoControl`、`getAutoControl`、`clearAutoControl`。交接失败时可清除 keepAlive，等待箱变化时可同步宿主保活。
- `/contract` 导出 `describeSession`、`sessionParked`、状态与等待箱读取、路径和版本常量，不负责宿主回收策略。
- `/waiting` 导出 `writeWaitingForSession`、`removeWaitingForSession`、`writeWaitingEntry`、`removeWaitingEntries`、`readWaitingEntriesForSession`、`readWaitingEntries` 和 `pruneWaiting`。

## 等待箱（waiting / expectWake，contract v3）

一个 pi 会话「等别人回调/通知」的声明面：`describeSession()` 把它算进 `waiting` / `expectWake[]` / `nextWakeAt`
（`parked = keepAlive || pendingWork || waiting`，`inactive = !keepAlive && !pendingWork && !waiting`），跨进程消费方
（hub 判活/空闲回收）经 `pi-auto-core/contract` 只读观察。

### 双轨落点（additive）

| 文件 | 角色 | 信封形状 |
|---|---|---|
| `<autoRoot>/waiting/by-session/<sessionId>.json` | **离线/跨进程真源**（目标会话没有在线进程也写得出、读得到） | `{contractVersion:3, sessionId, entries:[…]}` |
| `<autoRoot>/waiting/<pid>.json` | **在线投影**（保留的旧路径；身份 `pid` + `procStart` + `sessionId`，pid 复用/进程退出即失效） | `{contractVersion:3, pid, procStart, sessionId, entries:[…]}` |

条目磁盘形状：`{source, ref, since, deadline}`

- `source`：产品词表只有 **`mailbox` | `taskboard`**（`WAITING_SOURCES`）；`subagent` 已移除——不再接受（写返 `false`、
  读丢弃），hub 读侧仍容错旧三源输入。
- `ref`：必填的非空引用（mailbox 消息 id / taskboard 任务 id）。
- `since`：ISO 时间，语义 = **最近一次同 `source+ref` 登记/刷新时间**；等待窗口从它起算（不新增 `lastWrite` 字段）。
- `deadline`：ISO 时间或 `null`；`null` 时按 `since + WAITING_GRACE_MS`（**30min**）判失效。

### 读写语义

- `writeWaitingForSession(sessionId, entry, opts)`：**始终**写 `waiting/by-session/<sessionId>.json`（离线也成功）；
  `resolveSessionPid(sessionId)` 能解析到在线 pid（`session-<pid>.json` 身份核对通过）时**同时**投影写 `waiting/<pid>.json`。
  同 `(source, ref)` upsert（刷新 `since`/`deadline`）。
- `removeWaitingForSession(sessionId, {source?, ref?}, opts)`：by-session 与在线 pid 投影**两处同撤**（任一命中即 `true`；
  空 by-session 信封留给 `pruneWaiting` 收文件）。
- `writeWaitingEntry` / `removeWaitingEntries`：只动在线 pid 投影（旧签名兼容）。
- `readWaitingEntriesForSession(pid, sessionId, {now})`：合并 by-session + 在线 pid 投影（pid 失效/离线/`pid` 无效时
  投影自动忽略，by-session 仍可见），按 `(source, ref)` 去重取**更晚**的有效 deadline（相等再取更新的 `since`），
  并在**读时剪掉过期条目**（`now` 缺省 `Date.now()`；`describeSession` 把同一 `now` 透给读路径）。
- `validExpectWake(entries, now)`：只做过期过滤（`deadline` 到点，或 `deadline=null` 且 `since + WAITING_GRACE_MS <= now`）。
- 坏件口径（fail-open，不抛）：坏 JSON / 缺 `source` / 缺 `ref` / 未知 `source` / `since` 或 `deadline` 非法 /
  `sessionId` 不符一律丢弃。
- `pruneWaiting(root, {now})`（`root` = autoRoot，即 `waitingRoot()`）：清死信封（坏 JSON / `pid` 不匹配 /
  `procStart` 不匹配）、过期条目、空（或剪完为空）by-session 文件；**有效/未过期条目一律保留**；
  返回 `{removedFiles, prunedEntries}`。供写方 / `session_start` / GC 按需调用（库面能力，调用点由消费方接线）。
- **跨进程 RMW 加锁**：所有 waiting 写路径（`writeWaitingEntry` / `removeWaitingEntries` /
  `writeWaitingForSession` / `removeWaitingForSession` / `prunePidEnvelope` / `pruneBySessionDir`）都在
  `<目标文件>.lock` 锁内做读-改-写。锁用 `openSync(..., "wx")` 排他创建，内容 `{token, pid, at}`；释放按 token
  校验（不误删别人新拿到的锁）；陈旧锁（`at` 或 mtime 超过 **5s**）复核 token 后夺取；写入 token 后回读复核仍是自己（被并发回收者删除/替换则不视为持锁、不删别人 token 的锁，继续有限重试）；拿不到锁做有限重试
  （默认 9 次重试、10ms 起退避），最终失败保留原信封、写方返回 `false` 并落 `kind:"waiting-lock-failed"` 审计。
  `pruneWaiting` / `pruneBySessionDir` 不把 `.lock` 当信封，只回收陈旧锁、跳过活锁对应的文件。
  锁参数可按次注入（`lockStaleMs` / `lockAttempts` / `lockRetryDelayMs`，见 `ContractOpts`）。
  算法本体已下沉到 `pi-plugin-kit` 的 `withFileLock` / `acquireFileLock`（本包 `src/waiting-lock.mjs` 只是薄包装：
  保留旧导出名与选项名、默认 **10 次尝试**（1 + 9 重试）与失败时的 `waiting-lock-failed` 审计）。

```js
import { autoRoot } from "pi-auto-core/contract";
import { writeWaitingForSession, removeWaitingForSession, readWaitingEntriesForSession, pruneWaiting } from "pi-auto-core/waiting";

// 目标离线也写得进 by-session；在线则同时投影 pid 文件
writeWaitingForSession("sess-1", { source: "mailbox", ref: "msg-42", deadline: null });

// 读：合并两轨 + 去重取晚 + 读时剪过期；deadline=null 且 since 超过 30min 的条目不算
const pending = readWaitingEntriesForSession(process.pid, "sess-1", { now: Date.now() });

// 撤回（两处同撤）
removeWaitingForSession("sess-1", { source: "mailbox", ref: "msg-42" });

// 清等待箱垃圾（死信封/过期/空 by-session）
pruneWaiting(autoRoot(), { now: Date.now() });
```

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | 整个 auto 家族的状态根（session / timers / bg / audit / next / boot-consumed / waiting + waiting/by-session） |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | `agentDir` 的覆盖（kit 口径，trim 后非空才用） |
| `PI_AUTO_WAKE_MS` | `50` | 唤醒合并窗口（毫秒，`0` = 每个 tick 立即投递） |

## 限制

- 等待件的启动对齐、清场和唤醒由 [Auto 主入口](../pi-auto/extensions/pi-auto.ts) 编排；本库不注册宿主事件，不注入消息。
- `Symbol.for("pi.auto.control.v1")` 只在进程内共享控制接口，不保存等待单元或唤醒队列；跨进程投递归 `pi-mailbox`。
- 判活契约只读：`describeSession` / `sessionParked` 不写盘、零副作用，读不到/坏 JSON/身份对不上 fail-open。

## 排障

- **状态根不对**：先 `echo $PI_AUTO_AGENT_STATE`，再看 `autoRoot()` 返回值（空串按未设，回落 `<agentDir>/state/auto`）。
- **等待件不被计数**：`describeSession()` 读 `timers/<pid>.json` 与 `bg/<pid>.json`；坏 JSON / `procStart` 不符按没有处理。
- **waiting 不计入 / 离线等待看不到**：先看 `<autoRoot>/waiting/by-session/<sessionId>.json` 是否存在且 `sessionId` 与
  查的会话一致（离线真源，pid 文件只是在线投影）；再核 `source` 是否在词表 `mailbox|taskboard`、`ref` 非空、
  `since`/`deadline` 是合法 ISO（任何一项不合法该条目会被丢弃，且 `subagent` 已不再产出/不再被接受）。
- **waiting 看起来「卡住」却不算等待**：`deadline=null` 的条目按 `since + 30min`（`WAITING_GRACE_MS`）失效，
  读路径（`readWaitingEntriesForSession` / `describeSession`）会**读时剪掉**过期条目；写方刷新同 `(source,ref)`
  条目时 `since` 会更新。想看盘上残留，直接读文件或用 `pruneWaiting(autoRoot())` 清掉死信封/过期条目/空 by-session 文件。
- **只读到 pid 投影、读不到离线条目**：确认读写都走 `writeWaitingForSession` / `readWaitingEntriesForSession`
  （只调 `writeWaitingEntry` / `readWaitingEntries` 只碰 `waiting/<pid>.json`，离线或 pid 失效时看不到）。
- **duplicate / 旧值仍在**：同一 `(source, ref)` 两轨都有条目时按更晚的有效 `deadline` 胜（相等待再比 `since`）；
  撤销只删一处会残留另一处（必须 `removeWaitingForSession` 两处同撤）。
- **扩展间协作失效**：确认各包装在同一宿主进程里；各包各带一份 core 时靠 `Symbol.for` 槽共享。
