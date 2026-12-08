# CHANGELOG

## Unreleased

- 初始包：`agentDir` / `readJson` / `writeJsonAtomic` / `rotateLog` / `procStart` / `pidAlive` / `shellQuote` /
  `once` / `localDate`（零宿主依赖、零状态、失败不抛），自带 `node --test` 用例。
- 消费方：`pi-auto` / `pi-agent-handoff` / `pi-file-write-guard` / `pi-session-integrity`（各包
  `dependencies` 精确 pin `0.1.0`）。**发布顺序：先发本包、再发消费包**；本包只做加法，删改导出要走 major。

### 后续可做

- 原子写还没完全收口：`pi-auto/src/units/bg/store.ts`、`pi-auto/src/units/timer/store.ts`、
  `pi-session-integrity/src/paths.mjs` 仍各自 tmp+rename，应改调 `writeJsonAtomic`（本批不扩范围）。
  registry 的断言已相应收窄：只有 `/proc` stat 解析是「只在本包」并由 gate 机检。
