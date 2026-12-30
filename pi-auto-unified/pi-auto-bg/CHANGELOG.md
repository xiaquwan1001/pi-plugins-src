# CHANGELOG

## 0.2.8 — 2026-12-30

- 改用 Core 的 `attachWaitingUnit` 装配后台等待件。扩展退出时自行停止轮询，不终止后台命令。

## 0.2.7 — 2026-12-29（轮询间隔夹紧 + 唤醒合并）

- `PI_AUTO_BG_POLL_MS` 经 `bgPollIntervalMs()` 夹紧到 `MAX_TIMEOUT_MS`（2^31-1 ms），不再因超大值溢出；唤醒队列合并语义随 pi-auto-core 0.6.1 生效（同 key 保留全部正文）。用例 20。

## 0.2.6 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.2.5 — 2026-12-27（冷启动收货 wake 宽限，避免抢在用户 kickoff 前起 run）

- `src/index.ts` `prune()` 的启动收货/尸检 wake（`bg-receive` / `bg-lost-prune`）改为延后
  `PI_AUTO_STARTUP_WAKE_MS`（默认 1000ms，0 = 立即）；审计/清条目仍同步。原因同 pi-mailbox 0.18.2：
  session_start 立刻注入会抢在 hub 用户 kickoff prompt 前起 run，导致用户发言被 409 busy 拒。
  `dispose()`/`receiving()=false` 后延后 wake 不再投递。
- 用例：`test/bg.test.mjs` 新增 ⑯b 宽限用例，全包 19 通过；README 环境变量表补充。

## 0.2.4 — 2026-12-26（宿主 peer 标 optional）

- `peerDependenciesMeta["@earendil-works/pi-coding-agent"].optional = true`：宿主提供依赖仍是 peer，但不再因普通 npm 安装/作为依赖被解析而自动下载整套 pi 与 LLM SDK；代码/测试行为不变（用例 18）。

## 0.2.3 — 2026-12-24（路径口径委托 pi-auto-core/contract）

- `bgRoot` / `bgIndexPath` 改由 `pi-auto-core/contract#bgIndexPath` 派生（路径口径唯一真源），行为不变；用例 18 未变。

## 0.2.2 — 2026-12-24（P1-4 session_start 单一 owner 让位）

- `session_start` 保留 local fallback 更新后，见到 `hasSessionStartOwner()` 直接返回（同装 pi-auto 时由 pi-auto 单一 owner 编排，不重复 adopt/prune/审计）；无 owner（独立运行）改调 `pi-auto-core#reconcileWaitingUnits({reason, policy, cwd: ctx.cwd, once: event})`（同序同审计，不再保留本地重复编排/审计代码；因走统一入口，独立运行现在也会写 `wait-adopted` 汇总审计，只计已装的 bg unit；同装 pi-auto-timer 且无 owner 时同一 session_start event 对象经共享槽去重只编排一次，新 event 照常执行）。
- 依赖 `pi-auto-core` 抬到 `^0.4.1`；用例 18 未变。

## 0.2.1 — 2026-12-20（P-5：跟随 pi-auto-core 0.4.0；版本漂移修复）

- 依赖 `pi-auto-core` 由 `^0.2.0` 抬到 `^0.4.0`（全部消费方统一，消除 0.2.0/0.3.0 混装；无代码/行为变化）。
- 版本 `0.2.0 → 0.2.1`：patch 抬版以携带 `^0.4.0` 依赖（旧版已发布包仍挂旧依赖）；发布由父会话收口（npm 仍 `0.2.0`，待父会话发布）。

## 0.2.0 — 2026-12-19（跟随 pi-auto-core 0.2.0）

- 依赖 `pi-auto-core` 下限由 `^0.1.0` 抬到 `^0.2.0`（共享槽 `changeListeners` 多播；`bg` 的 `onChange` 调用 `notifyWaitingChange()` 才能同时通知 pi-auto 底栏与 pi-auto-lease 心跳）；无代码/行为变化，用例 18 未变。

## 0.1.2 — 2026-12-19（唤醒正文去内联日志尾）

- `auto_bg` 的超时 / 丢失 / 完成三种唤醒消息不再内联 `slice(-800)` 日志尾，改为 `日志：<path>` + `auto_bg({action:"tail", id})` 指针（命令摘要 ≤80 字符），消息保持 <300 字符。
- 测试同步：断言消息包含 `job.log` 路径、长度 <300 且不内联日志正文（长日志用例与 lost 用例）；`tail` 工具与 out.log/rc 现场不变。

## 0.1.1 — 2026-12-19（剥离工具注册的预注入提示字段）

- `auto_bg` 工具注册对象删除 `promptSnippet` / `promptGuidelines`（预注入提示字段已剥离）；`description` / `parameters` / 执行行为不变。

## 0.1.0 — 2026-12-19

- 首发：从 pi-auto 拆出的后台命令独立 L2 插件包（`auto_bg` 工具：run/list/tail/cancel；schema/超时/轮询语义与拆分前一致）。
- 状态根 `<agentDir>/state/auto/bg/**` 唯一写方；依赖 `pi-auto-core`（共享运行时/waiting port）、`pi-session-inject`、`pi-plugin-kit`。
- 迁移：`pi-auto/src/units/bg/*` 的 store/tool 实现与 bg 相关用例。
