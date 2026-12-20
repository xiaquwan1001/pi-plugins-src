# 独立复核报告 — keepalive-align-r2（plugin 侧 P-1..P-7 全轮）

- 复核人：产出方之外的独立 reviewer（只读；本文件是唯一写入）
- 仓 / 目录：`/home/xuqianhui/pi-plugins`
- 复核时 HEAD：`6264978`（`docs(plans): wake-mechanism-r1 计划与门禁脚手架`，仅 `.pi/plans/wake-mechanism-r1/**`，不触产品代码）
- 实现提交范围（任务指定）：`fa9166d`(P-1)、`dd98d6a`(P-2/P-3/P-5)、`1944a57`(P-6/P-7)、`7cee10e`(P-4)；基线脚手架 `65b874e`/`34129f7`/`231a3b4`；对比基线 `592e83c`
- 依据：`/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/{DECISIONS-R2.md,IMPL-PLAN.md §3}` + 本仓 `.pi/plans/keepalive-align-r2/{PLAN.md,expected-paths.txt,LANE-p1..p7.md,legs/*}`

**verdict = PASS-WITH-NOTES**

> 口径：各 lane 声明门（p1..p7）与 `gateplan check`、`contract-check`、`boundary-gates g5` 全部实测 rc=0，全部包测试绿；但**仓级 `tools/verify.sh` 有 1 腿红（catalog 漂移，由本轮 P-1/P-3 改动引入）**，且 **Q10「跨仓夹具与 hub 同份 hash」实际未成立**。这两项均为 P1，需父会话在发版前收口；故不是纯 PASS，也不是 FAIL（无 P0，声明门/仓契约/g5/包用例均未回归）。

---

## 1. 逐 lane 实测（本人重跑，不采信自报读数）

| lane | 命令 | rc | SUMMARY 原文 | 与 LANE-pn.md 自称 `gate 退出码：0` |
|---|---|---|---|---|
| p1 | `bash .pi/plans/keepalive-align-r2/gate.sh --lane p1` | **0** | `PASS p1 core waiting` / `SUMMARY pass=1 fail=0 skip=0` | 一致 |
| p2 | `bash .pi/plans/keepalive-align-r2/gate.sh --lane p2` | **0** | `PASS p2 taskboard offline` / `SUMMARY pass=1 fail=0 skip=0` | 一致 |
| p3 | `bash .pi/plans/keepalive-align-r2/gate.sh --lane p3` | **0** | `PASS p3 mailbox waiting` / `SUMMARY pass=1 fail=0 skip=0` | 一致 |
| p4 | `bash .pi/plans/keepalive-align-r2/gate.sh --lane p4` | **0** | `PASS p4 wake offline` / `SUMMARY pass=1 fail=0 skip=0` | 一致 |
| p5 | `bash .pi/plans/keepalive-align-r2/gate.sh --lane p5` | **0** | `PASS p5 dep unify` / `SUMMARY pass=1 fail=0 skip=0` | 一致 |
| p6 | `bash .pi/plans/keepalive-align-r2/gate.sh --lane p6` | **0** | `PASS p6 docs` / `SUMMARY pass=1 fail=0 skip=0` | 一致 |
| p7 | `bash .pi/plans/keepalive-align-r2/gate.sh --lane p7` | **0** | `PASS p7 handoff fixtures` / `SUMMARY pass=1 fail=0 skip=0` | 一致 |
| r | `bash .pi/plans/keepalive-align-r2/gate.sh --lane r` | **0** | `PASS r reviewer gate` / `SUMMARY pass=1 fail=0 skip=0` | 本报告落盘后复跑 |
| plan | `gateplan check .pi/plans/keepalive-align-r2` | **0** | `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0` | — |

各 LANE-pn.md 均含 `gate 退出码：0` 与阴控记录（p1/p2/p3/p4/p7 有「阴控」段；p5/p6 leg 不要求阴控，报告内亦有说明）。

## 2. 仓库级门（实测）

| 门 | 命令 | rc | 读数 |
|---|---|---|---|
| 跨仓契约 | `node tests/contracts/contract-check.mjs` | **0** | `SUMMARY pass=34 fail=0`（C1..C34 全绿；含 C25 registry↔package.json、C32 发布面无 `export *`） |
| 能力单一实现 | `node tools/boundary-gates.mjs g5` | **0** | `G5 capabilities=27 violations=0 root=/home/xuqianhui/pi-plugins` |
| 仓根门（快模式 14 腿） | `bash tools/verify.sh` | **1** | `SUMMARY pass=13 skip=0 fail=1 mode=fast`；唯一红腿 `FAIL catalog（catalog↔workspace/package.json）`：`DRIFT pi-mailbox: 依赖 pi-auto-core 没写进 requires` + `DRIFT pi-auto-core: catalog 0.3.0 != package.json 0.4.0` |
| （附）依赖树 | `npm ls pi-auto-core --all` | **0** | 9 个消费者全部 `deduped -> ./pi-auto-core@0.4.0`，无 0.2/0.3 混装 |
| （附）运维文档门 | `node scripts/check-night-ops.mjs` | 非 0 | `SUMMARY pass=60 fail=2`：`repo:release:pi-auto-core install 面未发布`（发版收口项）+ `host:npm:pi-auto-core 安装 0.2.0 ≠ workspace 0.4.0`（宿主机状态，未授权不动） |

> 注：`tools/verify.sh` **不支持 `--fast`**（`unknown arg: --fast`，rc=2）；默认模式即快模式（14 腿，约 2 分钟）。

## 3. 包测试数字（实测 `node --test <pkg>/test/*.test.mjs`）

| 包 | tests | pass | fail | skipped | rc |
|---|---|---|---|---|---|
| pi-auto-core | 27 | 27 | 0 | 0 | 0 |
| pi-taskboard | 147 | 147 | 0 | 0 | 0 |
| pi-mailbox | 154 | 154 | 0 | 0 | 0 |
| pi-agent-handoff | 155 | 149 | 0 | 6 | 0 |
| pi-auto-bg | 18 | 18 | 0 | 0 | 0 |
| pi-auto-timer | 27 | 27 | 0 | 0 | 0 |
| pi-auto-boot | 20 | 20 | 0 | 0 | 0 |
| pi-auto | 141 | 141 | 0 | 0 | 0 |
| pi-auto-lease | 9 | 9 | 0 | 0 | 0 |
| pi-peer-agent | 62 | 62 | 0 | 0 | 0 |

与各 LANE 自报一致（p1 自报 22 = 当时快照，P-7 追加 `fixtures.test.mjs` 5 例后为 27，LANE-p6 §4-6 已登记；p2 131 / p4 147 / p3 154 / p7 155-149-6 均与实测一致）。

## 4. 写面抽查（对照 expected-paths.txt 与提交 diff）

- `git diff --name-only 592e83c..7cee10e` 共 **87** 文件，逐条比对 `expected-paths.txt`（48 条）：**83 条命中**，4 条未被字面列出：`pi-auto-lease/CHANGELOG.md`、`pi-auto/CHANGELOG.md`、`pi-agent-handoff/CHANGELOG.md`、`pi-taskboard/CHANGELOG.md`。四者属 `IMPL-PLAN §3 P-5` 与 `PLAN.md P-5`「各 CHANGELOG」授权范围，但 `expected-paths.txt` 的 P-5 段只列了 bg/timer/boot 的 CHANGELOG（**计划文件自身不一致**，P2-3）。
- 无越界产品代码改动；各 lane 只碰自己边界（P-4 只改 taskboard 4 源文件 + 3 测试 + LANE-p2 追加；P-6 只改文档/README/CHANGELOG/registry；P-7 只改 handoff 2 源 + 测试 + 夹具 + `pi-auto-core/test/fixtures.test.mjs`）。
- `pi-mailbox/package.json` 新增 `pi-auto-core: ^0.4.0` 属 P-3 边界（PLAN P-3 行明列），但**其下游 catalog.json 未同步**（见 P1-1）。

## 5. 关键口径抽查（对照 DECISIONS-R2）

- **Q1 双轨/去重/同撤 — 满足**：`pi-auto-core/src/waiting.mjs:24` `WAITING_SOURCES=["mailbox","taskboard"]`；`writeWaitingForSession` 始终写 `waiting/by-session/<sid>.json`，在线时投影 pid 文件；`removeWaitingForSession` 两处同撤（`:378`）；`readWaitingEntriesForSession` 合并 + 按 `(source,ref)` 取更晚 deadline（`:180-181`）+ 读时剪枝（`:209`）；`describeSession` 输出键集与 v3 字面一致（`pi-auto-core/contract.mjs:166-184` 仍为 `found/parked/keepAlive/phase/idleDueAt/pendingTimers/pendingBg/reasons/problem/pendingWork/inactive/nextWakeAt/waiting/expectWake`，未增删）。测试 27 例覆盖离线写/在线双写/双删/去重两向/坏件丢弃。
- **Q2 `--queue-if-offline` + `notify.deferred` + outbox 封存 — 满足**：`pi-taskboard/src/mailbox.mjs`（`QUEUE_IF_OFFLINE_FLAG`，仅 session 目标；`parseQueuedReceipt`）；`pi-taskboard/src/core/notify.mjs:149` 记 `notify.deferred`、`:20` `NOTIFY_OUTBOX_SEALED_AT="9999-12-31T23:59:59.999Z"`、`:276-277` `sealRow(...'sealed:deferred')`；`notify.waiting` 写方 `NOTIFY_WAITING_SOURCE="mailbox"`（`:22,52`）；sent/expired 撤（`:64`）。测试 7 例 + 4 条变异阴控记录在案。
- **Q6 词表 + mailbox waiting `queuedAt+7d`（P-2 修订后）— 满足**：`notify.mjs:18` `MAILBOX_PENDING_GC_MS=7d`，`:160`/`:289` deferred 写 `iso(now+7d)`，`syncOutboxDeadline` 不再重写 7d waiting（`:371` 注释与断言）；`pi-mailbox/bin/mailbox-send:91,660-664` `PENDING_WAITING_TTL_MS = 7*86_400_000`，排队成功后写 `{source:"mailbox", ref:id, since:now, deadline:now+7d}`；`pi-mailbox/src/delivery/pending.ts:36-52,115,126,133,179-194` 认领成功撤、`expiredOnly` GC 撤、重复丢弃也撤；产品源码 grep 无 `"subagent"` 产出（`pi-auto-core/src`、`pi-taskboard/src`、`pi-mailbox`、`pi-agent-handoff/src` 全无）。
- **Q3 opt-in 唤醒 — 满足**：`pi-taskboard/src/pump.mjs:551` 仅 `PI_TASKBOARD_WAKE_OFFLINE === "1"` 才走；`wake-offline.mjs:24-34` 常量与四个审计事件；预检 `inactive:true`(:303)、`handedOffTo`/`lineage.handedOffTo`(:307)、`live===true`(:311)、`readOnly`/子会话(:299,:140)、未知 id 硬拒（`:129-140`）；POST body 精确 `{ id, cwd }`（`:322-323`，**无 boot、无 prompt**）；令牌只读 `<hubConfigDir>/token`（`:113-125`，显式忽略 `PI_HUB_TOKEN` 窄令牌）；429/409 退避 + `retryAfterMs`(:258-261,365) + 冷却(60s) + `MAX_ATTEMPTS=3` + 每小时上限（spawn 预算 + `MAX_PER_HOUR=6`）。测试 `wake-offline.test.mjs` 16 例 + 3 条变异阴控。
- **Q4 null-deadline 30min + prune — 实现满足；调用点未接线（见 P2-1）**：`waiting.mjs:27` `WAITING_GRACE_MS = 30*60*1000`、`:97-107` 有效到期时刻与失效判定、`:473` `pruneWaiting`。但 `grep pruneWaiting` 在**产品源码零调用点**（仅导出），空 by-session 信封的回收尚无写方/GC/`session_start` 挂钩。
- **Q7 依赖统一 — 基本满足；唯一遗留为 catalog（P1-1）**：`pi-auto-bg/timer/boot/auto/lease/handoff/taskboard` + 新增 `pi-mailbox` 全部 `^0.4.0`（实测逐个读出）；`npm ls pi-auto-core --all` 全 deduped 0.4.0 无混装；`grep` 无 `^0.2.0|^0.3.0` 残留。
- **Q8c relation 推导 — 满足**：`pi-agent-handoff/src/providers/hub.ts:75-76` `relationFor(input) = input.relation ?? (input.kind === "relay" ? "relay" : "handoff")`（显式优先不被覆盖）；`provider.ts:416` 接线替换原硬编码 `"handoff"`；`hub-provider.test.mjs` 8/8 且 LANE-p7 有 2 条变异阴控（M1/M2）。
- **Q10 跨仓夹具同份 hash — 未满足（P1-2）**：见下。

## 6. Findings

### P1-1（发版前必修）仓库级 `verify.sh` 红：`catalog.json` 与 `package.json` 两处漂移，由本轮 P-1/P-3 引入

- 证据：`node scripts/check-catalog.mjs` →
  `DRIFT pi-mailbox: 依赖 pi-auto-core 没写进 requires`；`DRIFT pi-auto-core: catalog 0.3.0 != package.json 0.4.0`；`bash tools/verify.sh` → `SUMMARY pass=13 skip=0 fail=1 mode=fast`（唯一红腿 catalog）。
- 归因：`git diff 592e83c..HEAD -- pi-plugins-ecosystem/catalog.json` 为空（catalog 未动），而 `pi-auto-core/package.json` 0.3.0→0.4.0（fa9166d）、`pi-mailbox/package.json` 新增 `pi-auto-core` 依赖（dd98d6a）。即漂移是**本轮引入**，不是既有。
- 为什么没被 lane 门抓住：`pi-plugins-ecosystem/catalog.json` 不在 `expected-paths.txt` 任何 lane 写面；p1..p7 legs 只跑 `contract-check` + `g5`，不含 catalog 腿。
- 另外 `catalog.json` 的 pi-auto-core summary 仍写 `AUTO_API_VERSION=2`（U5 文档漂移在 catalog 内未清）。
- 最小修：把 `pi-plugins-ecosystem/catalog.json` 纳入父会话收口（或补一条小 lane）：`node scripts/check-catalog.mjs --write`（回填 version）+ 人工把 `pi-auto-core` 的 `requires`/`summary` 与 `pi-mailbox` 的 `requires`（`+pi-auto-core`）补上，再复跑 `bash tools/verify.sh` 期望 14/14。

### P1-2（发版前必修）Q10「plugin/hub 夹具同份 JSON + 同 hash」实际未成立；P-7 gate 只验自洽

- 证据（本人 diff 两目录）：
  - `diff -rq .pi/plans/keepalive-align-r2/evidence/fixtures/keepalive-r2 /home/xuqianhui/pi-hub/pi-hub-server/test/fixtures/keepalive-r2` → 目录**不是同一份**：plugin 独有 `mailbox-send/`、`outbox/row.json`、`outbox/row-sealed.json`、`waiting/424243.json`、`waiting/424244.json`、`waiting/by-session/sess-*`（sess-fixture-1/sess-null-deadline-valid/sess-bad-expired/…）；hub 独有 `outbox/outbox-rows.json`、`pending/queued-mailbox-send-stdout.txt`、`pending/sess-wait-valid/`、`waiting/999001.json`、`waiting/by-session/{bad-json,bad-missing-ref,bad-missing-source,bad-identity,sess-mixed,sess-keepalive-stale,sess-future-timer,sess-null-within-grace,sess-null-stale,sess-off,sess-stale-deadline,sess-subagent-legacy,sess-timer-stale,sess-bad-waiting-flag}.json`；同名 `waiting/424242.json` 内容也不同。
  - hash：plugin `manifest.json#sha256` 19 条；hub `manifest.json#samples` 21 条，**零重叠同名同值**（例：`waiting/424242.json` plugin `40221acaa0…` vs hub `44b9124edb…`）。
  - hub 的对拍脚本 `pi-hub-server/test/keepalive-crossrepo-fixtures.mjs:47` 找的是 `~/pi-plugins/.pi/plans/next-round-20261220/evidence/fixtures/keepalive-r2`（**已不存在的旧计划目录**）；实际 P-7 落盘在 `.pi/plans/keepalive-align-r2/evidence/fixtures/keepalive-r2` ⇒ 该脚本走 `SKIP`（不阻断），跨仓比对**从未真正执行**。
  - 本仓 `legs/p7-fixtures.sh` 只断言 `ls .../keepalive-r2/*.json` 存在 + `pi-auto-core/test/fixtures.test.mjs` 自校验自身 manifest，**没有任何跨仓/同份断言**。
- 影响：`PLAN.md` P-7 验收「fixtures 被测试消费且与 hub 同份 hash」与 `DECISIONS-R2 Q10.3` 未达成；`LANE-p7.md §6/§8` 自称「与 hub 同份对齐」超出证据。
- 最小修（择一，由父会话裁定）：① hub 侧 H-5 按 plugin `manifest.json#sha256` 重生成/替换样本并把 `PLUGIN_FIXTURES` 改指 `keepalive-align-r2`；或 ② 本仓 P-7 按其 README 承诺把样本收敛为 hub 的 21 条同名同值。任一路径都需在两侧 manifest 落同一 sha256 表，并在两侧 gate 各加一条「同份 hash（或至少重叠键逐项同值）」断言。

### P2-1 `pruneWaiting` 无产品调用点（Q4「写方/`session_start`/GC 调用」未闭环）

- 证据：`grep -rn pruneWaiting` 在 `pi-auto*/`、`pi-taskboard`、`pi-mailbox`、`pi-agent-handoff`、`pi-peer-agent` 的非 test 源码中只出现在导出/注释（`pi-auto-core/src/waiting.mjs:473`、`contract.mjs:267`、`index.mjs:81`、`pi-auto/src/contract.mjs:26`）。
- 影响：by-session 空信封/死信封在生产环境只能靠 `removeWaitingForSession` 留空壳后无人清（注释明说「空结果保留信封，由 pruneWaiting 收空文件」），文件数会缓慢累积。
- 说明：P-1 已在 `LANE-p1.md`「遗留问题」登记为后续 lane；不阻塞本轮，但建议父会话排一条小工单（`pi-auto` 的 `session_start` 或 `pi-mailbox` GC 入口调用一次 `pruneWaiting(waitingRoot(), {now})`）。

### P2-2 gate legs 的测试计数打印失效（TAP 格式不匹配）

- 证据：`legs/p1-waiting.sh`、`p2-offline.sh`、`p3-mailbox.sh`、`p4-wake.sh`、`p7-fixtures.sh` 用 `grep -E '^# (tests|pass|fail)'` 取数，而本机 `node --test` 输出为 `ℹ tests 27` / `ℹ pass 27` / `ℹ fail 0`，实测 gate 输出只印 `PASS core-test`/`PASS taskboard-test` 等**空读数**。
- 影响：只影响可读性，判据仍以 `node --test` 的 rc 为准（不产生假绿）。修法：grep 改 `^[ℹ#] (tests|pass|fail)` 或直接透传尾部 4 行。

### P2-3 `expected-paths.txt` 与 `PLAN.md`/`IMPL-PLAN` 的 P-5 写面不一致（4 个 CHANGELOG 未列出）

- 证据：见 §4。`pi-auto-lease/CHANGELOG.md`、`pi-auto/CHANGELOG.md`、`pi-agent-handoff/CHANGELOG.md`、`pi-taskboard/CHANGELOG.md` 被 dd98d6a 修改，但 `expected-paths.txt` P-5 段只列 bg/timer/boot 三个 CHANGELOG。
- 修法（下轮）：把「各包 `CHANGELOG.md`」写成 `pi-*/CHANGELOG.md` 形态，或显式补齐 4 行。

### P2-4 其它已登记/遗留（不阻塞，记录备查）

- `docs/night-ops.md` 仍写 `pi-auto-core@0.2.0`/`pi-auto-lease@0.1.0`/`pi-auto-boot 未发布` 等旧口径（LANE-p6 §4-1 已声明越界未改）；`node scripts/check-night-ops.mjs` 的 `repo:release:pi-auto-core install 面未发布` 属发版收口。
- `pi-auto/src/contract.ts`（TS 侧转出表）未同步新增 waiting 导出名（运行时 `contract.mjs` 已同步、`bash tools/verify.sh` typecheck 腿 PASS）；LANE-p1 已登记。
- `registry.tsv` pi-auto-core 行 status 列仍停在「活跃 0.2.0」（P-6 按裁定只改了 summary 列）；`npm:pi-auto-core@0.3.0（本地 0.4.0 未发布）` 需发版后换真值。
- `pi-mailbox` 未 bump 版本（0.14.0）却新增 `pi-auto-core: ^0.4.0` 依赖：发版次序必须 core 0.4.0 先发布再发 mailbox 新 minor，否则新装 mailbox 无法解析依赖（父会话发布规则内处理）。
- `wake-offline.mjs` 的「列表查无时追加一次 `GET /v1/sessions/:id` 区分子会话/未知」、每小时双重上限（spawn 预算 + 唤醒次数）、`pumpOnce` 返回非枚举 `wake` Promise——三处均为 LANE-p4 §7 已登记的待父会话裁定项，未见与 DECISIONS-R2 冲突。
- `pi-mailbox` 命中 `delivered-ids` 台账的重复件也撤 waiting（`pending.ts:133`）——LANE-p3 §6-4 已登记；本人判断与 Q6「按 ref 撤，不留死等待」意图一致。

## 7. 正控/阴控真实性抽查（读码 + 读 LANE 记录）

- p1（`pi-auto-core/test/waiting-dual-track.test.mjs` 10 例）：离线写 by-session、在线双写、双删、去重两向、null-deadline 31/10min、读剪枝、`describeSession` 键集不变、`pruneWaiting` 正/坏、词表拒 `subagent`、旧签名兼容；3 条变异（M1 去离线写分支 / M2 null-deadline ∞ / M3 prune 误删）与 `sha256sum -c` 恢复记录在 LANE-p1 §阴控。实测 27/27 绿，与记录一致。
- p2（`pi-taskboard/test/offline-queue.test.mjs` 7 例 + `outbox.test.mjs` 改造）：4 条变异（去 flag / 误记 sent / 到期删行 / 不撤 waiting）记录可复现路径；本轮 P-4 修订后 147/147 绿。
- p3（`pi-mailbox/test/waiting-queue.test.mjs` 6 例）：5 条变异（去写 waiting / 认领前撤 / GC 去 expiredOnly / 去重复丢弃撤 / GC 不跟清）记录在案；`deadline - since == 7d` 有断言锁定。
- p4（`pi-taskboard/test/wake-offline.test.mjs` 16 例）：opt-in 关 0 调用、主令牌非窄令牌、body 精确 `{id,cwd}`、6 类硬拒、429 退避/上限/冷却、上限与 no-primary-token；3 条变异（去 opt-in 门 / 去 inactive / 去 live 短路）在案。
- p5：leg 内 `core-dep-04` + `no-core-old-grep` + `npm-ls` + 三包 `npm test` 实测全 PASS；本人另跑 10 包测试全绿。
- p6：关键词 grep 断言（`by-session`/`pruneWaiting`/`30`/无 `AUTO_API_VERSION=2`）实测命中；`contract-check` C25 验证 registry↔package.json 一致。
- p7：`hub-provider.test.mjs` 8/8（Q8c 显式优先/relay 推导/默认 handoff）、`fixtures.test.mjs` 5/5（manifest sha256 自校验 + 正/坏样本 + 跨表一致性）；3 条变异在案。**唯「跨仓同份 hash」这条阴控/正控不存在**（见 P1-2）。

## 7b. 复核期间的并发工作区变化（与本轮无关，告知父会话）

- 复核开始时 `git status` 只有 `?? .pi/plans/quota-signal-20261220/`；复核末尾工作区出现**未提交**变更：`M .pi/responsibility/registration.tsv`、`M package.json`、`M pi-plugins-ecosystem/catalog.json`、`M registry.tsv`、`M tsconfig.json`、`?? pi-pool-signal/`、`?? .pi/plans/quota-signal-20261220/`（新增 `pi-pool-signal` 插件的脚手架，非 keepalive-align-r2 任何 lane 所为，也非本 reviewer 所为）。
- 本报告全部结论锚定**已提交范围 `592e83c..7cee10e`**（HEAD `6264978`）；上述未提交改动未影响任何 lane gate 读数。
- 复核末尾重跑 `node scripts/check-catalog.mjs` → rc=1，仍为同样两条漂移（`pi-mailbox requires` / `pi-auto-core catalog 0.3.0 != package.json 0.4.0`），P1-1 依然成立。
- **重要（给父会话的环境告知）**：复核末尾全量重跑 `bash .pi/plans/keepalive-align-r2/gate.sh`（不带 `--lane`）时 `contract-check` 变红：`FAIL C26 CI packages matrix ↔ workspaces  workspaces 多出: pi-pool-signal`（`SUMMARY pass=33 fail=1`）。这是**外部未提交并发改动**（根 `package.json` workspaces 新增 `pi-pool-signal`，而 `scripts/ci-matrix.json` 未跟）造成，**不在 `592e83c..7cee10e` 范围内**（本轮开始时的读数就是 `SUMMARY pass=34 fail=0`）。逐 lane `--lane p1..p7` 也在该瞬间因此变红（共同腿 contract-check），而 `--lane r` 不受影响（rc=0）。本表 §1 的 p1..p7 读数与 §3 包测试数字取于**该并发改动出现之前**，归属本轮已提交范围；父会话收口 `pi-pool-signal`（补 `scripts/ci-matrix.json` 或回退）后重跑应回到 7/7 绿。

## 8. 跨 lane 一致性发现

1. P-1 的读时剪枝 → 曾打红 `pi-taskboard/test/outbox.test.mjs` 旧用例（`t0=2_000_000` 仿真时钟）；P-2 按裁定 A 以「传 `now` + `writeFakeMailbox` 隔离」修掉，未弱化剪枝 —— 实测 147/147 绿，闭环成立。
2. P-2/P-3 对同一 `(source:"mailbox", ref:id)` 键的 deadline 口径冲突（outbox 30min vs pending 7d）已由 P-4 同轮修订统一到 `queuedAt+7d`；`syncOutboxDeadline` 不再覆盖 7d waiting，`notify.queued`（尚未入 pending）保留 outbox.deadline —— 语义自洽，LANE-p2「接续修订」与 LANE-p4 §1 一致。
3. P-1 版本 0.4.0 与 P-5 依赖 `^0.4.0` 一致；`npm ls` 无混装。但**只有 catalog.json 没跟上**（P1-1）。
4. P-3 新增 `pi-mailbox → pi-auto-core` 依赖：g5=0、g2=0（LANE-p3 有实测），但该新增下游后果（catalog `requires`）未同步（同 P1-1）。
5. P-6 文档口径（README/docs/registry 的 waiting 双轨/词表/AUTO_API_VERSION=3）与 P-1 实装导出一致；`pi-auto-core/README.md` 所列导出名经本人对 `waiting.mjs`+`contract.mjs`+`index.mjs` 抽查无缺。
6. P-7 夹具形状与 P-1/P-2/P-3 实现一致（by-session 信封 contractVersion 3、无 pid 字段；pending payload；`9999-12-31T23:59:59.999Z` + `sealed:deferred`），**但与 hub H-5 侧的样本集是两套**（P1-2）。
7. 提交范围与任务给定一致：`fa9166d`(P-1) → `dd98d6a`(P-2/P-3/P-5) → `1944a57`(P-6/P-7) → `7cee10e`(P-4)；其后 `6264978` 仅新增 `.pi/plans/wake-mechanism-r1/**`（已核对文件清单，不触产品代码/测试）。

## 9. 未授权 / 未收口项

- **D-1 跨仓受控演练**：未执行（需用户授权写状态）；本轮仅只读复核，未跑任何写状态演练。**符合硬约束。**
- **版本发布/registry/package-lock/pin 抬升**：全部留父会话。具体：`pi-auto-core 0.4.0` 未发 npm（`registry.tsv` 第 75 行写「本地 0.4.0 未发布」）；`pi-mailbox` 需在 core 发版后再发新 minor；根 `package-lock.json` 未更新；hub 侧 `pi-mailbox` pin 抬 0.14.0 归 H-2。
- **P1-1 catalog 漂移** + **P1-2 Q10 跨仓夹具同份 hash**：发版前必收口（见 §6）。
- **P2-1 `pruneWaiting` 调用点**、`docs/night-ops.md` 旧口径、`pi-auto/src/contract.ts` 类型转出、`registry.tsv` pi-auto-core status 列、4 个 CHANGELOG 的 expected-paths 补齐：后续小工单/父会话收口。
- 宿主机 `check-night-ops` 第二红（`host:npm:pi-auto-core 安装 0.2.0 ≠ workspace 0.4.0`）是宿主机已安装状态，未授权不改生产状态。

## 10. 结论

- 声明门（p1..p7 gate + gateplan check + contract-check 34/34 + g5 27/0 + 10 包测试全绿）**全部实测通过**，各 LANE 自报 `gate 退出码：0` 与实测**逐条一致**。
- 两条 P1（catalog 漂移致 `tools/verify.sh` 红；Q10 跨仓夹具未同份）落在本轮改动引入/本轮验收判据范围内，需父会话在发版前收口；无 P0，无产品代码回归。

**verdict = PASS-WITH-NOTES**

（本报告由 `bash .pi/plans/keepalive-align-r2/gate.sh --lane r` 校验：`PASS r reviewer gate` / `SUMMARY pass=1 fail=0 skip=0`，rc=0。）
