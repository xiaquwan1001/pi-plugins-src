# pi-reload-queue（已弃用）

> **DEPRECATED（2026-12-19）**：默认不应被加载/启用，仅为兼容保留：仍可正常 `import`，既有命令/快捷键/工具符号不崩。
> 新部署请不要再启用本包。历史细节用 `git log -- pi-reload-queue` 查。

## 保留的注册面

| 入口 | 行为 |
|---|---|
| `/reload-later`、`/rl` | 空闲 ⇒ 立刻 reload；忙 ⇒ 排队一次（底栏 `reload queued`），`agent_settled` 后派发 |
| `ctrl+shift+r` | 委托给 `/reload-later` |
| 工具 `reload_runtime` | `exposure:"deferred"`，只登记 + `terminate: true`，settled 后再 reload |

0.3.6 起不再在 `session_start` 改 active 工具面（不再自动把 `tool_search` 加入 active）。重载后不会自动续轮
（除非提前排了 `auto_timer` / `auto_bg`）。审计落 `<agent dir>/state/reload-queue/audit.log`。

## 验证

```bash
cd pi-reload-queue
npm run typecheck && npm run test && npm run check
```

## LICENSE

MIT © Qianhui Xu
