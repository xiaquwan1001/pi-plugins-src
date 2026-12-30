# CHANGELOG

## 0.4.0 — 2026-12-30

- 新增 `pi-auto-boot/boot-done`，接管开机会话显式收工时的播报、去重及失败重试。沿用开机标志与旧环境变量，不新增扩展入口。

## 0.3.1 — 2026-12-29（认领后重验年龄；README 对齐）

- INBOX 认领 `rename` 成功后对归档件重新 `stat` 重算年龄，按重验结果判定是否陈旧（避免按 rename 前旧件时间把新件判过期），审计使用重验后的 `ageMin`/`consumedPath`；新增 G5c 回归用例。
- README 对齐 `PI_BOOT=1` 通用开机标记与「认领后不回滚」语义。用例 36。

## 0.3.0 — 2026-12-28（breaking：hub boot GUI 退场，新增 `/boot-inbox` TUI 命令）

- **BREAKING**：`pi-auto-boot/contract` 删除 `boot-list.txt` / `boot-aliases.tsv` 相关能力与导出（`BOOT_LIST_MAX_BYTES`、`BOOT_SESSIONS_MAX_BYTES`、`readBootList`、`saveBootList`、`validateBootList`、`readBootSessionsCwds`、外部校验器 `PI_HUB_BOOT_VALIDATE_BIN`）。唯一消费者（hub boot GUI / `/v1/ops/boot-list`）已随 hub 去插件化退场，运行期从不读这两个文件。
- 保留 `pi-auto-boot/contract` 的 INBOX/pointers 读写与路径闸（`readBootInbox` / `saveBootInbox` / `HttpError` / `resolveConfigDir` / `BOOT_INBOX_MAX_BYTES` / `BOOT_INBOX_STALE_MS`），纯 Node 零宿主依赖不变。
- 新增 `/boot-inbox` TUI 命令（`status` / `set <文本...>` / `clear` / `pointers`）：用户显式查看或写入当前 workspace 的 `.pi/boot/INBOX.md`；写入前 `ctx.ui.confirm` 二次确认（确认不可用则 fail-closed），复用 contract 的路径闸、原子写、备份与大小上限；`pointers` 只读。
- 启动开关位迁移到通用 `PI_BOOT=1`（`PI_HUB_BOOT=1` 保留兼容别名），`PI_BOOT_SESSION` 兼容 `PI_BOOT_SESSION_ID`。
- 用例 29 → 35（新增 `/boot-inbox` 命令测试）。

## 0.2.1 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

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
