# CHANGELOG

## 0.3.8 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.3.7 — 2026-12-23（补发已合并但未进 npm 的包内容）

- 补发 0.3.6 之后已合并的本地改动（docs/package.json/文档清理）；仍为 deprecated，行为未变，用例 25 未变。

## 0.3.6 — 2026-12-19（弃用）

- **DEPRECATED**：本包已弃用，默认不应被加载/启用（`package.json` description 与 README 顶部标注）；保持可 import、
  既有命令/快捷键/工具符号不崩。
- 关闭/删除 `session_start` 无条件 `setActiveTools` 逻辑（不再自动把 `tool_search` 加入 active 工具面，
  `--tools` 不再被覆盖）；注释同步。测试相应更新（25 用例不变，原「session_start 兜底激活」用例改为
  「不再改活跃工具面」断言）。

## 0.3.5 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 25 未变。

## 0.3.4 — 2026-12-18（描述/README 刷新）

- kit pin 0.6.7（无代码/行为变化）；用例 25 未变。

## 0.3.3 — 2026-12-18（capability-converge3 收口）

- repin kit 0.6.6（无代码/行为变化）；用例 25 未变。

## 0.3.2 — 2026-12-18（repin）

- 依赖 pin 同步：`pi-plugin-kit` 0.6.3→0.6.5（无代码/行为变化）。
- 用例 25（未变）。

## 0.3.1 — 2026-12-18（注入入口迁移 + kit 0.6.3 repin）

- 命令注入改走 `pi-session-inject` 的 `injectCommand(pi, RELOAD_COMMAND)`（settled 派发与快捷键两处；try/catch 与审计不变），新增依赖 `pi-session-inject` 0.1.0。
- 审计追加改走 `pi-plugin-kit` 的 `appendAuditLine`（对外字段/追加语义不变）；`pi-plugin-kit` pin 0.6.1 → 0.6.3。
- 用例 25（未变）。

## 0.3.0 — 2026-12-18

**`reload_runtime` 改为延迟暴露（`exposure:"deferred"`）+ 清掉陈旧 idle 文案**

- **工具默认不进 tools 段**：`registerTool({ name:"reload_runtime", ... })` 加 `exposure: "deferred"`（宿主正式 API，
  ≥1.8.0 已有）。模型需要时经宿主内置 `tool_search` 搜索并激活；命令/快捷键路径不变。
- **`session_start` 兜底激活 `tool_search`**：宿主默认不激活内置 `tool_search`（此前本机靠 pi-subagents 的
  rare-tools 顺手激活），所以本包在 `session_start` 检查 `pi.getAllTools()` 是否含 `tool_search` 且
  `pi.getActiveTools()` 不含它，是则 `pi.setActiveTools([...active, "tool_search"])`；没有 `tool_search`
  （如 `--no-extensions`）或宿主替身没有工具表 API 时什么都不做。
- **删除 4 处陈旧 idle 文案**（pi-auto 6.0.0 起 idle 轻推默认废弃关闭）：`extensions/pi-reload-queue.ts` 的
  注释 / `description` / 返回文本改为「重载后不会自动续轮，除非提前排了 `auto_timer`/`auto_bg`」；
  README 的「reload 之后谁接着干」与「reload 结束之后」两段同步改写；不改变排队与派发行为。
- 测试：注册面补 `exposure === "deferred"` 断言；`reload_runtime` 文案断言改为
  `doesNotMatch(/idle|5 分钟后轻推|auto_switch/)` 回归断言；新增 `session_start` 兜底激活 `tool_search` 用例。
  用例 24 → 25（纯状态机 5 + 装配 20）。

## 0.2.1 — 2026-12-18

- **正常路径审计事件**：`<agent dir>/state/reload-queue/audit.log` 在既有异常事件（`pending-dropped` / `dispatch-failed` / `dispatch-deferred`，语义不变）之外，追加 `tool`（`reload_runtime` 调用，带 `outcome`）、`queued`（忙时或 reload 抛错降级，带 `reason` / `outcome`）、`dispatched`（settled 派发成功，带 `aborted`）、`immediate`（空闲直接 reload 成功）四种事件；轮转仍走 `pi-plugin-kit` 的 `rotateLogUnique`，写失败只丢该条、不阻断事件。
- 测试新增 4 条落盘断言用例（正常路径 `immediate` / `queued` / `dispatched` / `tool`），用例 20 → 24；README 补「环境变量」与「排障（失败看哪里）」两节及审计事件明细表。

## 0.2.0 — 2026-12-14

- **`./queue` 从 `package.json` 的 `exports` 摘掉**（`src/queue.ts` 保留给包内 import）：全仓 + 三个外部仓
  零 import 命中。不兼容变更，抬 minor；扩展/命令行为无变化。

## 0.1.7 — 2026-12-13

- 依赖 `pi-plugin-kit` 0.6.1（纯 repin，代码与行为无变化）。

## 0.1.6 — 2026-12-12

- **settle 派发权显式仲裁**：兑现排队前先调 `pi-plugin-kit.claimSettleDispatch(event, "reload-queue")`；
  拿不到就不 `takeOnSettle`（排期留在原地），落一条 `dispatch-deferred` 审计（带 `winner`），下一个 settle 周期重试。
  以前它和 pi-agent-handoff 的 `/handoff-new` 撞进同一条 deferred 队列，谁先谁后只由扩展注册顺序决定。
- 依赖 `pi-plugin-kit` 0.5.0 → 0.6.0。用例 19 → 20。

## 0.1.5 — 2026-12-11

- **审计日志轮转改用 `pi-plugin-kit.rotateLogUnique()`**：`<agent dir>/state/reload-queue/audit.log` 落在所有会话
  共用的目录里，单代 `.1` 会被两个 pi 进程的轮转互相覆盖；改唯一名 `<file>.<pid>` + 清旧 `.1` + 7 天 prune
  （`pi-plugin-kit` 0.4.0 → 0.5.0）。行为级用例 18 → 19（断言轮转后是 `audit.log.<pid>` 而不是 `.1`）。

## 0.1.4 — 2026-12-11

- 纯 patch 重发（代码无变化）：npm 上 0.1.3 已带 `pi-package` 关键词，pi.dev 的包详情页也存在，
  但列表页的下载数显示 `not available`，按作者名搜索的结果里也没列出它 —— 重发一个新版本触发索引刷新。

## 0.1.3 — 2026-12-09

- README 删掉「本机 pi 安装布局」这类本机路径描述，改成「已核对 pi 1.8.0（与仓内 `node_modules` 同版本）」，
  并标明后面的 `dist/...` 行号只对应 1.8.0（换版本需重核）。

## 0.1.2 — 2026-12-09（首发 npm）

- 文档去本机痕迹：README 安装示例不再写本机 monorepo 相对路径；README/CHANGELOG 的现象记录不再点名本机项目。
- 发布面元数据对齐（`homepage` / `bugs` → 公开源码快照）；`repository` 指 `pi-plugins-src`。
- **首发 npm `0.1.2`**（依赖 `pi-plugin-kit@0.2.1` 已在 npm 上）：README 安装段改成 `pi install npm:pi-reload-queue`。

## 0.1.1 — 2026-12-09

- **派发失败不再假承诺（审计 A2-F1）**：宿主 `pi.sendUserMessage` 返回 `void`（命令先入 `_deferredSettledActions`、
  由 pi 在 settle 后执行），所以异步失败本包**接不到**（宿主自己记日志）。`agent_settled` 里那个 catch 只接
  **同步**抛错，现在改为往 `audit.log` 落一行 `kind:"dispatch-failed"`（带 `command`/`error`），删掉原先
  「派发失败会 notify」的提示与注释。README「已知限制」补同名一条。

- **去掉快捷键的类型断言（审计 A2-F3）**：`registerShortcut(SHORTCUT, …)` 直接接字面量——`SHORTCUT` 的 `const`
  字面量类型本就在宿主要求的 `KeyId`（`${Modifier}+${Key}`）里；「宿主没导出 `Keybinding` 所以只能强制收窄」的
  5 行注释与断言一并删除（`src/queue.ts` 里同源那段也改）。`npm run typecheck` rc=0。

- **审计落盘复用 `pi-plugin-kit`（审计 A2-F18）**：新增 `dependencies {"pi-plugin-kit": "0.2.0"}`；
  手写的 `PI_CODING_AGENT_DIR || ~/.pi/agent` 换成 `kit.agentDir()`，追加前走 `kit.rotateLog()`
  （单代 `.1`、默认 2 MiB），文件名与 `kind` 不变。

- **发布面**：`peerDependencies["@earendil-works/pi-coding-agent"]` `>=1.0.0` → **`>=1.8.0`**（审计 A2-F22）：
  `agent_settled` / `registerShortcut(KeyId)` / `AgentToolResult.terminate` / `sendUserMessage({expandPromptTemplates})`
  只在本机 1.8.0 上对拍过。README 用例数修正为 **18 条（纯状态机 5 + 装配 13）**（审计 A2-F15，旧写 17/12）。

- **丢弃排期不再静默（审计 §2.4）**：`session_start` / `session_shutdown` 把上一个扩展实例排的队归零时，
  如果真有 pending，现在会 `notify(warning)`「上一个扩展实例的排期已丢弃（事件：原因），不会自动 reload；
  要热更新请重新 `/reload-later`」，并往 `<agent dir>/state/reload-queue/audit.log` 追加一行 JSON
  （`kind` 固定字符串 **`pending-dropped`**，带 `event` / `reason`）。**只有真丢了才提示**（空队列不弹）。
  空队列/正常兑现路径的行为不变。补用例 1 条（空队列不提示 + 丢弃时 warning 文案 + 审计行形状）（17 → 18）。

- **修复「`auto_switch on` + `reload_runtime` 之后不动」**：`reload_runtime` 的 description 与返回文本
  现在写明「本轮到到此结束（`terminate`）；重载后若 `auto_switch` 是 on，`pi-auto` 会在 `session_start`
  重新排 idle」——**默认 5 分钟后才轻推一次、当天有界，不是立刻续轮**（2026-12-08 复核 P2-a：旧文案把
  “重排 idle”写成了「立即续一轮」，实测延迟 5 分钟）。要立刻接上得显式 `auto_switch on`。README 补了同名
  小节（含 `rearmAfterStart` 的由来）。本包行为未变，改的是对外契约文案。

- 快捷键字符串收进 `src/queue.ts` 常量（2026-12-08 审计 §2.9）：入口只剩一处类型收窄，并补了理由
  （宿主编排层没导出 `Keybinding` 类型；该收窄已于本轮删除，见上）。README 写明「内置 `/reload`
  忙时会丢掉命令文本，本包是它的排队壳」。行为不变，门禁 18 条照旧。

## 0.1.0 — 未发布

- 初版：`/reload-later`（别名 `/rl`）、快捷键 `ctrl+shift+r`、工具 `reload_runtime`。
  空闲立即 `ctx.reload()`；忙时登记进程内待办（去重）+ 底栏 `reload queued` + 一次性提示，
  `agent_settled` 后先清待办再派发 `/reload-later`，保证一次请求只 fire 一次。
  reload 抛 `Wait for the current response...` / `Wait for compaction...` 时降级为排队。
  `aborted` 的 settle 照旧兑现（理由见 README）。`session_start` / `session_shutdown` 归零状态。
- 状态机抽在 `src/queue.ts`（`enqueue` / `takeOnSettle` / `isPending` / `SHORTCUT`，纯函数），
  入口 `extensions/pi-reload-queue.ts` 只做装配；门禁 18 条（`npm test`）。
- 端到端脚本 `docs/rpc-commands-check.mjs`：真 pi RPC 进程 `get_commands` 断言两个命令名可见。
