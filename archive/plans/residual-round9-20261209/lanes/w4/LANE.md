# lane w4 — r1 review 的 P2/P3 收口（F1 门判据 / F2 held 副本重投 / stale-ctx 分流 / 文档）

## 读数（本 lane 自跑，2026-12-09）

| 项 | 读数 |
|---|---|
| `timeout -k 10 420 npm test -w pi-mailbox` | **83 tests / 83 pass / 0 fail / 0 skip**（基线 81 ⇒ +2） |
| `node pi-mailbox/bin/contract-check.mjs` | `SUMMARY pass=27 fail=0` |
| `npx tsc -p tsconfig.json --noEmit` | rc=0 |
| `node scripts/prepublish-scan.mjs` | `block=0 advisory=62 strict=0 => ok` |
| `gate.sh --lane w1` | **rc=0**，`pass=6 fail=0 skip=0` |
| `gate.sh --selftest` | **rc=0**，`pass=5 fail=0` |

## 改了什么（按工单 5 条）

1. **F2**（`src/delivery.ts`）：同批同 `id` 的 hold 副本不再「第一份异步 reject 后被放回」。第一份在飞时副本记进
   `pendingHeld`（本轮不放回），settle 时判：台账有 id ⇒ `duplicate-id` 扣下；`rejectedIds` 命中（本批被拒）⇒
   `deadLetterRejected` + `error.log where:"held-duplicate-rejected"`；都没命中 ⇒ 放回。
2. **P3 stale-ctx**（同处）：异步 reject 先判 `isStaleCtx(error)` ⇒ `onStaleContext()` + `requeueClaimed`
   （件回到 `x.json` 留给新会话，**不死信、不调 `onRejected`**）；其余仍死信。
3. **F1**（`gate.sh` 的 `dead_letter_ok`）：窗口改成「异步 reject 回调起点（`error: unknown) => {`）→ `where:"sendUserMessage-async"`
   之后 600 字」，窗口内必须出现 `deadLetterRejected`、不得出现 `requeueClaimed`（stale-ctx guard 段按花括号配平整段剔除，允许它 requeue）。
4. **P3 文档**：`contract.md` `.rejected` 节按 `index.ts` 原文对齐 notify 文案（含 `（<error>）` 后缀、半角逗号），
   新增「同批同 id 副本一起死信」与「stale-ctx 例外」两条；`CHANGELOG.md` Unreleased 补同一句边界（不写版号）。
5. **P3 门自身**：`gate.sh:74` 的裸 `hasgrep` → `hasgrep_code`；`--selftest` 坏样本改成**真实回退副本**
   （`cp` 现 `delivery.ts` + `sed` 把死信调用换成 `requeueClaimed`，`cmp` 守住 sed 未命中时 skip 而非假绿），原 synthesized 样本已删。

## 阴性控制

- **NC-F2**：reviewer 形状（两文件同 `id` + rejected promise）repro：修前 `drain1 sends=1（200-b.json 回来）/ drain2 sends=1 / TOTAL 2`；
  修后 `drain1 [100-a.json.rejected, 200-b.json.rejected] / drain2 sends=0 / TOTAL 1`。
- **NC-F1**：把 `delivery.ts` 的死信调用真改成 `requeueClaimed` ⇒ `gate.sh --lane w1` **rc=1**
  （`FAIL A:w1 异步 reject 走死信不放回`）+ 3 条用例红；还原（sha256 一致）⇒ rc=0、83/83 绿。

## 待裁定

1. 工单写的 `onStaleContext` 两次调用（`+ requeueClaimed +`）与同步路径（一次）不一致，实现按同步路径**只调一次**。
2. 工单写的「held 副本循环里命中 `rejectedIds`」在原位不可行：hold 循环在 `drainInbox()` 同步返回前跑完，
   而 reject 回调是微任务、之后才执行（原样实现第二轮仍重投）。落地把它抽成 `resolveHeldDuplicate()`，
   在飞的副本延到 settle 时按同样三条（台账 / `rejectedIds` / 放回）判。
