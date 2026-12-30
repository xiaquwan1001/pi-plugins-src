# CHANGELOG

## 0.2.7 — 2026-12-30

- 改用 Core 的 `attachWaitingUnit` 装配计时器，独立维护会话归属和退出清理；重载与换会话仍保留可恢复记录。

## 0.2.6 — 2026-12-29（多条到期提醒不再丢正文）

- 计时器唤醒 `dedupeKey` 由按 cwd 改为按 `entry.id`，同批多条到期提醒经 `mergeBatch` 合成一条消息并保留全部 note；`set` 的排期替换语义不变。用例 27。

## 0.2.5 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.2.4 — 2026-12-26（宿主 peer 标 optional）

- `peerDependenciesMeta["@earendil-works/pi-coding-agent"].optional = true`：宿主提供依赖仍是 peer，但不再因普通 npm 安装/作为依赖被解析而自动下载整套 pi 与 LLM SDK；代码/测试行为不变（用例 27）。

## 0.2.3 — 2026-12-24（路径口径委托 pi-auto-core/contract）

- `timersRoot` / `timersPath` 改由 `pi-auto-core/contract#timersPath` 派生（路径口径唯一真源），行为不变；用例 27 未变。

## 0.2.2 — 2026-12-24（P1-4 session_start 单一 owner 让位）

- `session_start` 保留 local fallback 更新后，见到 `hasSessionStartOwner()` 直接返回（同装 pi-auto 时由 pi-auto 单一 owner 编排，不重复 adopt/prune/审计）；无 owner（独立运行）改调 `pi-auto-core#reconcileWaitingUnits({reason, policy, cwd: ctx.cwd, once: event})`（同序同审计，不再保留本地重复编排/审计代码；因走统一入口，独立运行现在也会写 `wait-adopted` 汇总审计，只计已装的 timer unit；同装 pi-auto-bg 且无 owner 时同一 session_start event 对象经共享槽去重只编排一次，新 event 照常执行）。
- 依赖 `pi-auto-core` 抬到 `^0.4.1`；用例 27 未变。

## 0.2.1 — 2026-12-20（P-5：跟随 pi-auto-core 0.4.0；版本漂移修复）

- 依赖 `pi-auto-core` 由 `^0.2.0` 抬到 `^0.4.0`（全部消费方统一，消除 0.2.0/0.3.0 混装；无代码/行为变化）。
- 版本 `0.2.0 → 0.2.1`：patch 抬版以携带 `^0.4.0` 依赖（旧版已发布包仍挂旧依赖）；发布由父会话收口（npm 仍 `0.2.0`，待父会话发布）。

## 0.2.0 — 2026-12-19（跟随 pi-auto-core 0.2.0）

- 依赖 `pi-auto-core` 下限由 `^0.1.0` 抬到 `^0.2.0`（共享槽 `changeListeners` 多播；`timer` 的 `onChange` 调用 `notifyWaitingChange()` 才能同时通知 pi-auto 底栏与 pi-auto-lease 心跳）；无代码/行为变化，用例 27 未变。

## 0.1.1 — 2026-12-19（剥离工具注册的预注入提示字段）

- `auto_timer` 工具注册对象删除 `promptSnippet` / `promptGuidelines`（预注入提示字段已剥离）；`description` / `parameters` / 执行行为不变。

## 0.1.0 — 2026-12-19

- 首发：从 pi-auto 拆出的会话内计时器独立 L2 插件包（`auto_timer` 工具 + `/timer` 命令；工具名/入参 schema/文案与拆分前一致）。
- 状态根 `<agentDir>/state/auto/timers/**` 唯一写方；依赖 `pi-auto-core`（共享运行时/waiting port）、`pi-session-inject`、`pi-plugin-kit`。
- 迁移：`pi-auto/src/units/timer/*` 的 store/tool 实现与 timer 相关用例。
