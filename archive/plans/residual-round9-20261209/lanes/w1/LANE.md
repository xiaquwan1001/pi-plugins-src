# lane w1 — pi-mailbox 投递语义：异步 reject 死信 + 幂等台账键带指纹

## ① 边界（文件互斥）
- 可写：`pi-mailbox/src/delivery.ts`、`pi-mailbox/index.ts`（只为接 `onRejected`）、`pi-mailbox/contract.md`、
  `pi-mailbox/CHANGELOG.md`、`pi-mailbox/test/**`。
- **不可写**：`registry.tsv`（用例计数由 L0 收口）、`pi-mailbox/package.json`（版本由 L0 bump）、
  `pi-mailbox/bin/mailbox-send`、任何其它包/计划目录。不 commit、不 `/reload`、不发 npm。

## ② 已定决策（不得重新讨论）
1. **异步 reject 不再放回队列**（残留 3 / 调查报告 C5）。现状：`drainInbox()` 的 `isThenable` 分支在
   reject 时 `requeueClaimed()` ⇒ 若宿主「已入队后又 reject」就必然重投。改为：
   - 新增模块内 `deadLetterRejected(inboxDir, claimed, name, error)`：把认领名改名为 `<name>.json.rejected`
     （改不动就 `rmSync(force)`，与 `dropClaimed` 同取向），**不放回**。
   - `DrainDeps` 新增可选 `onRejected?: (file: string, error: unknown) => void`；扩展 `index.ts` 接上
     `pi.ui?.notify?.("信箱投递失败，已留证 .rejected：<file>", "error")`（没有 ui 就只靠日志）。
   - `logs/error.log` 仍写 `where:"sendUserMessage-async"`，再加 `file`、`message`（错误文本），**不写正文**。
   - `src/gc.ts` 的保留期清理要认 `.rejected`（与 `.bad`/`.expired` 同档；若 gc 是显式后缀白名单就补进去）。
2. **`dedupeLedgerKeyOf()` 的键改为 `pi-auto:<dedupeKey>:<sha12(text)>`**（w6 §5.1）。理由：旧键只含 key，
   同 cwd 的第二个 `timer:` 唤醒（正文不同、10 分钟内）会被误扣；加指纹后只压逐字重复，
   16s 双投那份（正文逐字相同）仍然被扣。`contract.md` §2「读方语义」第 9 条的 `dedupeKey` 行与
   CHANGELOG **必须同步改写**（写清键形状与「只压逐字重复」）。
3. `contractVersion` 不变（仍是 1）；`writeMessage()` 契约不改。

## ③ 任务清单
1. 改 `src/delivery.ts`：`DrainDeps.onRejected`、异步 reject 分支只死信（删掉那条 `requeueClaimed`）、
   合并批同样适用（`consumed` 是数组 ⇒ 每个文件都死信，`onRejected` 每文件一次或一次带数组，二选一写清）。
2. 改 `src/gc.ts` 后缀清理（若需要）。
3. 改 `index.ts` 装配 `onRejected`。
4. `contract.md`：§6 日志字段表加 `.rejected`（保留期、谁改名、为什么不放回）；§2 第 9 条改键形状。
5. `CHANGELOG.md`：`Unreleased`（或 0.8.1 段）写 Changed（死信语义 + 键形状），不写版本号由 L0 定。
6. 用例（`test/`）：
   - 假宿主 `send` 返回 rejected promise ⇒ 下一次 drain **不再注入同一件**；文件变 `.json.rejected`；
     `error.log` 有 `sendUserMessage-async` + `file`；`onRejected` 收到 `(file, error)`。
   - 假宿主返回 rejected promise 但实际已入队（模拟）⇒ 断言只有 1 次 `send` 调用（关键：不重投）。
   - 同 `pi-auto` `dedupeKey`、**正文不同**、两次轮询 ⇒ 两条都投（旧键会扣，这是新用例的判别力）；
     正文相同 ⇒ 第二条 `duplicate-key`（回归）。
   - `.rejected` 的 gc 保留期清理（若新增）。

## ④ 验收（自己跑，读数写进本文件）
```
timeout -k 10 420 npm test -w pi-mailbox
node pi-mailbox/bin/contract-check.mjs          # 期望 pass=27 fail=0
npx tsc -p tsconfig.json --noEmit               # rc=0
node scripts/prepublish-scan.mjs                # block=0
bash .pi/plans/residual-round9-20261209/gate.sh --lane w1
```
阴性控制（必做，各写一行读数）：
- 把异步分支改回 `requeueClaimed` ⇒ 新用例红（至少 1 条）；
- `dedupeLedgerKeyOf` 去掉 `sha12` ⇒ 「正文不同两条都投」用例红。
还原后全绿。

## ⑤ 交付
- 本文件追加「读数 / 改动文件 / 阴性控制 / 待裁定」段（≤40 行）。
- 回报给 L0 ≤20 行：结论一行 + 用例数 + gate 退出码 + 待裁定分歧。不要贴 diff。

## ⑥ 读数 / 改动文件 / 阴性控制（lane w1 自跑，2026-12-09）

| 项 | 读数 |
|---|---|
| `timeout -k 10 420 npm test -w pi-mailbox` | **81 tests / 81 pass / 0 fail / 0 skip**（基线 77 ⇒ +4） |
| `node pi-mailbox/bin/contract-check.mjs` | `SUMMARY pass=27 fail=0` |
| `npx tsc -p tsconfig.json --noEmit` | rc=0 |
| `node scripts/prepublish-scan.mjs` | `SUMMARY block=0 advisory=60 … ok` |
| `bash .pi/plans/residual-round9-20261209/gate.sh --lane w1` | **rc=0**，`SUMMARY pass=6 fail=0 skip=0` |
| 附加 `gate.sh --selftest` | rc=0，`SUMMARY pass=5 fail=0`（死信判据对坏样本必红） |

**做了什么**（按工单 ③，无额外语义）：① `src/delivery.ts` 新增 `deadLetterRejected()`（认领名 → `<name>.rejected`，
改不动 `rmSync(force)`）、删掉异步 reject 分支的 `requeueClaimed`、`DrainDeps.onRejected?: (file, error) => void`
（每件一次，合并批每文件各一次）、`error.log` 一行 `where:"sendUserMessage-async"` + `file` + `message`（不写正文；
同步抛错路径仍放回、未改）；② `dedupeLedgerKeyOf()` → `pi-auto:<key>:<sha12(text)>`（单批内同 key 去重仍按原键）；
③ `src/gc.ts` 证据后缀正则加 `rejected`（同 `GARBAGE_AGE_MS`）；④ `index.ts` 装配 `onRejected` → `ctx.ui.notify`；
⑤ `contract.md`（§2 语义 9 键形状与「只压逐字重复」、§6 `error.log` 字段 + 新「`.rejected` 死信」节 + `duplicate-key`
行、§2 语义 7 保留期清单、§7 追加一行）；⑥ `CHANGELOG.md` 新增 `## Unreleased`（版本号留给 L0）。

**新/改用例**：`test/async-reject-deadletter.test.mjs`（新 3 条：直连 `drainInbox` 的 `onRejected(file,error)` + 第二次
drain 不再 send；合并批每文件一个 `.rejected`；`.rejected` gc 保留期）；`test/duplicate-id.test.mjs`（+1 条「同 key 不同文
两条都投 / 逐字相同仍 duplicate-key」，已有键断言改新形状）；`test/async-delivery.test.mjs`（reject 用例改写为死信 +
`file`/`message`/UI 通知断言）。

**改动文件**：`pi-mailbox/src/delivery.ts`、`pi-mailbox/src/gc.ts`、`pi-mailbox/index.ts`、`pi-mailbox/contract.md`、
`pi-mailbox/CHANGELOG.md`、`pi-mailbox/test/async-reject-deadletter.test.mjs`（新）、`pi-mailbox/test/async-delivery.test.mjs`、
`pi-mailbox/test/duplicate-id.test.mjs`（全部 `/home/xuqianhui/pi-plugins/` 下）。未 commit / 未 bump / 未 `/reload`。

**阴性控制**（改坏必红 → 还原必绿，各一行读数）：
- NC1 `deadLetterRejected(...)` 改回 `requeueClaimed(...)` ⇒ `node --test test/async-reject-deadletter.test.mjs
  test/async-delivery.test.mjs` = **3 红 / 4 绿**（reject 用例、死信直连、合并批死信）；还原 ⇒ 7/7 绿。
- NC2 `dedupeLedgerKeyOf` 去掉 `:${sha12(...)}` ⇒ `node --test test/duplicate-id.test.mjs` = **2 红 / 7 绿**
  （新「同 key 不同文」条 + 旧跨批 `duplicate-key` 键形状断言）；还原 ⇒ 81/81 绿、`--lane w1` rc=0。
- NC3（顺手）注释里写 `where:"sendUserMessage-async"` 字面量（先于代码落进判据 400 字窗口）⇒ `--selftest`
  **FAIL T:死信判据对坏样本必红**；改成 `where` 为 `sendUserMessage-async`（不带引号）⇒ selftest rc=0。

**待 L0 裁定**：① `ExtensionAPI` 无 `ui`（只有 `ctx.ui`），工单写的 `pi.ui?.notify?.()` 不能过 typecheck，实现用
`state.ctx?.ui.notify()`（语义不变：无 UI/ctx 已拆时只靠日志）。② 死信名取 `<name>.rejected`（`x.json.rejected`），
工单 ② 文字写作 `<name>.json.rejected`；按 `.dropped/.expired/.stale` 同族形状实现。③ 异步失败行字段用 `message`
（不再写 `error`），同步失败行仍是 `error`。
