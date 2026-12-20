# CHANGELOG

## 0.3.0 — 2026-12-20（contract v3 additive：waiting / expectWake + 清 keepAlive 控制面）

- 判活契约 `AUTO_API_VERSION` 2→3：`describeSession` 增 `waiting` / `expectWake[]`（`reasons` 增 `waiting`；`parked = keepAlive || pendingWork || waiting`；`inactive = !keepAlive && !pendingWork && !waiting`；`nextWakeAt` 追加 `expectWake[].deadline`）；v2 字段与语义全部保留，坏件/身份不符 fail-open。
- 新增 `src/waiting.mjs`：`waiting/<pid>.json` 读写助手（身份信封 pid+procStart+sessionId；按 sessionId/pid/source/ref upsert/remove；`readWaitingEntries*` / `validExpectWake` / `resolveSessionPid` / `writeWaitingForSession` / `removeWaitingForSession`），写后 `notifyWaitingChange()`。
- 共享槽新增 `offerAutoControl` / `getAutoControl` / `clearAutoControl`（pi-auto 注册清 keepAlive 控制面）；`state.mjs` 新增 `clearKeepAliveState()` 共享状态写口（失败/拒收路径自重清用）。
- 用例 6 → 7（v3 waiting 真值表/排序/过期/坏件 fail-open）。

## 0.2.0 — 2026-12-19（共享槽多播：等待件变化监听者）

- 共享槽新增 `changeListeners` 多播广播：`addWaitingChangeListener(handler) => unsubscribe` / `removeWaitingChangeListener(handler)`；`notifyWaitingChange()` 快照遍历每个监听者并逐个 try/catch（单个抛错不影响其他监听者），旧 `changeHandler` 字段与 `setWaitingChangeHandler` / `clearWaitingChangeHandler` 保留兼容。
- 新增消费方 `pi-auto-lease`（等待件心跳从 `pi-auto` 拆出）；`pi-auto` / `pi-auto-lease` 依赖 `^0.2.0`。
- 用例 5 → 6（共享槽多播阳性/取消/抛错隔离/旧 changeHandler 兼容）。

## 0.1.1 — 2026-12-19（首会话开关默认关，最小侵入）

- `initialKeepAlive(env)` 默认值 true → **false**：未设 `PI_AUTO_DEFAULT_ON` 时新会话不自动进入无人值守；仅显式 `1`/`on`/`true`/`yes` 开（兼容旧值：`0`/`off`/`false`/`no` 仍关，未知值也关）。
- `rehydrateState` 换会话回灌的新会话开关同样回默认关；`pi-auto` / `pi-auto-timer` / `pi-auto-bg` 同步（消费方版本范围不变，`^0.1.0` 兼容）。
- `AutoState` 新增可选字段 `handoffFired?: number[]`（交接线已发阈值集合）：同会话回灌保留，换会话归零。

## 0.1.0 — 2026-12-19

- 首发：从 pi-auto 拆出的 L1 共享运行时（非扩展、无 `pi.extensions`；仅依赖零依赖 `pi-plugin-kit`，纯 `.mjs` + 手写 `.d.mts`）。
- 承接：状态根与审计（`autoRoot` / `statePath` / `audit` / `bootConsumedRoot` / `nextMarker*`）、会话状态契约（`AutoState` / `WaitScope` / `readState` / `writeState` / `pruneDeadSessionStates` / `rehydrateState`）、进程内投递（`createWaker` / `mergeWakes`）、定时句柄（`once` / `every` / `cancel` / `guard`）、等待件会话归属策略（`inheritPolicyFor` / `parentSessionOf`）、只读判活契约（`AUTO_API_VERSION=2` / `describeSession` / `sessionParked`）与跨扩展共享槽（共享 waker / waiting port / 变化回调）。
- 消费方：`pi-auto`（会话编排 + 判活契约出口 `pi-auto-unattended/contract`）、`pi-auto-timer`、`pi-auto-bg`。
