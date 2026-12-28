# CHANGELOG

## 0.1.0 — 2026-12-27

- 首发：在线名册（presence）契约库 `pi-presence-contract`（L1 库，零 runtime 依赖、无 `@earendil-works/*` import、无扩展）。
- 从 `pi-session-registry/src/registry.mjs` 抽离纯契约逻辑：`registryRoot` / `presenceDir` / `presenceFile`、
  `PRESENCE_REQUIRED` / `PRESENCE_CONTRACT_VERSION` / 心跳与 GC 常量、`pidAlive` / `readProcStart`、
  `readPresence` / `listPresence` / `listLivePresence`、`resolveLabels`、`writePresenceFile`（原子写）、
  `collectPresenceGarbage`、`expandHome`；`PRESENCE_API_VERSION = 1`。
- 行为与原实现一致（坏件 fail-open、90s 过期、tmp+rename+fsync+0644、死 pid 5 分钟宽限、ownPid 永不删）。
- `pi-session-registry`、`pi-mailbox`、`pi-peer-agent` 改为直接消费本库的契约面。
- 用例 14。
