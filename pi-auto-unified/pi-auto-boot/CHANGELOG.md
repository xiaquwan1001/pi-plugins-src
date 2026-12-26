# CHANGELOG

## 0.2.0 — 2026-12-26（新增 `pi-auto-boot/contract` 纯 Node 出口）

- 新增 `./contract` 出口（`src/contract.mjs` + 手写 `src/contract.d.mts`）：纯 Node 零副作用、无宿主依赖、可被 CJS require。
  与 hub 侧冻结真源 `boot-config.mjs` 逐语义对齐：
  - 导出常量 `BOOT_LIST_MAX_BYTES=65536` / `BOOT_SESSIONS_MAX_BYTES=262144` / `BOOT_INBOX_MAX_BYTES=262144` /
    `BOOT_INBOX_STALE_MS=24h`；
  - 导出 `readBootList` / `saveBootList` / `readBootInbox` / `saveBootInbox` / `validateBootList` / `readBootSessionsCwds` /
    `resolveConfigDir` / `HttpError`；
  - 固定三文件（boot-list.txt / boot-aliases.tsv 可写，boot-sessions.json 只读）；`validateOnly:true` 只在临时目录试算；
    64KiB/256KiB 上限；INBOX 24h stale 判定；`.pi`/`.pi/boot` 符号链接/realpath 路径闸（0700）；
    tmp+rename 原子写 + `.bak-*` 备份 + 同内容不写；校验 errors 不阻止保存；外部校验器不可用诚实降级
    `available:false/ok:null`；错误码/异常形状（`HttpError(status, message, code)`）与 hub 对齐。
- 依赖 `pi-auto-core` 抬到 `^0.5.0`（契约 v4，additive）；`pi-auto-unattended` 依赖本包 `^0.2.0`。
- 新增 `test/contract.test.mjs` 覆盖上述语义（正/阴控），用例 20 → 30+。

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
