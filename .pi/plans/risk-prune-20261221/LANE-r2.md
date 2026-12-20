# LANE r2 —— pi-session-integrity / pi-mailbox / pi-agent-handoff R5

- 状态：3/3 完成（行为等价；未 push、未发版、未改主工作区）
- 分支：`pi-subagents/task-2-8532c66-f9e3-s0-t0`

## 1. pi-session-integrity `createGuard`（R5）

- 状态：完成
- diff：`src/guard.mjs` 576→271 行，只留 env 读取/状态装配/6 个钩子接线；语义段抽为
  `src/guard-roles.mjs`（claimNow/ensureRole/openAsViewer/dropClaim，171 行）与
  `src/guard-scan.mjs`（scan/selfCheck/心跳定时，164 行）；导出面（`createGuard`/`fmtBytes`/`notify`）不变。
- 快照：先补 `test/guard-snapshot.test.mjs`（可记录 core 桩，锁钩子→core 调用序列/`state()`/通知文案；拆分前后均绿）。
- 测试：`node --test pi-session-integrity/test/*.test.mjs` = 74 tests / 74 pass / 0 fail（原 72）；`registry.tsv` 仅改该包用例计数 72→74。
- commit：`2e6a44c`

## 2. pi-mailbox `drainInbox`（R5 + 复用 ledger）

- 状态：完成
- diff：`src/delivery/drain.ts` 内 `drainInbox` 拆为 `claimOne()`（认领+单件过滤）、
  `deliverClaimed()`（投递/异步死信/放回）、`deliverPlan()`（按 planDelivery 结果编排），`drainInbox` 只留卫生+扫描+上下文装配；
  `src/delivery/ledger.ts` 新增 `rememberDelivered()` 统一记账（幂等 id/dedupeKey），drain 复用 load/save/记账。
- 测试：`node --test pi-mailbox/test/*.test.mjs` = 154 tests / 154 pass / 0 fail（未变）。
- commit：`2e238f0`

## 3. pi-agent-handoff `createHandoffProvider`（R5）

- 状态：完成
- diff：`src/provider.ts` 531→367 行，闭包只留 pending 定时器/hub 探活缓存/capability/compose 装配；
  新增 `src/provider-submit.ts`（250 行）：`submitHandoff()` 编排、`postHubWithRetry()` 有限退避重试、
  `clearKeepAliveOnRefusal()` 错误清理；`Symbol.for("pi.handoff.provider")` 与全部导出面仍在 `provider.ts`。
- 测试：`node --test pi-agent-handoff/test/*.test.mjs` = 155 tests / 149 pass / 6 skip / 0 fail（未变）；根/包 tsc 通过。
- commit：`49af098`

## 验证与未决项

- 三包测试：SI 74/74 pass；MB 154/154 pass；HF 155 tests（149 pass + 6 skip，skip 为环境按条件跳过，与基线一致）。
- `bash tools/verify.sh`：rc=0，`SUMMARY pass=14 skip=0 fail=0 mode=fast`。
- 未决项：无阻塞。后续可选：为 `provider-submit.ts#postHubWithRetry` 单独补纯 helper 单测（现有 hub-provider 用例已覆盖 429/5xx 重试语义）。
