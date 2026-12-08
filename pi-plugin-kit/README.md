# pi-plugin-kit

pi 插件共用的叶子工具：`agentDir` / `readJson` / `writeJsonAtomic` / `rotateLog` / `procStart` / `pidAlive` /
`shellQuote` / `once` / `localDate`。

- **零宿主依赖**：不 import `@earendil-works/pi-coding-agent`，standalone bin 里也能用。
- **零状态**：没有模块级缓存/单例；`agentDir()` 每次按 `env` 现算（可传 env，便于测试）。
- **失败不抛**：读/写/轮转/判活失败只返回 `undefined` / `false`；`pidAlive` 在无 `/proc` 的平台恒 `false`
  （含义是「无法证明存活」，不是「已死」）。

发布口径：只做加法；删/改导出或改语义要 bump major。
