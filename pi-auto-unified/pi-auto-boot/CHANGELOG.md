# CHANGELOG

## 0.1.3 — 2026-12-26（宿主 peer 标 optional）

- `peerDependenciesMeta["@earendil-works/pi-coding-agent"].optional = true`：只作库/扩展入口被 pi 宿主加载，作为依赖安装时不再自动拉入 pi-coding-agent；代码/测试行为不变（用例 20）。

## 0.1.2 — 2026-12-24（改为内部库：不再自带 pi.extensions）

- 移除 `pi.extensions` 与 `exports["."]`，新增 `exports["./extension"]`；由 `pi-auto-unattended` 的薄入口加载，避免单独安装双载。
- 代码/测试/行为不变；用例 20 不变。
## 0.1.1 — 2026-12-20（P-5：跟随 pi-auto-core 0.4.0；版本漂移修复）

- 依赖 `pi-auto-core` 由 `^0.2.0` 抬到 `^0.4.0`（全部消费方统一，消除 0.2.0/0.3.0 混装；无代码/行为变化）。
- 版本 `0.1.0 → 0.1.1`：patch 抬版以携带 `^0.4.0` 依赖（旧版已发布包仍挂旧依赖）；发布由父会话收口（npm 仍 `0.1.0`，待父会话发布）。

## 0.1.0 — 2026-12-19

- 首发：从 `pi-auto` 拆出的开机简报（boot-brief）独立 L2 插件包。
  - `pi-auto/src/units/boot/index.ts` → `pi-auto-boot/src/units/boot/index.ts`（`BOOT_DIR` / `BOOT_INBOX` /
    `BOOT_POINTERS` / `BOOT_INBOX_STALE_MS` / `createBootBriefUnit` / `onSessionStart`，行为逐字保持）；
  - `pi-auto/src/policy/boot-brief.ts` → `pi-auto-boot/src/policy/boot-brief.ts`（`parseBootPointers` /
    `headLines` / `assembleBootBrief`，全部纯函数）；
  - 新入口 `extensions/pi-auto-boot.ts`：子代理早退（`inChildProcess()`）、注册 `session_start` / `session_shutdown`；
    复用 `pi-auto-core` 共享槽 waker（与 `pi-auto` / timer / bg 同队列）与 `audit` / `bootConsumedRoot`；
    注入走 `pi-session-inject#injectUserMessage`；成功后审计 `boot-brief`，失败记 `boot-brief error` 不影响会话。
- 行为保持：`PI_HUB_BOOT=1` + `reason==="startup"` 双闸；INBOX rename CAS 认领、24h 年龄闸（陈旧指令归档后
  pointers 照投）、`skip` 原因词表（`no-boot-flag` / `not-startup` / `claimed-by-other` / `claim-failed` /
  `inbox-stale` / `no-brief` / `inject-failed`）与审计 kind 全部逐字不变；`PI_HUB_BOOT` 非开启时零注入/零审计。
- 测试：原 `pi-auto/test/boot-brief.test.mjs` 17 例迁入并改 import；原 `pi-auto/test/inject-budget.test.mjs`
  的 2 条 boot 简报预算 + 1 条 `【pi:auto:boot】` 来源标签断言迁入 `test/boot-budget.test.mjs`（3 例）；用例 20。
