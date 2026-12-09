# lane w3 — handoff × session-integrity × reload-queue

## 改了什么（新用例 5 条：handoff +2、session-integrity +3、reload-queue +1）
1. `pi-agent-handoff/src/config.ts`：`inChildProcess(env = process.env)` 补齐为 6 个 env（+`PI_SUBAGENT_PARENT_SESSION`/`PI_ASYNC_NATIVE_RUNNER`），写成 markers 表让 gate 文本对拍只有一处可改；行为修正 = async runner / 子 agent 里不再注册 `session_handoff` 与 `/handoff-new`。
2. `pi-agent-handoff/extensions/pi-agent-handoff.ts`：抽 `assertBriefLength(brief, config)`（定义 + tool 路径 + 命令路径 = 3 处）；命令通道超短 brief ⇒ `notify(error)` + 审计 `reason:"brief-too-short"`，不静默通过。
3. `pi-session-integrity/src/commands.mjs`：`waitForIdle()` 走 `Promise.race` 有界等待（`waitTimeoutMs()` 默认 90 000，env `PI_SESSION_INTEGRITY_WAIT_MS`，空串/非法/≤0 回落）；超时 ⇒ `notify(warning)` + 放弃本次让位（不 fork/不 throw/不动会话文件）。
4. `pi-reload-queue/extensions/pi-reload-queue.ts`：reset 真丢 pending 时 `notify(warning)` + 审计 `<agent dir>/state/reload-queue/audit.log`（`kind:"pending-dropped"`）；空队列不提示。三包 CHANGELOG `## Unreleased` 各记一条。

## 门读数
gate `--lane w3` **rc=0**（`SUMMARY pass=9 fail=0 skip=0`）；`npx tsc -p tsconfig.json --noEmit` **rc=0**。 `npm test -w pi-agent-handoff` 81/81、`-w pi-session-integrity` 43/43、`-w pi-reload-queue` 18/18（均 skipped=0）。

## 阴性控制（做坏必红 → 还原 → 绿）
- 删 `PI_SUBAGENT_PARENT_SESSION` 一行 ⇒ 新用例红（46/1）+ gate env 对拍 diff rc=1；还原 ⇒ 81/0。
- 删命令通道那处 `assertBriefLength` 调用 ⇒ 对拍用例红（46/1）且 gate 计数掉到 2（<3）；还原 ⇒ 绿。
- 有界 race 换回裸 `await ctx.waitForIdle()` ⇒ 两条 fork 用例红（一条由外层 2 s race 判红，进程不挂）；还原 ⇒ 绿。
- reset 丢弃分支短路成 `if (false && dropped)` ⇒ 丢弃用例红（12/1）；还原 ⇒ 18/0。

## 残留 / 待裁定
- `pi-agent-handoff/src/audit-log.ts` 的 `reason` 注释未列新值 `brief-too-short`（文件不在 w3 边界，下一批补一行）。
- reload-queue 审计路径就地解析 agent 目录（本包无 `pi-plugin-kit` 依赖，`package.json` 不在边界；将来加依赖应改用 `agentDir()`）；`inChildProcess` 六名单仍有两份实现（kit 属 w2），本 lane 只做并集 + gate 对拍。
