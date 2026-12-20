# LANE-p1（P-1：pi-auto-core waiting 双轨 / null-deadline 30min / prune / 词表）

**状态**：完成（gate p1 全绿）｜**基线**：`65b874e`｜**lane**：P-1（keepalive-align-r2 plugin 侧）
**上游依据**：`/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/{DECISIONS-R2.md,IMPL-PLAN.md}`（Q1/Q4/Q6）+ 本仓 `.pi/plans/keepalive-align-r2/PLAN.md`

## 范围（做到什么）

1. **Q1 waiting 双轨 additive**
   - 新增 `<autoRoot>/waiting/by-session/<sessionId>.json` 信封 `{contractVersion:3, sessionId, entries:[{source,ref,since,deadline}]}`（离线/跨进程等待真源）；保留 `waiting/<pid>.json` 在线投影（身份仍 `pid+procStart+sessionId`）。
   - `writeWaitingForSession` **始终**写 by-session（离线无在线 pid 也成功）；`resolveSessionPid` 能解析到在线 pid 时同时投影写 `waiting/<pid>.json`。
   - `removeWaitingForSession` by-session 与 pid 投影**两处同撤**（任一命中即 true；空 by-session 信封留给 `pruneWaiting` 收）。
   - `readWaitingEntriesForSession(pid, sessionId, {..., now})` 合并 by-session + 在线 pid 文件，按 `(source,ref)` 去重取**更晚**有效 deadline（相等待再比 `since`）；pid 失效/离线/`pid` 无效时 pid 投影自动被忽略，by-session 仍可见；读时剪掉过期条目（`now` 缺省 `Date.now()`）。
   - 坏 JSON / 缺 `source` / 缺 `ref` / 未知 source / sessionId 不符一律丢弃（fail-open，不抛）。
   - `describeSession` 输出字段完全不变（v3 键字面相同），仅把 `now` 透给读路径（同一观察时刻），读路径因此能看到只有 by-session 的条目。
   - 旧调用签名向后兼容：`readWaitingEntriesForSession(pid, sid)` 2 参、`writeWaitingEntry(entry, opts)`、`removeWaitingEntries(sel, opts)`、`writeWaitingForSession(sid, entry, opts)`、`removeWaitingForSession(sid, sel, opts)`。
2. **Q4 过期/GC**
   - `validExpectWake(entries, now)`：`deadline=null` 用 `since + WAITING_GRACE_MS` 判失效；导出 `WAITING_GRACE_MS = 30*60*1000`（与 hub 同口径，测试锁定默认）。
   - 新增导出 `pruneWaiting(root, {now})`（`root` = autoRoot，即 `waitingRoot()`）：清死信封（坏 JSON / pid 不匹配 / procStart 不匹配）、过期条目、空（或剪完为空）by-session 文件；有效/未过期条目保留；返回 `{removedFiles, prunedEntries}`。
   - `since` 语义在契约 JSDoc 写明（最近一次同 source+ref 登记/刷新时间，等待窗口从它起算）；本轮不加 `lastWrite` 字段（v3 形状不变）。
3. **Q6 词表**：`WAITING_SOURCES = ["mailbox","taskboard"]`；`subagent` 不再被接受（`normalizeEntry` 拒绝 ⇒ 写 false、读丢弃）也不再产出。
4. **版本**：`pi-auto-core/package.json` version `0.3.0 → 0.4.0`（未改依赖范围、未改其他字段）。
5. **导出/类型同步**：`src/waiting.mjs` → `contract.mjs` → `index.mjs` → `contract.d.mts` / `index.d.mts`；`pi-auto-unattended/contract` 出口同步转出新增导出。

## 改动文件

| 文件 | 改动 |
|---|---|
| `pi-auto-core/src/waiting.mjs` | 双轨读写（by-session 信封 + pid 投影）、合并去重、读剪枝、`WAITING_GRACE_MS`、`pruneWaiting`、词表收窄、`normalizeEntry` 要求 ref |
| `pi-auto-core/contract.mjs` | `describeSession` 读路径透传 `now`；JSDoc 更新（since/deadline=null 30min/by-session）；转出新增导出（`WAITING_GRACE_MS`/`pruneWaiting`/`readWaitingBySessionEnvelope`/`waitingBySessionPath`…） |
| `pi-auto-core/index.mjs` | 转出新增导出 |
| `pi-auto-core/index.d.mts` / `contract.d.mts` | `ExpectWakeEntry.source` 收窄为 `"mailbox"\|"taskboard"`、`ref` 必填；新增 `WaitingBySessionEnvelope`/`PruneWaitingStats`/新函数声明；`removeWaitingForSession` 声明补齐 |
| `pi-auto-core/package.json` | version → `0.4.0` |
| `pi-auto-core/test/waiting-dual-track.test.mjs`（新） | 10 个用例（见下） |
| `pi-auto/src/contract.mjs` | 仅转出新增导出（**定位说明**：包名 `pi-auto-unattended` 在仓内目录是 `pi-auto/`，其 `./contract` 出口 = `pi-auto/src/contract.mjs`；`pi-auto-unattended/src/contract.mjs` 路径不存在） |
| `registry.tsv`（父会话授权，仅 1 处） | 第 75 行 `pi-auto-core` install 列加 `（本地 0.4.0 未发布）` 标记（C25 版本一致；未把 npm 段改成 0.4.0） |
| `.pi/plans/keepalive-align-r2/LANE-p1.md` | 本报告 |

未改：`pi-auto-core/README.md`（P-6）、taskboard/mailbox/handoff/docs、hub 仓（未碰）；未 commit/tag/push、未 `git add`、未写生产状态。

## 测试（正控 + 阴控）

`node --test pi-auto-core/test/*.test.mjs`：**tests 22 / pass 22 / fail 0**（原 12 + 新 10）。
新文件 `pi-auto-core/test/waiting-dual-track.test.mjs` 用例：
1. Q1 离线无在线 pid 写 by-session 成功（信封字段/deadline/无 pid 投影/读可见）——正控
2. Q1 在线双写（by-session + `waiting/<pid>.json`，投影带 pid+procStart+sessionId）——正控
3. Q1 撤销双删 + 阴控「只删 by-session 残留 pid 投影仍被读到 1 条 ⇒ 必须两处同撤」——正控+阴控
4. Q1 合并去重取更晚 deadline（pid 更晚 / by-session 更晚两方向；异 ref/异 source 不去重）——正控
5. Q4 null-deadline：31min 失效 / 10min 有效 / 未来 deadline 有效 / 过期 deadline 失效；`WAITING_GRACE_MS===30min`——正控+阴控
6. Q4 读时剪枝：过期与 null-deadline 31min 被剪、10min 与未来保留；pid procStart 不匹配（死/复用 pid）时 pid 投影被忽略、by-session 仍可见——正控+阴控
7. Q1/Q4 `describeSession` 删掉 pid 投影只剩 by-session 仍输出 `waiting/parked/reasons/nextWakeAt`，且键集与 v3 完全一致（输出字段不变）——正控
8. Q4 `pruneWaiting`：删死信封（pid 不在 / 坏 JSON）、删空 by-session、删条目全过期/坏 JSON by-session、剪 pid 信封过期条目并保留有效、保留有效 by-session（不误删）——正控+阴控
9. Q6/Q1 坏件丢弃：bad JSON / 缺 source / 缺 ref / 未知 source（含 subagent）/ 坏 since / sessionId 不符 全部不算有效；subagent 写返 false 且不落盘；`WAITING_SOURCES` 恰为 `["mailbox","taskboard"]`——正控+阴控
10. 向后兼容：2 参读、`writeWaitingEntry`、`removeWaitingEntries`、`sortEntries` 旧签名行为不变——正控

其它包回归（未改其文件）：pi-auto 141/141、pi-auto-lease 9/9、pi-auto-bg 18/18、pi-auto-timer 27/27、pi-auto-boot 20/20；pi-auto-core typecheck（tsc --noEmit）干净；`contract-check` 34/34（SUMMARY pass=34 fail=0）；`boundary-gates g5` capabilities=27 violations=0。

## 阴控记录（实际改坏实现 → 测试红 → 恢复）

基线备份 `cp pi-auto-core/src/waiting.mjs /tmp/waiting.mjs.bak` + `sha256sum` 校验；每条变异后 `cp` 回原文件并 `sha256sum -c` 验回（三条均 `OK`）。

1. **M1 = 去掉「无在线 pid 也写 by-session」**：在 `writeWaitingForSession` 把 `const pid = resolveSessionPid(...); if (!pid) return false;` 提前到保存 by-session 之前（退回旧行为）。
   → `node --test pi-auto-core/test/*.test.mjs` **红**：fail 2（`Q1 双轨：离线无在线 pid 也写 by-session 成功`、`Q4 pruneWaiting…` 的前置离线写）；exit 1。gate leg 的 `offline-write-bysession` 与用例同断言，同红。恢复后 22/22 绿。
2. **M2 = 去掉 `deadline=null` 的 `since + WAITING_GRACE_MS` 判失效**：把 `effectiveDeadlineMs` 的 null 分支改为 `return Number.POSITIVE_INFINITY`。
   → 单测 **红**：fail 2（`Q4 null-deadline：since + WAITING_GRACE_MS(30min) 判失效`、`Q4 读时剪枝…`）；exit 1。同时按 gate leg `null-deadline-30min` 同一段脚本复跑得 `validExpectWake([31min null]).length === 1` ⇒ **FAIL(红)**、exit 1。恢复后 22/22 绿。
3. **M3 = pruneWaiting 误删有效 by-session**：把 `if (kept.length === 0)` 改成 `if (true)`（无论是否空都删文件）。
   → 单测 **红**：fail 1（`Q4 pruneWaiting：清死信封 / 过期条目 / 空 by-session，保留有效`）；exit 1。恢复后 22/22 绿。

## gate

- 命令：`bash .pi/plans/keepalive-align-r2/gate.sh --lane p1`
- **gate 退出码：0**（`SUMMARY pass=1 fail=0 skip=0`；leg 内 `PASS version-040 / exports-frozen / offline-write-bysession / null-deadline-30min / subagent-rejected / lane-report / core-test / contract-check / g5`）
- 附：`node tests/contracts/contract-check.mjs` → `SUMMARY pass=34 fail=0`；`node tools/boundary-gates.mjs g5` → `G5 capabilities=27 violations=0`；`node --test pi-auto-core/test/*.test.mjs` → tests 22 / pass 22 / fail 0。

## 待裁定/已裁定分歧（记入）

1. **读时剪枝 vs 既有 pi-taskboard Q4 测试**（已请父会话裁定 → **裁定 A**）：`readWaitingEntriesForSession` 读时按 `now = finite(opts.now) ? opts.now : Date.now()` 无条件剪枝，`describeSession` 必传 `now`。因此 **`pi-taskboard/test/outbox.test.mjs:108-145` 现预期变红**（该用例 `t0 = 2_000_000`，lease `expires_at` 落到 1970 年，读时未传 `now`）。目前实跑 `node --test pi-taskboard/test/*.test.mjs` = tests 124 / pass 123 / fail 1（唯一红即该用例，其它 123 绿）。**未碰 pi-taskboard（不在 P-1 写面）**。
2. **C25 / registry.tsv**（已请父会话裁定 → **裁定 A**）：core 0.3.0→0.4.0 使 `contract-check C25` 报 `registry npm pi-auto-core@0.3.0 ≠ package.json 0.4.0`；获授权仅改 `registry.tsv` 第 75 行 install 列为 `npm:pi-auto-core@0.3.0（本地 0.4.0 未发布）`（未改 npm 段 0.4.0、未改其它列/行）。改后 contract-check 34/34。

## 遗留问题 / 交接

- **P-2 需修**：`pi-taskboard/test/outbox.test.mjs:108-145`（Q4 taskboard waiting 联动）因 `t0 = 2_000_000` 老仿真时间戳导致 1970 deadline 被读剪枝（读时未传 `now`）；改为传可靠 `now: t0 + …` 给 `readWaitingEntriesForSession`，或改用真实时钟（按裁定 A 的口径，不弱化读剪枝）。
- **发版时**：`registry.tsv` 第 75 行需由父会话把 `npm:pi-auto-core@0.3.0（本地 0.4.0 未发布）` 换成真发版版本；P-5 可据此把依赖抬 `^0.4.0`。
- **P-6（文档）**：`pi-auto-core/README.md` 待补 waiting 双轨（`by-session`）/`WAITING_GRACE_MS=30min`/`pruneWaiting`/词表（本 lane 按要求未碰 README）。
- **类型面小尾巴**：`pi-auto/src/contract.ts`（TS 侧转出表，不在 P-1 写面）未同步新增导出名（运行时出口 `src/contract.mjs` 已同步，typecheck 通过）；若后续 TS 消费方需要，由 P-6/P-7 或另派小 lane 补。
- 未做（需授权/后续 lane）：`pruneWaiting` 的写方/`session_start`/GC 调用点接线（P-3 mailbox GC、pi-auto/pi-auto-boot 调用）——本 lane 只落 core 导出与实现；跨仓受控演练 D-1 未执行（需用户授权）。
