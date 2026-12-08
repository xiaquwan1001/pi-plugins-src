# CHANGELOG

## 0.1.0 — 未发布

- 初版：`/reload-later`（别名 `/rl`）、快捷键 `ctrl+shift+r`、工具 `reload_runtime`。
  空闲立即 `ctx.reload()`；忙时登记进程内待办（去重）+ 底栏 `reload queued` + 一次性提示，
  `agent_settled` 后先清待办再派发 `/reload-later`，保证一次请求只 fire 一次。
  reload 抛 `Wait for the current response...` / `Wait for compaction...` 时降级为排队。
  `aborted` 的 settle 照旧兑现（理由见 README）。`session_start` / `session_shutdown` 归零状态。
- 状态机抽在 `src/queue.ts`（`enqueue` / `takeOnSettle` / `isPending`，纯函数），
  入口 `extensions/pi-reload-queue.ts` 只做装配；门禁 17 条（`npm test`）。
- 端到端脚本 `docs/rpc-commands-check.mjs`：真 pi RPC 进程 `get_commands` 断言两个命令名可见。
