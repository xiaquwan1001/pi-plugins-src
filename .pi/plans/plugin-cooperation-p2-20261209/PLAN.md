# PLAN — 插件配合审计 P2/P3 收口批（2026-12-09）

依据：`../plugin-cooperation-audit-20261209/REPORT.md` §2（P2×31）、§3（P3×11）、§5（最小动作清单 7–9）。
P1 已在 `../plugin-cooperation-fix-20261209/` 修完并提交（4fc2bc8）。本批判据：**只做 §2/§3 里「不需要人拍板」的条目**，
不做版本 bump / 不发 npm / 不 commit（人工门）。

## 已定决策（lane 不要重新讨论）

- **presence 必填集**（P2-1）：以**代码为准**（`PRESENCE_REQUIRED = pid/cwd/heartbeatAt`），`contract.md` 把 `busy`/`boot`
  改成「可选（写方总是写）」；新增机检：解析 `contract.md` 的必填集 ⊇ `presence.mjs` 的必填集。
- **批合并单点化**（S1）：规则抽成 `pi-plugin-kit` 纯函数 `mergeBatch(items, opts)`（同源合并 + `dedupeKey` 只留最新 +
  任一条 followUp ⇒ 整批 followUp），`pi-mailbox/src/delivery.ts` 与 `pi-auto/src/kit/wake.ts` 同调；**语义以现状为准**，
  不新增能力；对拍 = 两个消费方各跑同一函数的既有行为用例 + kit 侧随机输入快照。
- **`escapeMode()` 删除**：需要 `CORE_API_VERSION 3→4`，**本批不做**（记残留）。
- **mailbox 兼容读侧**（S4）：**不删代码**（1.x 会话仍可能共存），只在 `pi-mailbox/README`、`registry.tsv` 把它标成
  legacy-only，并从「现役」描述里移出。
- **`reminder` 注册表**（S5）：只删 `reminders` / `evaluateReminders` / `ReminderDriver` 与对应测试；
  `evaluateNight` / `evaluateHandoff` / `reminderInput` 是活代码，留着。
- **`pendingHandoff` 悬挂**（P2-4）：加 `PI_AUTO_HANDOFF_PENDING_MS`（默认 60 000）；超时 ⇒ 审计 `handoff-pending-lost`
  + 清 pending + 若 `keepAlive` 仍真则 `touch(idle-wait)` + `armIdle`（与 P1-2 同型兜底）。
- **handoff 审计路径**（P2-5 耦合）：`settle.ts` 不再硬编码 `~/.pi/agent/state/agent-handoff/audit.log`，
  改 `path.join(agentDir(), "state", "agent-handoff", "audit.log")`（`agentDir()` 已尊重 `PI_CODING_AGENT_DIR`）。
- **`inChildProcess`**（P2-5）：不在本批搬 kit（会与 w2 抢 kit 文件），改为 **handoff 侧补齐 env 并集**（6 个），
  并在 `gate.sh` 里做「两处 env 名单逐字一致」的文本对拍。
- **boot INBOX 年龄闸**（§2.6）：`BOOT_INBOX_STALE_MS = 24h`，认领前判 INBOX 的 `mtimeMs`，超龄 ⇒ rename 到
  `boot-consumed/` + `skip("inbox-stale")`。
- **boot inject 回滚**（§2.3）：先尝试让 `inject(...)` 返回 `boolean`（宿主 flush 同步抛 ⇒ false ⇒ 回滚）；
  做不到（宿主 API 拿不到 flush 结果）就**删掉不可达回滚块**并留注释说明，LANE.md 写明选了哪条。
- **timers 坏 JSON**（§2.4）：备份成 `<pid>.json.bad` + 审计 `timers-corrupt`，不再静默返回 []。
- **reload-queue pending**（§2.4）：`session_start` 丢弃 pending 时 `notify(warning)` + 审计 kind `pending-dropped`。
- **`/session-integrity-fork`**（§2.4）：`waitForIdle()` 加有界 race（默认 90 s，env `PI_SESSION_INTEGRITY_WAIT_MS`），
  超时 notify 并放弃本次让位（不 fork、不 throw）。
- **`minBriefChars`**（P2-6）：把长度校验抽成 `assertBriefLength(brief, config)`（extensions 文件内），
  工具路径与 `/handoff-new` 命令通道**都**调它（gate 要求该名字出现 ≥3 次：定义 + 两处调用）。
- **契约门补强**（§2.1）：在 `pi-mailbox/bin/contract-check.mjs` 追加 C20–C24：
  C20 presence 必填集 doc↔code、C21 `core.mjs` 导出名快照（`bin/core-exports.snapshot.txt`）、
  C22 `mcp-stdio-server` 错误码表 ⊇ pi-mcp 已知码、C23 状态文件 schema（`state/auto` 20 字段里已实现者的类型）、
  C24 批合并单点（mailbox/wake 都 import kit 的 `mergeBatch`）。
- **P3 便宜条目**：`bootConsumedRoot` slug 加短哈希（w1，`kit/paths.ts`）、`dropWaiting` 只撤 `cwd === 传入值` 的计时器
  （无 cwd 的 TUI 计时器不连带撤，w1，`units/timer/index.ts`）、`pi-undo` 的 `kind` 保持（注释已说明，不动）。
  `via:"tool"` 与 `dispatch` 审计两条**在现源码里已不存在**（grep 零命中），本批不写代码只核销。
- **版本/README 生成物**：不 bump version；`registry.tsv`/`README.md`/`sessions.md` 只做「描述与用例数」更新，
  `python3 build.py` 重建并 `--check` 无漂移。

## Lane 表

| wave | lane | 边界（只改这些文件） | 任务 | gate |
|---|---|---|---|---|
| 1 | w1 | `pi-auto/src/units/session/settle.ts`、`pi-auto/src/units/timer/{store,index}.ts`、`pi-auto/src/units/boot/index.ts`、`pi-auto/src/policy/reminder.ts`、`pi-auto/src/kit/paths.ts`、`pi-auto/test/**`、`pi-auto/CHANGELOG.md` | pending 悬挂 / watchHandoff 句柄与路径 / timers 坏 JSON / boot INBOX 年龄闸 + inject 回滚 / reminder 注册表 / 三条 P3 | `--lane w1` |
| 1 | w2 | `pi-plugin-kit/**`、`pi-mailbox/src/delivery.ts`、`pi-mailbox/src/gc.ts`、`pi-mailbox/contract.md`、`pi-mailbox/README.md`、`pi-mailbox/test/**`、`pi-auto/src/kit/wake.ts` | S1 批合并单点化 / P2-1 presence 口径 / `.delivering` 放回可观测 / legacy 标注 | `--lane w2` |
| 1 | w3 | `pi-agent-handoff/src/config.ts`、`pi-agent-handoff/extensions/**`、`pi-agent-handoff/test/**`、`pi-session-integrity/src/commands.mjs`、`pi-session-integrity/test/**`、`pi-reload-queue/extensions/**`、`pi-reload-queue/test/**`、各包 `CHANGELOG.md` | inChildProcess env 并集 / minBriefChars 命令通道 / fork 等待有界 / reload pending 提示 | `--lane w3` |
| 2 | w4 | `pi-auto/src/contract.ts`、`pi-mailbox/bin/contract-check.mjs`、`pi-mailbox/bin/core-exports.snapshot.txt`（新）、`registry.tsv`、`README.md`、`sessions.md`、`build.py` | `export *` 收窄 / C20–C24 新门 / 文档与用例数收口 | `--lane w4` |

## 纪律

- 只改自己 lane 的文件；不 `git add/commit`、不 `npm install`、不 bump version、不 `/reload`、不删别人 lane 的用例。
- 每包只跑 `npm test -w <pkg>`（或 `node --test '<pkg>/test/*.test.mjs'`）与自己的 lane gate；新用例必须有**阴性控制**
  （改坏必红 → 还原后绿），写进 LANE.md。
- 不改公开导出名（`mergeBatch` 是新增）；需要新导出时确认 `npx tsc -p tsconfig.json --noEmit` 仍绿。
- 落盘 `.pi/plans/plugin-cooperation-p2-20261209/lanes/<lane>/LANE.md`（≤20 行：改了什么 / 门读数 / 阴性控制 / 残留）。
- 对比/复跑一律套 `timeout -k`。

## 验收（L0）

1. `bash .pi/plans/plugin-cooperation-p2-20261209/gate.sh --lane all` rc=0（skip=0）。
2. `node pi-mailbox/bin/contract-check.mjs` pass ≥ 25 fail=0；`npx tsc -p tsconfig.json --noEmit` rc=0；
   `python3 build.py --check` 无漂移。
3. 包测试全绿：auto / handoff / mailbox / session-integrity / reload-queue / plugin-kit。
4. L0 复核 4 锚点：`git status --porcelain` 只在 lane 边界内、gate rc、新增文件存在、抽样 `read`。
5. `REPORT.md`：改了什么 / 数字 / 残留（含本批明确不做项）。
