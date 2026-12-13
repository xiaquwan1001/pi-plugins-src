# REPORT：peek 语义（打开 ≠ 写者）+ 本仓门禁补齐（2026-12-13）

提交策略：本批改动**只留工作区**（19 改动 + 3 新增，`+630/−116`），未 `git add`/commit/push。
hub 仓本轮**零改动**（改动 15 项全是对方在 agreed 之后的实现）。

## 0. 结果数字

| 项 | 读数 | 命令 |
|---|---|---|
| 本计划门禁 | `SUMMARY lane=all pass=27 fail=0 skip=0`，rc=0（A/B/C/D 四 lane + 3 条阴性控制） | `bash .pi/plans/peek-semantics-20261213/gate.sh all` |
| 仓级门禁 | `SUMMARY pass=9 skip=0 fail=0 mode=fast`，rc=0（含 C29） | `bash tools/verify.sh` |
| 跨仓契约 | `pass=31 fail=0`（C21 导出快照 59 项、C29 marker 形状 9 字段） | `node pi-mailbox/bin/contract-check.mjs` |
| pi-session-integrity 用例 | **59**（44 → 59，+15） | `cd pi-session-integrity && npm test` |
| pi-auto / pi-mailbox 用例 | 170 / 132，均 fail=0 | 同上 |
| docs 行号对拍 | `checked=53 ok=53 fail=0 skipped=6` | `node .pi/plans/.../check-doc-lines.mjs` |
| 协商 | `status: agreed`；三轮 mailbox（q1 → contract → landed），hub 回信 1 封 | `NEGOTIATION.md` |
| npm | `pi-session-integrity@0.6.0` 已发布（2026-12-13 14:28 +0800，`dist-tags.latest=0.6.0`） | `npm-pub view pi-session-integrity version` |

## 1. lane 结果

| lane | 产物 | 验 |
|---|---|---|
| **L1**（worker）本仓门禁 | `tools/boundary-gates.mjs` 加 G2 第 7 根（`session-integrity owners/claims`，roots 6→7）；新增 `pi-mailbox/bin/contract-c29.mjs` + C29（pi-auto `next/*.json` marker 形状 ↔ handoff-watch 冻结契约）；`docs/ownership.md` 全表重排 | gate A 8 PASS、D1/D2 阴性控制必红 |
| **L2**（worker）延迟认领 | `session_start` 只写 `mode:"viewer"` 指针（不抢 owner），首写升 owner；claim `viewer` 态；`session_before_switch` 对「只有 viewer」放行 | gate B 9 PASS、用例 +4 |
| **L3**（researcher）协商件 | `HUB-PROPOSAL.md`（76 行）+ `NEGOTIATION.md`（agreed） | gate C 7 PASS |
| **L4**（reviewer）独立复核 | `OK with notes`：P1 = ownership.md 行号因并发改代码整体过期、门禁只 grep 锚点 ⇒ 已修（见 §3） | 独立重跑 |
| **L5**（worker）真缺口 | ①**活 viewer 可被另一进程首写接管**（hub Q2「发送即接管」的前提，否则双写）；②指针被删/被接管后**重建**（否则 hub 见 no-pointer 必然 spawn） | gate all 0 FAIL、用例 48→56 |
| **L6**（reviewer）第二轮 | `OK with notes`：3 条 P2（self-pid owner 被降 viewer、follower 永久不重建、guard 级 stale 重拿无用例） | 独立重跑 |
| **L7**（worker）P2 收口 | 修 self-pid 降级（保留 mode+token）、follower 退避 4 拍重建（`FOLLOWER_RETRY_BEATS=4` ≈1min）、补 stale 重拿用例、README 改「本仓 0.6.0（未发布，npm latest 0.5.7，实测）」 | 用例 56→59 |

## 2. 最终语义（一句话）

**打开 = `mode:"viewer"`（hub 看得见、不会 spawn 第二个 pi、不算写者）；真正要写才把同一份指针升 `mode:"owner"`；
活 viewer 可被另一进程首写接管（原 viewer ≤15s 降 follower）；活 owner 不可接管。** `CORE_API_VERSION` 保持 3。

## 3. 门禁自证（阴性控制，gate lane D）

1. G2 第 7 根：临时 mini-monorepo 里注入 `session-integrity/owners` 写点 ⇒ `FAIL G2:root:session-integrity 根`。
2. C29：给 `compareShape` 喂多一个 key ⇒ `{"ok":false,"added":["owner"]}`。
3. L2 语义：临时用例断言「session_start 后 owner 必须存在」⇒ 必红（证明「打开不认领」是真的）。
4. **docs 行号门禁**：`check-doc-lines.mjs` 不再是「grep 锚点存在」，而是真读 `path:line` 的 N±3 行并核对标识/注册点关键字 —— 引入时立刻抓到 7 处真漂移（4 处 guard.mjs 行号 + 3 处缺包前缀的裸路径），全部修掉后 53/53。

## 4. 已知遗留（诚实登记，不阻塞）

1. 接管路径非 CAS（read→原子写→回读），两进程几乎同时首写有约 2 个 syscall 的窗口，一拍内收敛，期间双方都可能写 jsonl（README/CHANGELOG 已写）。
2. 真双 pi 进程并发首写的 e2e 未跑（用例用 `process.ppid` 扮演另一进程）。
3. ~~hub 侧「viewer ⇒ 不 spawn / 发送即接管 / `claimed:true`」由对方实现，本仓未验~~ → **对方已验收**（2026-12-13）：`test/peek-mode.mjs` 40 条全绿，七个读接口 spawn 计数 2→2（零 spawn）、`/prompt` spawn+1 且 `claimed:true`、活 owner 与 0.5.x 无 `mode` 指针都走 attach；精确 pin `0.6.0`/`0.10.2`；并把我们的 mkdir 锁接在 spawn 之前（锁在则限时等，等不到回可重试 409）。`NEGOTIATION.md` §闭环（第 5 轮）有逐条读数。
4. ~~`pi-session-integrity@0.6.0` 未发布~~ → **已发布** 2026-12-13 14:28（+0800，registry `time[0.6.0]=2026-12-13T06:28:53Z`），`npm view pi-session-integrity version` = `0.6.0`、`dist-tags.latest` = `0.6.0`（发布前实测仍是 0.5.7）。本机 settings 仍按路径装。

## 4.1 协商闭环（第 4 轮）

hub 回信确认 7 条对齐（`NEGOTIATION.md` 未逐条抄录，摘要）：接管 = spawn + 首写接管 + `claimed:true`；
不缓存 owner pid（写前现读 `readOwner`）；活 owner 仍 `409 session_locked`；`mode` 缺省按 `owner`（0.5.x 指针兼容）；
pin 先留 0.5.7/0.10.2，等 0.6.0 发布后再升；两处 owner 判据统一到同一份 `readOwner` + 同一 mode 翻译。
对方计划目录 `~/pi-hub-suite/pi-hub/.pi/plans/peek-mode-r1/PLAN.md`，落地后回读数（零 spawn 计数 / `detail.viewer` / `claimed`）。

## 5. 待用户决定

- 是否提交（建议按路径分两批：`pi-session-integrity/**` + 台账；`tools/` + `pi-mailbox/bin/` + `docs/ownership.md` + 生成物）。
- ~~是否发布 `pi-session-integrity@0.6.0`~~ → **已发布**（2026-12-13 14:28，tag `pi-session-integrity@0.6.0` 已推 origin+ustc）；已给 hub 发 `peek-semantics-20261213-published` 确认信，请对方把 `^0.5.6` 收到精确 `0.6.0`。
