# LANE-p2（P-2：taskboard 离线队列 + notify.deferred + outbox 封存 + waiting 写/撤 + deadline 随 lease 续）

**状态**：完成（gate p2 全绿）｜**基线**：`fa9166d`（P-1 已提交；注意同工作区并发有 P-3/P-5 lane 改动，本 lane 只改下表文件）｜**lane**：P-2（keepalive-align-r2 plugin 侧）
**上游依据**：`/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/{DECISIONS-R2.md,IMPL-PLAN.md}`（Q2/Q4/Q6）+ 本仓 `.pi/plans/keepalive-align-r2/{PLAN.md,LANE-p1.md}`

## 范围（做到什么）

1. **Q2 session 目标默认 `--queue-if-offline`**
   - `pi-taskboard/src/mailbox.mjs`：新增 `QUEUE_IF_OFFLINE_FLAG="--queue-if-offline"`；`sendNotificationMessage`（`targetKind==="session"`）与 `sendReuseDispatch` 默认追加该 flag；`label` 目标不加 flag。
   - 新增 `parseQueuedReceipt(stdout)`：解析 `mailbox-send` 的 `queued id=<id> session=<sid> file=<file>` 回执，映射为 `{queued:true, offline:true, queuedId, queuedSessionId, queuedFile}`；仅 session 目标解析（label 即使 stdout 误打 queued 也不映射）。`sendNotificationMessage`/`sendReuseDispatch` 成功回执带 `{queued:true, offline:true, ...(queuedFile)}`。
2. **`notify.deferred` 冻结事件名 + outbox 封存保留审计**
   - `pi-taskboard/src/core/notify.mjs`：
     - 主路径 `flushNotifications`：`outcome.ok && outcome.queued` ⇒ 记 `notify.deferred`（detail 含 `id/event/target/queued:true/offline:true/deadline/file`），不记 `notify.sent`、不写 outbox 行；`outcome.ok` 且非 queued ⇒ `notify.sent` 并撤 waiting；失败 ⇒ 维持 `notify.failed` + outbox + `notify.queued`（并写 waiting）。
     - `retryOutbox`：重试每拍携带 session flag；queued 成功 ⇒ **封存**行（`next_retry_at = NOTIFY_OUTBOX_SEALED_AT = "9999-12-31T23:59:59.999Z"` 远未来哨兵，`last_error="sealed:deferred"`，行保留审计不删）+ 记 `notify.deferred`（`retried:true`，`deadline=row.deadline`）；`outbox.deferred` 计数新增，`sent` 仅普通在线成功。
     - 到 deadline（或下一次重试超过 deadline）：`session` 目标先做最后一次离线排队尝试（queued ⇒ `notify.deferred` + 封存；未 queued 的不可重试失败 ⇒ `notify.expired` + **封存保留行**，不按 deadline 删行丢件）；`label` 等不可排队目标维持删行 + `notify.expired`。
3. **waiting 联动（P-1 helper）**
   - `notify.queued`（主路径失败入 outbox）/`notify.deferred`（主路径排队成功、outbox 重试排队成功）写 `expectWake(source:"mailbox", ref=message id, deadline=outbox.deadline)`，用 `pi-auto-core` 的 `writeWaitingForSession`；`notify.sent`/`notify.expired` 用 `removeWaitingForSession` 撤（两处同撤由 P-1 helper 保证）。
   - `outbox.deadline` 与任务 lease 同源：`NOTIFY_OUTBOX_DEADLINE_MS = DEFAULT_TTL_SEC * 1000`（30min）；入队时优先取该任务活 lease 的 `expires_at`（`leases` 表）否则 `now + outboxDeadlineMs`。
   - `pi-taskboard/src/core/tx.mjs`：`syncTaskWaiting(env, now, task, db)` 在 lease 有效（doing）时调用新增的 `syncOutboxDeadline`（`notify.mjs` 导出）——只延长不缩短该任务未结 outbox 行 `deadline=lease.expires_at`，并刷新对应 session 的 mailbox waiting 条目 deadline；`runWrite` 在 heartbeat 等返回体无 `task` 时按 `result.id` 从 db 取旧任务并 `decorate`（含 lease），避免改 `tasks-write/claim.mjs`（不在 P-2 写面）。旧 3 参调用签名保留兼容。
4. **P-1 交接项修复（裁定 A，不弱化读剪枝）**
   - `pi-taskboard/test/outbox.test.mjs` 第 3 用例（原 108-145）：`readWaitingEntriesForSession` 三处调用显式传 `now: t0+1000/+2000/+3000`（保留 `t0=2_000_000` 仿真时钟与原有断言语义：claim 写 lease deadline、heartbeat 续期、done 撤 waiting）；并加 `writeFakeMailbox(g)` 隔离通知旁路（Q2 后 session 通知默认排队会写 mailbox waiting，不能混入 taskboard lease 断言；测试不再依赖真实 `mailbox-send`）。
   - `outbox.test.mjs` 第 2 用例（退避→deadline 删行记 `notify.expired`）改用 `notifyLabel:"lane:L1"`，保持「不可排队目标到 deadline 删行 + expired」的原有断言语义；session 目标的到期语义由新文件正控/阴控覆盖。
5. **测试辅助**：`pi-taskboard/test/helpers.mjs` 的 `writeFakeMailbox` 增 `offline`（带 `--queue-if-offline`+`--session-id` 时真实写 `PI_MAILBOX_DIR/pending/<sid>/<id>.json` 并打 `queued ...` 回执 exit 0，否则按 `sendExit` 默认 3 失败）、`sendStdout`、`setOffline`、`setSendStdout`、`pendingFiles(sid)`；默认行为不变。

## 改动文件

| 文件 | 改动 |
|---|---|
| `pi-taskboard/src/mailbox.mjs` | session 目标通知/复用投递默认 `--queue-if-offline`；`parseQueuedReceipt` + queued/offline 映射（仅 session）；label 不排队不映射 |
| `pi-taskboard/src/core/notify.mjs` | `notify.deferred`、outbox 封存哨兵/保留审计、到期 session 最终排队尝试、`notify.expired` 收窄、mailbox waiting 写/撤、`NOTIFY_OUTBOX_DEADLINE_MS` 与 lease 同源、`syncOutboxDeadline` |
| `pi-taskboard/src/core/tx.mjs` | `syncTaskWaiting` 4 参可选 db + 调用 `syncOutboxDeadline`；`runWrite` 对无 `task` 返回体（heartbeat）补取新鲜任务 |
| `pi-taskboard/test/helpers.mjs` | fake mailbox 增离线排队模拟/pendingFiles/setOffline/sendStdout（默认行为不变） |
| `pi-taskboard/test/outbox.test.mjs` | P-1 交接修：3 处读 waiting 传 `now` + fake mailbox 隔离；第 2 用例改 label 目标保持过期删行语义 |
| `pi-taskboard/test/offline-queue.test.mjs`（新） | Q2 正控 + 阴控 7 个用例（见下） |
| `.pi/plans/keepalive-align-r2/LANE-p2.md` | 本报告 |

未改：`pi-taskboard/package.json`（P-5）、其他包/docs/hub 仓；未 commit/tag/push、未 `git add`、未动生产状态。

## 测试（正控 + 阴控）

`node --test pi-taskboard/test/*.test.mjs`：**tests 131 / pass 131 / fail 0**（原 124 含 1 红 → 修后 124 + 新 7 = 131 全绿）。
新文件 `pi-taskboard/test/offline-queue.test.mjs` 用例：
1. 正控：离线 session 目标 done ⇒ args 含 `--queue-if-offline`、pending 单文件（id=message id）、事件 `notify.deferred`（无 `notify.sent`/`notify.failed`/`notify.queued`、outbox 0 行）、waiting `source:"mailbox"`/`ref=message id`/`deadline=outbox.deadline`（`doneNow+30min`）、contract `describeSession.waiting===true && parked===true`。
2. 正控/阴控：label 目标无 `--queue-if-offline`/无 pending；失败入 outbox（`target_kind=label`）；到 deadline 删行 + `notify.expired`（不 deferred）；直测 label 目标 stdout 误打 `queued ...` 不映射，session 目标映射 `{queued:true,offline:true}`。
3. 正控/阴控：outbox 重试排队成功 ⇒ 行封存（`next_retry_at=NOTIFY_OUTBOX_SEALED_AT`、`last_error="sealed:deferred"`、行保留）、`notify.deferred` 且不记 `notify.sent`（`outbox.sent===0, deferred===1`）、同 message id 单 pending 文件、封存后后续拍不再发/不双投。
4. 阴控：到期不得删行丢 session 目标（deadline 最后一拍离线排队成功 ⇒ `notify.deferred` + 封存保留行 + pending 文件；未 queued 仍失败 ⇒ `notify.expired` 但行封存保留审计 + 撤 waiting，不删行）。
5. 阴控：`notify.sent`（outbox 重试在线成功）必须撤 waiting（等待条目 1→0，contract `waiting:false`）。
6. 正控：heartbeat 续 lease 1h ⇒ 未结 outbox 行 `deadline` 与 `source:"mailbox"` waiting deadline 同步变成 `hb.expiresAt`；taskboard lease waiting 同步。
7. 正控：`sendReuseDispatch` 默认带 `--queue-if-offline` 且 `queued ...` 回执映射 `{queued:true,offline:true,queuedFile}`。

## 阴控记录（实际改坏实现 → 测试红 → 恢复；`/tmp/p2-*.bak` + `sha256sum -c` 校验恢复 OK）

1. **M1 = 去掉 `--queue-if-offline`**（`QUEUE_IF_OFFLINE_FLAG` 置空）：`node --test pi-taskboard/test/offline-queue.test.mjs` **红** 5 fail / 2 pass（离线 done、label、重试排队、到期、复用 5 例全红；rc=1）。恢复后 7/7 绿。
2. **M2 = 排队成功误记 `notify.sent`**（`flushNotifications` 的 `outcome.ok && outcome.queued` 短路为 false，queued 落入 `notify.sent` 分支）：**红** 1 fail（用例 1：缺 `notify.deferred` / 误记 `notify.sent`）。恢复后 7/7 绿。
3. **M3 = 到期删行丢 session 目标**（deadline 分支跳过 session 最终排队尝试，走旧 `notify.expired` 删行路径）：**红** 1 fail（用例 4 场景 1：`deferred 0 / expired 1` / 行丢失）。恢复后 7/7 绿。
4. **M4 = `notify.sent`/`notify.expired` 不撤 waiting**（`removeMailboxWaiting` 提前 return）：**红** 2 fail（用例 5：sent 后 waiting 仍 1；用例 4 场景 2：expired 后 waiting 未撤）。恢复后 7/7 绿。

恢复校验：`sha256sum -c /tmp/p2-sha.txt` → `pi-taskboard/src/mailbox.mjs: OK`、`pi-taskboard/src/core/notify.mjs: OK`；恢复后完整 `node --test pi-taskboard/test/*.test.mjs` → 131/131 pass。

## gate

- 命令：`bash .pi/plans/keepalive-align-r2/gate.sh --lane p2`
- **gate 退出码：0**（leg 内 `PASS queue-flag / deferred-event / lane-report / taskboard-test / contract-check / g5`）
- 附：`node tests/contracts/contract-check.mjs` → `SUMMARY pass=34 fail=0`；`node tools/boundary-gates.mjs g5` → `G5 capabilities=27 violations=0`；`node --test pi-taskboard/test/*.test.mjs` → tests 131 / pass 131 / fail 0。

## 待裁定/分歧（记入）

1. **waiting deadline 口径重叠（Q2 vs Q6/P-3）**：本 lane 按派发口径写 `source:"mailbox", ref=message id, deadline=outbox.deadline`（`now/lease + 30min`）；P-3 的 `pi-mailbox --queue-if-offline` 写同一 `(source,ref)` 键、口径为 `queuedAt+7d`。P-1 的 `writeWaitingForSession` 对同 key 是 upsert（后写覆盖），两写方并发时 deadline 以最后写者为准（P-3 排队写发生在 mailbox-send 内、先于 taskboard 读 stdout 后写 waiting，故 taskboard 写会覆盖为 outbox.deadline）。DECISIONS-R2 Q2/Q6 允许「deadline=outbox.deadline 或 queuedAt+7d 之一按 Q6 冻结口径」，但两写方对同一 key 的实际最终值需父会话确认是否要统一（若要 7d，改 `notify.mjs` 的 deferred 写为 `queuedAt+7d` 一行即可，本 lane 未擅自改口径）。
2. **`notify.deferred` 不写 outbox 行**：主路径 queued 成功时直接落 pending（7d GC 窗口），不建 outbox 行；outbox 封存保留仅发生在「已有 outbox 行的重试/到 deadline」路径。若要求所有 deferred 都留 outbox 审计行（持久表），需另裁定（当前以事件 `notify.deferred` + pending 文件为审计）。
3. **并发工作区**：运行时同仓有 P-3（pi-mailbox）与 P-5（package.json/CHANGELOG）未提交改动并行；本 lane `git status` 中非本表文件均为其它 lane 改动，未触碰。gate p2 已通过（contract-check/g5 为当时快照）。

## 接续修订（P-4 同轮裁定：Q6 mailbox waiting deadline = queuedAt + 7d）

**依据**：DECISIONS-R2 Q6（`mailbox` 写方 waiting deadline = `queuedAt+7d`，与 pi-mailbox pending GC 窗口同口径）+ 本仓 PLAN P-4「含 P-2 裁定修订」。修订上文「待裁定/分歧 1」的 waiting deadline 口径重叠。

- `pi-taskboard/src/core/notify.mjs`：
  - 新增 `MAILBOX_PENDING_GC_MS` 常量（`7 * 24 * 60 * 60 * 1000`）；
  - `flushNotifications` 的 queued 成功分支（消息已落 pending）写 waiting `deadline = iso(now + MAILBOX_PENDING_GC_MS)`（事件 detail `deadline` 仍记 outbox.deadline 原义）；
  - `retryOutbox#recordDeferred`（已入 pending）写 waiting `deadline = iso(now + MAILBOX_PENDING_GC_MS)`；outbox 行封存与事件 detail deadline 保留原义（row.deadline 仍 30min）；
  - 主路径失败入 outbox 的 `notify.queued` 分支（尚未真正入 pending）waiting deadline 保持 `queued.deadline`（outbox.deadline）；
  - `syncOutboxDeadline` 只用 `leaseDeadline` 延长 outbox 行，**不再**重写已存在的 mailbox waiting（heartbeat 不得缩短/覆盖 7d pending 窗口；taskboard lease waiting 照旧随 lease 续期）。
- 测试（`offline-queue.test.mjs`）：3 处 deadline 断言改为 queuedAt+7d——用例 1 `waiting.deadline = doneNow+7d`；用例 3 `recordDeferred` 后 waiting deadline=`retryNow+7d` 且封存 outbox 行仍保留 30min；用例 6 heartbeat 后 mailbox waiting 仍 `queuedAt+7d`（outbox 行随 lease 延长、taskboard lease waiting 仍随 lease）。另补 `notify.queued` 保持 outbox.deadline 的断言。
- 复跑：`node --test pi-taskboard/test/*.test.mjs` → tests 147 / pass 147 / fail 0（含新 P-4 用例 16 条）；`contract-check` pass=34 fail=0；`g5` violations=0；`bash .pi/plans/keepalive-align-r2/gate.sh --lane p4` 见 LANE-p4.md（gate 退出码：0）。
