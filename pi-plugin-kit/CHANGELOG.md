# CHANGELOG

## Unreleased

- **原子写的 tmp 名带 pid（`<file>.<pid>.tmp`）**：固定 `<file>.tmp` 时两个进程写同一个目标会互相踩
  （一个进程 rename 走另一个进程刚写了一半的文件），失败清理也可能删掉别人正在写的中期件。现在各写各的
  名字、各清各的。用例 10 → 11（别人的 tmp 不被改名也不被清理）。
- **`pidAlive` 的失败口径写实**：`EACCES`/`EPERM`（进程在，只是本 uid 读不到它的 `/proc` 项）判**活**——
  此前读不到即判死，调用方会因此去抢活主人 / 删活会话的等待件；没有 `/proc` 的平台退回 `kill(pid, 0)`
  探测（`ESRCH` 才算死，`starttime` 证明不了时按活处理）。`/proc/<pid>/stat` 解析抽成 `startTimeOfStat`，
  `procStart` 行为不变。
- 初始包：`agentDir` / `readJson` / `writeJsonAtomic` / `rotateLog` / `procStart` / `pidAlive` / `shellQuote` /
  `once` / `localDate`（零宿主依赖、零状态、失败不抛），自带 `node --test` 用例。
- 消费方：`pi-auto` / `pi-agent-handoff` / `pi-file-write-guard` / `pi-session-integrity`（各包
  `dependencies` 精确 pin `0.1.0`）。**发布顺序：先发本包、再发消费包**；本包只做加法，删改导出要走 major。

### 后续可做

- 原子写还没完全收口：`pi-auto/src/units/bg/store.ts`、`pi-auto/src/units/timer/store.ts`、
  `pi-session-integrity/src/paths.mjs` 仍各自 tmp+rename，应改调 `writeJsonAtomic`（本批不扩范围）。
  registry 的断言已相应收窄：只有 `/proc` stat 解析是「只在本包」并由 gate 机检。
