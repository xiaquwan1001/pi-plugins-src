# lane r1 — L3 只读复核（2026-12-09 20:5x，HEAD 未 commit，工作树 = w1+w3+L0 改动）

## 结论：**PASS（不阻塞发版）** — P0 0 / P1 0 / P2 3 / P3 4
门与三层阴性控制全部独立复现；产品代码语义与契约一字对齐。3 条 P2 都是「判据判别力 / 文档文件名 / 一处未覆盖路径」，
不影响本次发版正确性，但第 1、2 条建议发版前顺手收（各 1–5 行）。

## 逐项复核读数（全部我自己跑）
| # | 命令 | 读数 |
|---|---|---|
| 1 | `bash …/r9/gate.sh --lane all` | **rc=0**，`SUMMARY pass=26 fail=0 skip=0`；S 段：mailbox **81/81**、kit 23/23、auto 112/112、contract `pass=27 fail=0`、typecheck pass、扫描 `block=0`+self-test pass |
| 1b | `bash …/r9/gate.sh --selftest` | **rc=0**，`SUMMARY pass=5 fail=0` |
| 1c | `plugin-audit-round7/gate.sh --lane all --fast` | rc=0，`pass=72 fail=0 skip=13`（与 w3 自报一致） |
| 1d | `archive-and-design…/gate.sh --lane all --fast` | rc=0，`pass=39 fail=0`（原 fail=2 已消） |
| 1e | `wechat-mailbox-retire…/gate.sh --lane A` | rc=0，`pass=9 fail=0`（A7 改现读后真绿，registry `npm:pi-mailbox@0.8.0` 对得上） |
| 2a | `delivery.ts` reject 分支 `deadLetterRejected→requeueClaimed` | 用例 **3 红**（async-delivery 1 + async-reject-deadletter 2）、`npm test -w pi-mailbox` rc=1；**但 `--lane w1` 仍 rc=0/pass=6**（见 F1）。还原 sha256 一致 ⇒ 81/81 rc=0 |
| 2b | `dedupeLedgerKeyOf` 去掉 `:${sha12(...)}` | `node --test test/duplicate-id.test.mjs` rc=1，**2 红/9**（同 key 不同文 + 旧键形状）。还原 9/9 rc=0 |
| 2c | `settle.ts:242` 的 `idle-cleared` 只留注释 | round7 `--lane w1 --fast` **rc=1** `FAIL A:w1 aborted settle 有审计 只有注释命中`；同文件裸 `grep` 命中 ⇒ 旧口径假绿（w3 结论成立）。还原 rc=0 `pass=20 fail=0 skip=1` |
| 3 | 边界：`git diff --name-only` 12 项 + 1 未跟踪测试 | ⊆ 计划边界，**无** registry/package.json/其它产品代码；唯一偏差 `pi-mailbox/src/attachments.ts`（见 F6）。三次改坏后 `git diff --stat` 恒为 12 files/219+ |
| 4 | `grep -rn "收敛成单根\|待 hub 显式 export" pi-mailbox/` | **0 命中**（rc=1）；`contract.md` 的 `.rejected` 节 / 台账键 / `error.log` `file`+`message` 与 `delivery.ts`/`gc.ts`/`index.ts` 实现逐项对得上（`GARBAGE_AGE_MS`=7d、`x.json.rejected`、`sha12`=sha256 前 12 位、每文件一次回调） |

## Findings
| 级别 | 位置 | 问题（证据） | 最小修法 |
|---|---|---|---|
| P2 | `.pi/plans/residual-round9-20261209/gate.sh:41-49` | `dead_letter_ok` 只查 `where:"sendUserMessage-async"` **之后** 400 字；真实回退发生在它**之前**（`deadLetterRejected` 那行）。实证：2a 改坏后 A 判据 rc=0/pass=6，只有用例红。selftest 的坏样本是把 `requeueClaimed` 塞在锚点之后，属合成样本，证明不了对真实回退有判别力 | 窗口改为「reject 分支起点 → `where:` 之后 600 字」（如从 `error:\s*unknown\)\s*=>\s*\{` 起算）并断言 `deadLetterRejected` 在、`requeueClaimed` 不在 |
| P2 | `pi-mailbox/src/delivery.ts:587-603` | 同批同 `id` 的 held 副本在合并批 reject 后走「第一份没投成 ⇒ 放回」，于是同一段正文**再发一次**。repro（2 文件同 id + rejected promise）实测 `drain1 sends=1 → 100-a.json.rejected / 200-b.json`，`drain2 sends2=1`，**总计 2 次 send** —— 与「reject ⇒ 可能已入队 ⇒ 绝不重投」的裁定自相矛盾 | reject 时把该批 `id` 记进 `rejectedIds`，held 循环见命中就死信而非放回；或在契约 `.rejected` 节写明此例外 |
| P2 | `lanes/w1/`、`lanes/w3/` | 只有 `LANE.md`，**缺 `FINDINGS.md`**（PLAN 验收锚点 3 要求 `lanes/{w1,w2,w3}/{LANE,FINDINGS}.md` 齐）。读数其实都在 w1 §⑥、w3 §⑥⑦⑧ 里 | 复制/落两个 FINDINGS.md，或把锚点 3 改成「LANE.md 含读数段」 |
| P3 | `delivery.ts:522-535` vs `545-551` | 同一类错（`isStaleCtx`）两路处理相反：同步抛 ⇒ `onStaleContext()`+放回（件还能给新会话），异步 reject ⇒ 死信（件丢）。宿主装了 1.8.0，`SendUserMessageHandler` 返回 `void`（types.d.ts:1626-1629）⇒ 此分支目前不可达，故不阻塞 | 异步 reject 里先判 `isStaleCtx(error)` ⇒ `onStaleContext()`+`requeueClaimed`，其余仍死信 |
| P3 | `pi-mailbox/contract.md:248` | 引用 notify 文案与实现不一致：实现含 `（${String(error)}）` 后缀（`index.ts:181`），契约/CHANGELOG 只写 `<file>`；且契约里参数间是全角逗号 `"<file>"， "error"` | 按 `index.ts` 原文同步一行 |
| P3 | `pi-mailbox/src/attachments.ts:44-49`（+ contract §2.8） | 双根口径改动（h1 §3 裁定）落在 w1 未列的文件上；仅注释/文档，行为零变化，但 PLAN 文件互斥表里没有它 | L0 在 PLAN lane 表补一行「attachments.ts 注释归 L0」，或登记为计划外文档改动 |
| P3 | `gate.sh:74` | 本轮新门 `hasgrep "A:w1 用例覆盖异步 reject" 'sendUserMessage-async\|rejected' pi-mailbox/test` 仍是裸 `hasgrep`，首行命中是注释——与本轮 w3「符号判据用 `hasgrep_code`」口径不一致（当前另有真代码命中，未造成假绿） | 改 `hasgrep_code` |

**不算问题（确认）**：`registry.tsv` 用例数仍是 77（实测 81）、`pi-mailbox/package.json` 0.8.0、CHANGELOG `## Unreleased` 未定版号、`contract.md` EOF 无换行 —— 均按 PLAN 归 L0 收口。

## L0 发版前必须做
1. `registry.tsv` pi-mailbox 用例数 77 → **81**；`pi-mailbox` 0.8.1 + CHANGELOG `## Unreleased` 定版；重跑 `--lane all` 一次（改 registry 会动 wechat A7 与洁净扫描面）。
2. F1（gate 判别力）与 F2（held 副本重投）各约 1–5 行，建议本批顺手修；F2 若选择「不改代码」，必须在契约 `.rejected` 节写明这条例外。
3. 补 `lanes/{w1,w3}/FINDINGS.md`（或改 PLAN 锚点 3），再补 REPORT。
4. 口径登记：双根=永久形态（已落地）；残留 2 依 w2 结论**结案**（我抽查确认 `pi-auto/src` 无 `writeMessage`/`mailboxRoot`，`【pi-auto 轻推】` 仅 `idle.ts` 进程内 wake）。
