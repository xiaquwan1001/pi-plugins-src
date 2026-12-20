# pi-auto-core

**pi-auto 家族的共享运行时（L1 库，不是 pi 扩展）**：把 `pi-auto` / `pi-auto-timer` / `pi-auto-bg` / `pi-auto-lease`
共用的状态根、会话状态契约、唤醒合并、定时句柄、判活契约与跨扩展共享槽收口成一个纯函数库。

本包只有库面：无 `extensions/`、无 `pi.extensions`、不注册 tool / command / 事件、不进 `settings.packages`。
仅依赖零 runtime 依赖的 `pi-plugin-kit`、无 `@earendil-works/*` 导入，纯 `.mjs` + 手写 `.d.mts`。

## 安装

作为依赖随 `pi-auto` / `pi-auto-timer` / `pi-auto-bg` / `pi-auto-lease` 安装，一般不需要单独装：

```bash
pi install npm:pi-auto-core
```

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

子路径出口 `pi-auto-core/contract` 是只读判活契约（纯 Node 叶子、零副作用、可被 CJS `require()` 直接加载）：

```js
import { describeSession, sessionParked } from "pi-auto-core/contract";
const parked = sessionParked({ pid, sessionId, cwd });
```

## 导出面（`AUTO_API_VERSION = 2`）

- 状态根与审计：`autoRoot` / `statePath` / `timersPath` / `bgIndexPath` / `cwdTag` / `nextMarkerRoot` / `nextMarkerPath` /
  `bootConsumedRoot` / `audit` / `formatLocal` / `readJson`。
- 会话状态：`AutoState` / `WaitScope` / `WaitOrigin` / `readState` / `writeState` / `removeState` /
  `pruneDeadSessionStates` / `rehydrateState` / `initialKeepAlive`（默认 **false**；`PI_AUTO_DEFAULT_ON=1|on|true|yes` 才开）。
  `AutoState` 含 `handoffFired?: number[]`（交接已发阈值集合：同会话保留、换会话清零）。
- 投递与句柄：`createWaker` / `mergeWakes` / `coalesceMs` / `once` / `every` / `cancel` / `unref` / `guard` / `parseAfter`。
- 会话归属策略：`inheritPolicyFor` / `parentSessionOf`。
- 跨扩展共享槽：`offerSharedWaker` / `getSharedWaker` / `clearSharedWaker` / `registerWaitingUnit` /
  `getWaitingUnit` / `clearWaitingUnit` / `addWaitingChangeListener` / `removeWaitingChangeListener` /
  `setWaitingChangeHandler` / `clearWaitingChangeHandler`（旧字段兼容别名）/ `notifyWaitingChange`。
- 只读判活契约：`AUTO_API_VERSION` / `CONTRACT_VERSION`（2） / `agentDirOf` / `autoRoot` / `statePath` / `timersPath` /
  `bgIndexPath` / `readAutoState` / `readTimerEntries` / `readBgEntries` / `describeSession` / `sessionParked` /
  `DEFAULT_BG_TIMEOUT_MS`。

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PI_AUTO_AGENT_STATE` | `<agentDir>/state/auto` | 整个 auto 家族的状态根（session / timers / bg / audit / next / boot-consumed） |
| `PI_CODING_AGENT_DIR` | `<agent dir>/` | `agentDir` 的覆盖（kit 口径，trim 后非空才用） |
| `PI_AUTO_WAKE_MS` | `50` | 唤醒合并窗口（毫秒，`0` = 每个 tick 立即投递） |

## 限制

- 不做排程/清场（归 `pi-auto`、`pi-auto-timer`、`pi-auto-bg`、`pi-auto-lease` 各自的扩展面）；不注入消息（注入实现归 `pi-session-inject`）。
- 跨扩展共享槽是**进程内**的（`globalThis[Symbol.for("pi.auto.runtime.v1")]`，形状 `{ waker, units, changeHandler?, changeListeners }`），不跨进程；跨进程投递归 `pi-mailbox`。
- 判活契约只读：`describeSession` / `sessionParked` 不写盘、零副作用，读不到/坏 JSON/身份对不上 fail-open。

## 排障

- **状态根不对**：先 `echo $PI_AUTO_AGENT_STATE`，再看 `autoRoot()` 返回值（空串按未设，回落 `<agentDir>/state/auto`）。
- **等待件不被计数**：`describeSession()` 读 `timers/<pid>.json` 与 `bg/<pid>.json`；坏 JSON / `procStart` 不符按没有处理。
- **扩展间协作失效**：确认各包装在同一宿主进程里；各包各带一份 core 时靠 `Symbol.for` 槽共享。
