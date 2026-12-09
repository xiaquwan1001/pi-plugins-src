# REPORT — 插件配合审计 P1 修复批（2026-12-09）

依据：`../plugin-cooperation-audit-20261209/REPORT.md` §1 的 7 条 P1。**只修 P1**（+ 3 条随之必须收口的文档/拆分漂移）。
未 bump version、未发 npm、未新增 systemd 单元、未 `git commit`。

## 0. 数字

| 项 | 读数 | 命令 |
|---|---|---|
| 本批门 | **pass=25 fail=0 skip=0** | `bash .pi/plans/plugin-cooperation-fix-20261209/gate.sh --lane all` |
| 第 6 轮审计门 | **pass=48 fail=0 skip=13**（修前 45/3/13） | `.pi/plans/plugin-audit-20261208/gate.sh --lane all --fast` |
| monorepo 收敛门 | **pass=25 fail=0 skip=6**（修前 24/1/6） | `MONOREPO_ALLOW_DIRTY=1 .pi/plans/monorepo-20261206/gate.sh --fast` |
| 契约门 | **20/20** | `node pi-mailbox/bin/contract-check.mjs` |
| typecheck | rc=0 | `npx tsc -p tsconfig.json --noEmit` |
| 包测试 | auto **85** · handoff **79** · mailbox **61** · session-integrity **40** · undo 14 · reload 17 · context 13 · write-guard 72 | 逐包 `node --test`（write-guard 走 `npm run check`） |
| 改动面 | 18 tracked + 4 new，**+473 / −144** | `git diff --stat` + `git status` |
| 真实副作用 | 某活会话 02:50:33Z 自动 `state-prune removed: 948`；`state/auto` 从 948 个死文件降到 6 个（全是活 pid） | `~/.pi/agent/state/auto/audit.log` |

## 1. 七条 P1 的落地与判据

| id | 修法 | 判据（可复跑） |
|---|---|---|
| P1-1 | `pi-auto/src/units/session/settle.ts` 确认窗 `3_000 → 15_000`，注释写明必须 > 第三方 `promptTimeoutMs`(5000) | gate `A:w1 确认窗 ≥15s`；测试「unconfirmed/confirmed」既有用例仍绿 |
| P1-2 | aborted 支：清 pending 后若 `keepAlive` 仍真 ⇒ `touch(idle-wait)` + `armIdle` + 审计 `renew-cancelled-rearmed`（`settle.ts:234-243`） | 新用例「keepAlive=true 重新排程 / off 只清不排」；阴性控制删 rearm ⇒ 红 |
| P1-3 | `pi-agent-handoff/src/wait.ts`（`withTimeout` / `WaitTimeoutError` / `waitTimeoutMs`，默认 90 s，env `PI_AGENT_HANDOFF_WAIT_MS`）；`waitForIdle` 与 `newSession` 各包一层，超时先 `rollback()` 再 `refuse("timeout")` | `test/wait-timeout.test.mjs` 3 例；阴性控制删包装 ⇒ `STILL_WAITING` |
| P1-4 | `bg/index.ts` 轮询：`rc` 缺失且 `!pidAlive(job.pid)` ⇒ 移出索引 + `wake`「后台命令消失」+ 审计 `bg-lost` | 单测（假死 pid）+ 端到端探针 `repro-bg-lost.mjs`：`bg-lost` 出现 → 唤醒投出 → settle 后 `idleDueAt` 非空（修前恒 null）；阴性控制 `pidAlive→true` ⇒ 红 |
| P1-5 | `pi-auto/src/kit/state.ts` 新增 `pruneDeadSessionStates()`（跳过本进程；`procStart` 对不上即删；坏 JSON 不动），`session_start` 调一次 + 审计 `state-prune` | 单测（死 pid 删 / 本进程与坏件留）；真实运行 `removed: 948` |
| P1-6 | `pi-mailbox/src/delivery.ts`：`send` 允许返回 thenable；thenable 先不删件，resolve 才删件+计数，reject 则 `requeueClaimed` + `error.log(where:"sendUserMessage-async")`；`pendingAsync` 防「边等边放回」重复投递 | `test/async-delivery.test.mjs` 4 例（reject ⇒ 件仍在 inbox / resolve ⇒ 删除 / 同步 undefined 与同步抛零回归）；阴性控制删 `.catch` ⇒ 红 |
| P1-7 | `pi-session-integrity/src/guard.mjs`：`inTurn` 参与 `mode`（`amOwner \|\| writingAsFollower \|\| inTurn`），`refreshOwner` 失败且 `inTurn` ⇒ `writingAsFollower=true` | `test/guard.test.mjs` 2 例（在跑回合丢主 ⇒ session；空闲丢主 ⇒ follower）；阴性控制两处都去掉 ⇒ 红 |

## 2. 顺带收口（审计里的 P2，但卡住了「门是绿的」这个前提）

- **`pi-agent-handoff` 入口拆分完成**：`switchBridgeHint`/`notifySwitchBridge` 搬到 `src/switch-bridge.ts`，
  入口 429 → **369 行**（第 6 轮门 `<380` 重新绿）；`switchBridgeHint` 仍从入口 re-export，行为与
  「一进程一条提示」不变（搬 `bridgeHintShown` 时一度把它放进 src，导致测试间共享状态 ⇒ 6 条红；已移回入口）。
- **版本/文档漂移**：`registry.tsv` 的 pi-mailbox 0.6.2→**0.7.0**、pi-session-integrity「活跃 0.6.0」→**0.5.0**、
  pi-undo-stack 的 npm 字段改成「0.1.3（本地 0.1.4 未发布）」；`pi-session-integrity/README` 的「npm 上还是 0.3.0」改为 0.5.0；
  `pi-auto/README` 用例数 60→85；`python3 build.py` 重建 README/sessions.md（`--check` 无漂移）。

## 3. 残留（如实登记，不在本批）

1. **P1-4 只按 pid 判活**：`BgJob` 没有 `procStart`，pid 复用可能漏判（方向保守：多等一轮）。
2. **P1-3 超时不能取消宿主那次 swap**：超时后宿主仍可能在事后完成换手（此时 `last-handoff.json` 已回滚）；
   90 s 是拍定值，env 可覆盖。
3. **P1-6 若宿主 promise 永不 settle**：件以 `.json.delivering` 留盘，等换会话/收件箱 GC；当前宿主返回 void，此路径只在未来改动时出现。
4. 审计报告 §2 的 31 条 P2 / 11 条 P3 **未动**（含 presence 必填字段不一致、投递语义无门、`escapeMode` 死导出、
   `reminder` 注册表、`export *` 收窄、批合并对拍等）。
5. 未提交：按惯例把 `git add/commit` 与版本 bump、npm 发布留在人工门。

## 4. Lane notes

`lanes/w1..w4/LANE.md`（改了什么 / 门 / 阴性控制 / 遗留）。另：w3 第一次运行因 provider body timeout 中断、
仓库无改动，重启后一次通过；w2 经 supervisor 授权修正了 gate 里一条**恒假正则**（`'refuse\\("timeout"'` ⇒
`grep -qF`），并做了「删掉该行 ⇒ 判据红」的阴性控制。
