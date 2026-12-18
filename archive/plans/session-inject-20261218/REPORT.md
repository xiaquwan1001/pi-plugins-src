# REPORT —— session-inject-20261218（2026-12-18）

## 结果
- **新包 `pi-session-inject@0.1.0`**（未发布）：纯 `.mjs` + `.d.mts` 零依赖库，8 个导出（`INJECT_API_VERSION=1`、`DELIVER_MODES`、`COMMAND_PREFIX`、`normalizeInjectOptions`、`injectUserMessage`、`tryInjectUserMessage`、`injectCommand`、`isStaleContextError`）；无 `extensions/`、无 `pi.extensions`、不注册 tool/command/event、无盘写/状态/定时器；测试 18/18（含非法选项/空 target/非法命令名/显式 `expandPromptTemplates:false` 必抛等阴性样本）。
- **5 消费方迁移**（逐字保持行为/文案/审计/错误处理）：
  - `pi-auto/extensions/pi-auto.ts`：waker → `injectUserMessage(pi, text, { deliverAs })`
  - `pi-agent-handoff/extensions/pi-agent-handoff.ts`：`/handoff-new` → `injectCommand(pi, "/handoff-new", { deliverAs: "followUp" })`；replacement kickoff → `injectUserMessage(replacementCtx, kickoff, { deliverAs: "steer" })`（不 await + `.catch` 保留）
  - `pi-mailbox/index.ts`：`send` → `injectUserMessage(pi, buildUserContent(...), { deliverAs })`（thenable 返回保留）；`src/delivery.ts` 的 `isStaleCtx` 保留旧导出名、委托 `isStaleContextError`
  - `pi-reload-queue/extensions/pi-reload-queue.ts`：两处命令注入 → `injectCommand(pi, RELOAD_COMMAND)`（try/catch/审计不变）
  - `pi-undo/extensions/undo.ts`：`await injectCommand(pi, SHORTCUT_DELEGATE)`
- **接入元数据**：根 workspaces/lock/tsconfig、5 包 dependencies `"pi-session-inject": "0.1.0"`、catalog（新条目 `kind:"lib"` + 5 消费包 `requires`）、registry.tsv（用例 18）、registration.tsv（97 行）、scripts/ci-matrix.json、docs/capabilities.md、docs/ownership.md（本轮触碰的 5 文件事件行号同步）。
- **门禁**：C14 判据改读 `injectCommand(pi, "/<name>"` 形态（语义等价，改名/删注入阴性仍红）；G5 `message-inject` owners=`pi-session-inject/src/inject.mjs`、legacy 清空；G4 派发判据扩为 `sendUserMessage(`/`injectCommand(`/`injectUserMessage(` 三形态（reviewer P1）；`pi-plugins-ecosystem` 两个 `libs` 精确断言加入 `pi-session-inject`（supervisor 裁定 A）。
- **旧整仓门**：按用户指示 `gate.sh` 的 `a2` 不再跑 `tools/verify.sh`、`s1-verify.sh` 诚实 SKIP（rc=3）；修复 G4 后手工复跑 `tools/verify.sh` 已 **12 PASS / 0 FAIL**（仍未接回 gate，待恢复决定）。

## 验证数字
- `bash .pi/plans/session-inject-20261218/gate.sh` → **pass=6 fail=0 skip=1**（rc=0；S1=SKIP）
- `node tools/boundary-gates.mjs g4` → `dispatchers=2 listed=2 violations=0`
- `node tools/boundary-gates.mjs g5` → `capabilities=11 violations=0`
- `bash tools/verify.sh`（手工复跑）→ **pass=12 fail=0**（rc=0）
- `node pi-mailbox/bin/contract-check.mjs` → pass=33 fail=0
- 测试：pi-session-inject 18/18；pi-auto 194/194；pi-agent-handoff 133 pass/6 skip（139）；pi-mailbox 141/141；pi-reload-queue 25/25；pi-undo-stack 14/14；pi-plugins-ecosystem 21/21；`npm run typecheck` rc=0

## reviewer 结论与处置
- 首轮 reviewer `d3c7e6b9`：**FAIL**（P0=0 P1=1 P2=4）。
  - P1 G4 未同步识别 `injectCommand(`/`injectUserMessage(` → **已修** `tools/boundary-gates.mjs` g4 三形态 + 文案/注释；`g4` 2/2 violations=0、`verify.sh` 12/0。
  - P2 `docs/ownership.md` 行号/文案漂移 → **已修**（§1 触及 5 文件的所有事件行号与 handoff 派发文案），并加入写面。
  - P2 `a2-gates.sh` 未覆盖 G4 → **已修**（加入 `boundary-gates g4`）。
  - P2 五包 README/CHANGELOG 仍提直接 `sendUserMessage` → 记录为后续文档批次（非阻塞，历史描述）。
  - P2 未跟踪 `.pi/plans/project-rules-20261218/` → 兄弟 plan 目录，不随本轮 commit（只 add 本轮 plan 与写面文件）。
  - P2 S1 诚实 SKIP 待恢复 verify → 已记录于 PLAN「临时禁用」。

## 待裁定 / 后续
- `pi-session-registry@0.1.0` 与 `pi-session-inject@0.1.0` 均未发布；消费方精确 pin `0.1.0`，发版批次先发 registry 再发 inject 与消费方。
- `tools/verify.sh` 临时禁用待恢复（复跑已 12/0）。
- 下一批 L1 候选：`pi-hub-client`（hub 端点解析 + HTTP 唯一实现）、`pi-source-gate`（`takeover/allow.json` 判据）；L0 存量：taskboard `atomic-rename`/`duration-parse`、mailbox 契约出口例外评估。
- 五包 README/CHANGELOG 的注入入口描述留待各自下一次版本条目同步。
