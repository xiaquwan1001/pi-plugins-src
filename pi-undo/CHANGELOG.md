# Changelog

## 0.1.11 — 2026-12-31

- 执行中撤销先检查草稿、队列和目标再中止；等待期间复核分支，导航后保留新输入。

## 0.1.10 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.1.9 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 14 未变。

## 0.1.8 — 2026-12-18（注入入口迁移）

- `alt+u` 的 `/undo` 委托注入改走 `pi-session-inject` 的 `injectCommand(pi, SHORTCUT_DELEGATE)`（命令通道仍强制 `expandPromptTemplates`，行为不变）；新增依赖 `pi-session-inject` 0.1.0。
- 用例 14（未变）。

## 0.1.7 — 2026-12-18

- README 补「环境变量」章节：本包无环境变量/开关，配置只有装载面（`settings.json` 的 `packages` 或 `pi install npm:pi-undo-stack`）；行为边界见文首。无代码/行为变化，用例数未变（14）。

## 0.1.6 — 2026-12-12

- 纯重发（命令与快照逻辑无变化）：0.1.5 之后改的 README（「无状态文件」说明：快照只存在会话条目里）
  随本版进入 npm 包。

## 0.1.5 — 2026-12-09

- README 安装段改成 `pi install npm:pi-undo-stack` / 指向本目录的绝对路径，隔离调试示例改成在包目录里 `pi -ne -e .`；不再出现本机 monorepo 路径。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（此前指向私有开发仓，npm 页面上的链接对读者是 404）。

## 0.1.4 — 2026-12-09

### 文档

- 包名统一写作 `pi-undo-stack`（npm 上的 `pi-undo` 属第三方）；本地目录名仍为 `pi-undo`，
  加载路径 `../../pi-plugins/pi-undo` 与 `pi-undo-pin` 哨兵类型不变。

### 行为变化

- **定位改成「`/tree` 的快捷入口：同一套原生导航」**：撤销只剩一条路径
  `ctx.navigateTree(userEntryId, {summarize:false})`。删除 `reset-root` 分支与
  `(ctx.sessionManager as unknown as { resetLeaf })` 逃逸（`src/undo.ts` 的 `resolveUndoStep` 折叠成
  「target = 该 user 条目 id」，不再需要 leafId 参数）。
- 首条消息（`parentId === null`）改为交给宿主：宿主自己 `resetLeaf()` +
  `_refreshFinalizedContext()` + `_restoreToolsFromTranscript()` 并发 `session_tree`，
  因此磁盘与进程内视图一致，不再需要「重启或 /new」的降级提示。
- 不需要「目标恰是 leaf」特判：宿主 no-op 条件 `targetId === oldLeafId && newLeafId === targetId`
  对 user 目标（`newLeafId = parentId`）永不成立，所以「文件末条正是该 user 消息」的崩溃 resume 场景
  也直接交条目 id。

### 内部

- 去掉 `sidOf()` 的三处 `ctx as unknown as ExtensionCommandContext` 逃逸：形参改成只声明用到的形状
  `{ sessionManager: { getSessionId(): string | null } }`（命令 ctx 与事件 ctx 都满足）。读的仍是
  `ReadonlySessionManager.getSessionId`，不触「不摸 SessionManager 写接口」的红线。

- 回归用例补到 14 条（node:test）：正常撤销 / 连按两级 / 首条消息 / 崩溃 resume /
  草稿拦截 / 哨兵只在真正移动后写 / 执行中先 abort 后 waitForIdle。假 `navigateTree` 按宿主语义实现。
- `package.json` 补 `exports`（`.` → `extensions/undo.ts`、`./package.json`），与 `pi-reload-queue` 同写法；
  加载仍走 `pi.extensions`（不受 `exports` 影响）。

## 0.1.3 — 2026-12-06

- 快捷键注册失败不再 `console.warn`（TUI 不接管 stderr，会把警告盖到 Working 行/输入区）；改为在
  `session_start` 用 `ctx.ui.notify` 提示一次（`/undo` 本身仍可用）。新增一条用例断言只提示一次。
- 新增 `.github/workflows/ci.yml`（`npm test` + `npm run check`）。

## 0.1.2 — 2026-12-05

- **改名**：npm 包与 GitHub 仓从 `pi-undo` 改为 **`pi-undo-stack`**。
  原因：npm 上的 `pi-undo` 属第三方（`richardanaya`，2026-07-18 发布），我们没有该名字的发布权限
  （`403 Forbidden`）；此前 `registry.tsv` 与本 README 里「npm:pi-undo@0.1.0 已发布」的说法是错的，
  而且 `pi install npm:pi-undo` 会装到陌生人的代码。本机安装走本地路径，未受影响。
- 本地目录名仍为 `pi-undo`（与 `context-meter` → `pi-context-readout`、
  `web-search` → `pi-web-search-local` 同例：目录名 ≠ 包名）。
- 内部 `customType: "pi-undo-pin"` 不变（它是会话条目类型，改名会让已有会话的哨兵失去意义）。

## 0.1.1 — 2026-12-05

- 文档：把 `resetLeaf()`（首条消息本身就是 leaf 时的硬撤销）标注为**契约外 best-effort**
  —— `ctx.sessionManager` 的类型是 `ReadonlySessionManager`，其中不含 `resetLeaf`；
  该分支用 `typeof` 守卫，宿主收紧时降级为提示「Hard undo unavailable here」，不影响其余撤销路径。
- 代码无变化。

## 0.1.0 — 2026-12-05

首个版本：`/undo`（alt+u）按栈序撤回当前分支最后一条 user 消息，可连按逐级回退；
`pi-undo-pin` 哨兵防 resume 复活、草稿守卫、执行中先 abort。不做 redo、不回滚文件副作用（用 `/tree` 找回）。
