# Changelog

## 0.1.3 — 2026-12-06

- 快捷键注册失败不再 `console.warn`（TUI 不接管 stderr，会把警告盖到 Working 行/输入区）；改为在
  `session_start` 用 `ctx.ui.notify` 提示一次（`/undo` 本身仍可用）。新增一条用例断言只提示一次。
- 新增 `.github/workflows/ci.yml`（`npm test` + `npm run check`）。

## 0.1.2 — 2026-12-05

- **改名**：npm 包与 GitHub 仓从 `pi-undo` 改为 **`pi-undo-stack`**。
  原因：npm 上的 `pi-undo` 属第三方（`richardanaya`，2026-07-18 发布），我们没有该名字的发布权限
  （`403 Forbidden`）；此前 `registry.tsv` 与本 README 里「npm:pi-undo@0.1.0 已发布」的说法是错的，
  而且 `pi install npm:pi-undo` 会装到陌生人的代码。本机安装走本地路径，未受影响。
- 本地目录名仍为 `~/pi-plugins/pi-undo`（与 `context-meter` → `pi-context-readout`、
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
