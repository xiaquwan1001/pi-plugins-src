# CHANGELOG

## Unreleased

- **修复 y700 的「`auto_switch on` + `reload_runtime` 之后不动」**：`reload_runtime` 的 description 与返回文本
  现在写明「本轮到到此结束（`terminate`）；重载后若 `auto_switch` 是 on，`pi-auto` 会在 `session_start`
  重新排 idle」——**默认 5 分钟后才轻推一次、当天有界，不是立刻续轮**（2026-12-08 复核 P2-a：旧文案把
  “重排 idle”写成了「立即续一轮」，实测延迟 5 分钟）。要立刻接上得显式 `auto_switch on`。README 补了同名
  小节（含 `rearmAfterStart` 的由来）。本包行为未变，改的是对外契约文案。

- 快捷键字符串收进 `src/queue.ts` 常量（2026-12-08 审计 §2.9）：入口 `registerShortcut(SHORTCUT as never)`
  只剩一处类型收窄，并补了理由（宿主编排层没导出 `Keybinding` 类型）。README 写明「内置 `/reload`
  忙时会丢掉命令文本，本包是它的排队壳」。行为不变，门禁 17 条照旧。

## 0.1.0 — 未发布

- 初版：`/reload-later`（别名 `/rl`）、快捷键 `ctrl+shift+r`、工具 `reload_runtime`。
  空闲立即 `ctx.reload()`；忙时登记进程内待办（去重）+ 底栏 `reload queued` + 一次性提示，
  `agent_settled` 后先清待办再派发 `/reload-later`，保证一次请求只 fire 一次。
  reload 抛 `Wait for the current response...` / `Wait for compaction...` 时降级为排队。
  `aborted` 的 settle 照旧兑现（理由见 README）。`session_start` / `session_shutdown` 归零状态。
- 状态机抽在 `src/queue.ts`（`enqueue` / `takeOnSettle` / `isPending` / `SHORTCUT`，纯函数），
  入口 `extensions/pi-reload-queue.ts` 只做装配；门禁 17 条（`npm test`）。
- 端到端脚本 `docs/rpc-commands-check.mjs`：真 pi RPC 进程 `get_commands` 断言两个命令名可见。
