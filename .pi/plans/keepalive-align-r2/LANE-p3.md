# LANE-p3（P-3：pi-mailbox 离线排队 waiting 写/撤 + 依赖方向）

**状态**：完成（gate p3 全绿）｜**基线**：`34129f7`（P-1 已提交，core 0.4.0 本地未发布，waiting 双轨 by-session 已实现）｜**lane**：P-3（keepalive-align-r2 plugin 侧）
**上游依据**：`/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/{DECISIONS-R2.md,IMPL-PLAN.md}`（Q6 + §3 P-3）+ 本仓 `.pi/plans/keepalive-align-r2/{PLAN.md,expected-paths.txt}`

## 1. 依赖方向结论（Q6 / IMPL-PLAN P-3 的定案）

**定案 = IMPL-PLAN P-3 主路径：`pi-mailbox` → `pi-auto-core`（waiting helper），g5 = 0。**

- 写法：`pi-mailbox/package.json` 新增 `"dependencies": { "pi-auto-core": "^0.4.0" }`（未 bump 版本：`registry.tsv` 不在本 lane 写面，C25 要求 package.json 版本与 registry npm 段一致 ⇒ 保持 `0.14.0`，发版由父会话收口）。
- 引用面：`pi-auto-core/contract` 的 `writeWaitingForSession` / `readWaitingEntriesForSession` / `removeWaitingForSession`（**不** import 别的插件的实现，不自己拼 `autoRoot`、不抄 waiting 信封格式）。
- 分层依据（`docs/capabilities.md`）：「插件之间不 import 对方实现，只 import toolkit（`pi-plugin-kit` 以及建成后的 L1 工具包）」——`pi-auto-core` 是已建成的 L1 共享库（仅依赖 L0 `pi-plugin-kit`），`pi-taskboard` 已是同向消费者；`pi-mailbox`（L2 插件 + 发布面 CLI）→ L1 库符合分层，无环（core 不依赖 mailbox）。
- `boundary-gates g5` 不禁该依赖：g5 判「能力实现体」，mailbox 里只是薄**调用**（没有 `waiting-owner` / `auto-root` / `isOwnWaitingEntry` 等实现体）；`g5` 实跑 `capabilities=27 violations=0`。`g2`（状态根唯一写方）也不红：mailbox 源码无 `state/auto` / `PI_AUTO_AGENT_STATE` 字面量（根解析留给 pi-auto-core 的 `autoRoot`），实跑 `G2 roots=9 violations=0`。
- 因此**不启用**备选（P-2 taskboard 代写）：不需要双写路径。
- 注释/README：README 不在本 lane 文件边界，依赖方向与 waiting 联动写进代码头注释（`src/delivery/pending.ts`、`bin/mailbox-send`、`index.ts`、`src/gc.ts`）；README 补段留给 P-6。
- 一处常量的说明：`bin/mailbox-send` 是**发布面 CLI**（装进 `node_modules` 后 Node 拒剥 `.ts`，见 `test/npm-install.test.mjs`），所以不能 import `src/gc.ts` / `src/delivery/pending.ts`；`PENDING_WAITING_TTL_MS = 7 * 86_400_000` 与 `src/gc.ts#GARBAGE_AGE_MS` 同值，两处互相注释并由 `test/waiting-queue.test.mjs` 锁定 `deadline - since === 7d`。

## 2. 改动文件（均在文件边界内）

| 文件 | 改动 |
|---|---|
| `pi-mailbox/bin/mailbox-send` | import `writeWaitingForSession`（`pi-auto-core/contract`）；`queueOffline` 在 pending 落盘**成功之后**写 by-session waiting `{source:"mailbox", ref:<id>, since:now, deadline:now+7d}`（目标离线也写得进；写 waiting 失败只落 stderr、不回退 exit 0）；头注释 + `--help` 补 waiting 口径与依赖方向 |
| `pi-mailbox/src/delivery/pending.ts` | 新增私有 `clearPendingWaiting(sessionId, id, {now, expiredOnly})`（按 `(source:"mailbox", ref:id)` 撤；`expiredOnly` 用 core `readWaitingEntriesForSession` 判「仍有效则不撤」）；`drainPendingForSession` 认领成功（rename / EXDEV 分支）后撤；命中 `delivered-ids` 台账被重复丢弃时也撤（件已消耗，不留死等待条目）；`collectPendingGarbage` 7 天清 pending 时按载荷 `id`（坏件退回文件名）同步清**已失效**的 waiting；头注释写 waiting 联动 + 依赖方向 + 「根是两个根」 |
| `pi-mailbox/index.ts` | 仅注释：`drain()` 的 C2 注释点明 pending 认领同时撤 waiting；头注释加等待箱一行（无行为改动） |
| `pi-mailbox/src/gc.ts` | 仅注释：`GARBAGE_AGE_MS` 注明与 `PENDING_WAITING_TTL_MS`（mailbox-send）同值 |
| `pi-mailbox/package.json` | dependencies 加 `"pi-auto-core": "^0.4.0"`（版本保持 0.14.0，见 §1） |
| `pi-mailbox/test/waiting-queue.test.mjs`（新） | 6 个用例（见 §3） |
| `pi-mailbox/test/offline-queue.test.mjs` | 仅测试卫生：`PI_AUTO_AGENT_STATE` 也指到临时目录（in-process drain/GC 不再读生产 `state/auto`）；断言零改动 |
| `.pi/plans/keepalive-align-r2/LANE-p3.md` | 本报告 |

未改：`root package-lock.json`、其他包 / docs / README、`registry.tsv`、生产状态；未 commit/tag/push、未 `git add`。

## 3. 测试（正控 + 阴控）

`node --test pi-mailbox/test/*.test.mjs`：**tests 154 / pass 154 / fail 0**（原 148 + 新 6）。
新文件 `pi-mailbox/test/waiting-queue.test.mjs` 用例：

1. **正控** `--queue-if-offline` 排队成功 ⇒ by-session waiting 落盘（`contractVersion:3` / `sessionId` / `entries.length 1` / `source:"mailbox"` / `ref:id` / `since == pending.ts` / `deadline - since == 7d`）；目标离线（无名册）不投影 pid 信封（`waiting/` 只有 `by-session`）；同 id 重排幂等（pending 单文件、by-session 单文件、`entries.length 1`、deadline 刷新）；另一 id 同文件追加第二条。
2. **阴控** 排队失败不写 waiting：`pending/<sid>` 被普通文件占住 ⇒ CLI exit 4 + stderr「离线排队写入失败」+ waiting 文件不存在。
3. **正控** `drainPendingForSession` 认领成功 ⇒ 按 ref 撤 waiting（pending 清空、inbox 1 件、`other-ref` 条目保留不动）。
4. **阴控** 认领失败不撤 waiting：inbox 目录 `chmod 0o555` ⇒ `moved=0`、pending 件仍在、waiting 条目仍在；放开权限后同一路径认领成功并撤掉。
5. **正控+阴控** GC：8 天 pending ×2（一份 waiting 已过期、一份 waiting 被续到未来 deadline）+ 新鲜 pending/waiting ⇒ `removedFiles=2`、新鲜 pending 保留、waiting 只剩 `fresh` 与 `old-refreshed`（**已失效的清、仍有效的绝不误清**）。
6. **正控** 命中 `delivered-ids` 台账：重复件不认领（`moved=0`、inbox 空）、pending 文件被扣下、对应 waiting 条目同步撤（不留 7 天死等待条目）。

## 4. 阴控记录（真实改坏实现 → 测试红 → 恢复；sha256 校验）

备份：`cp pi-mailbox/bin/mailbox-send /tmp/p3-mailbox-send.bak`、`cp pi-mailbox/src/delivery/pending.ts /tmp/p3-pending.ts.bak`；
原 sha256：`cd4541573ce8d8c77923d3224b1787552c0fa1ed06e01c61693e1b6c07b6b569`（bin）、`85fca899370ec6427221b0f6f87dccfba3c1c52eef7c891ad4a02946d26c111f`（pending.ts）。
每次变异后 `cp` 回原文件并核对 sha256 = 原值（5 条全部 `OK`），复跑 154/154 绿。

| # | 变异 | 结果 |
|---|---|---|
| M1 | `bin/mailbox-send`：删掉 `queueOffline` 里的 `writeWaitingForSession(...)`（换成 `const waitingOk = true;`） | 红：fail 2（用例 1、4）exit 1 |
| M2 | `pending.ts`：把 `clearPendingWaiting(sid, id)` 提到 `rename` 之前（认领前就撤） | 红：fail 1（用例 4「认领失败不撤 waiting」）exit 1 |
| M3 | `pending.ts`：GC 调用去掉 `expiredOnly: true` | 红：fail 1（用例 5，误清未过期 waiting）exit 1 |
| M4 | `pending.ts`：删掉重复丢弃分支里的 `clearPendingWaiting` | 红：fail 1（用例 6）exit 1 |
| M5 | `pending.ts`：GC 不同步清 waiting（注释掉调用） | 红：fail 1（用例 5，已失效条目残留）exit 1 |

## 5. gate

- 命令：`bash .pi/plans/keepalive-align-r2/gate.sh --lane p3`
- **gate 退出码：0**（leg 内 `PASS waiting-write / lane-report / mailbox-test（tests 154 pass 154 fail 0）/ contract-check（SUMMARY pass=34 fail=0）/ g5（G5 capabilities=27 violations=0）`）
- 附跑（不在 p3 leg 但相关）：`node tools/boundary-gates.mjs g2` → `G2 roots=9 violations=0`；`npx tsc --noEmit -p pi-mailbox/tsconfig.json` → rc=0。

## 6. 待裁定 / 交接

1. **`pi-mailbox` 未 bump 版本**（保持 `0.14.0`）：新依赖 `pi-auto-core ^0.4.0` 尚未发布（P-1 本地 0.4.0）；`registry.tsv` 不在本 lane 写面，C25 要求 package.json 版本 == registry npm 段 ⇒ 版本与 registry 行由父会话在发版 lane 收口（core 0.4.0 先发，再发 pi-mailbox 新 minor）。
2. **`docs/ownership.md` / `g2` 名册**：`pi-mailbox` 现在经 pi-auto-core helper 写 `state/auto` 的 `waiting/by-session/**`（与 `pi-taskboard` 同类，未触发 g2 的 marker 判据）。文档口径（把 pi-mailbox 登记为 state/auto 读者/经 core 写 waiting）留给 P-6 文档 lane。
3. **`pi-mailbox/README.md` 未改**（不在本 lane 文件边界）：依赖方向 / waiting 联动已写在代码头注释；README 补段交 P-6。
4. **重复丢弃也撤 waiting** 是本 lane 对 Q6「按 ref 撤」的落地判断：命中 `delivered-ids` 台账的件不会投递，若保留 waiting 会让会话白等 7 天；若父会话要求严格只按「成功认领」撤，改 `pending.ts` 一处 + 用例 6。
5. 未做（需授权/后续 lane）：跨仓受控演练 D-1（未授权）、P-4 pump、P-6 文档、发版/push。
