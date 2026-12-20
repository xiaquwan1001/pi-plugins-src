# keepalive-align-r2 PLAN（plugin 侧下一轮实现计划，P-1..P-7 / D-1）

**状态**：active（父会话派发中）｜**基线**：`592e83c`（已收口 `next-round-20261220` 并双推）+ 已发版 npm（core 0.3.0/unattended 7.4.0/lease 0.2.0/taskboard 0.4.0/mailbox 0.14.0/handoff 0.14.0/peer-agent 0.7.0）
**门禁**：`bash .pi/plans/keepalive-align-r2/gate.sh [--lane p1|p2|p3|p4|p5|p6|p7|r|all]`；写面见 `expected-paths.txt`；各 lane 完工写 `LANE-p<n>.md`（含 `gate 退出码：0` 与阴控记录）
**上游依据**：`/home/xuqianhui/pi-hub/.pi/plans/session-keepalive-align-r2/{DECISIONS-R2.md,IMPL-PLAN.md,PLUGIN-REPLY.md,HUB-REPLY.md}`（已冻结 Q1..Q10）
**上游 lane 表**：hub `H-1..H-6` / plugin `P-1..P-7` / `D-1`（受控演练需用户授权）

## 已确认的关键口径

- Q1：双轨 additive——保留在线 `waiting/<pid>.json`，新增 `waiting/by-session/<sessionId>.json`；`describeSession` 输出不变，hub 只经 contract 读。
- Q2/Q6：session 目标通知默认 `--queue-if-offline`；queued 记冻结事件 `notify.deferred`，outbox 封存不丢件；pending 7d GC；`mailbox` waiting deadline=queuedAt+7d；source 词表 `mailbox|taskboard`（`subagent` 不再产出，hub 仍容错旧源）。
- Q3：唤醒方归 plugin `pi-taskboard` pump，默认关（`PI_TASKBOARD_WAKE_OFFLINE=1` opt-in）；入口 `POST /v1/sessions {id,cwd}` resume（主/设备令牌；先 GET /v1/sessions 预检存在且非 inactive/handedOffTo/子会话；不传 boot；无 prompt；429/409 自退避+上限冷却）。
- Q4/Q5：双方 `WAITING_GRACE_MS=30min` 同口径；plugin 收 null-deadline 失效 + prune；hub 修 stale 优先级（keepAlive=true/未来 timer-bg 永久豁免）与展示同源（H-1 先落）。
- Q8：hub 幂等键 `from:briefHash:relation:stopOld`，跨 relation 201 新请求；409 old_busy `retryable:false`；plugin provider 防御性按 kind 推导 relation（relay）。
- Q10：hub 观测字段冻结 `waiting:boolean` + `expectWakeCount:number`（session row/`session_live`/admin；可选 `/v1/health.waitingLive`；不暴露 ref/deadline）。

## plugin lane 表（派发时每项必带正控+阴控+gate）

| lane | 范围（文件边界） | 任务 | 依赖 | 验收要点 |
|---|---|---|---|---|
| **P-1** | `pi-auto-core/src/waiting.mjs`、`contract.mjs`、`index.mjs`、`index.d.mts`、`contract.d.mts`、`package.json`（0.4.0）、`test/**`、`pi-auto/src/contract.mjs`（仅转出）、`registry.tsv`（仅 pi-auto-core 行 install 列「本地 0.4.0 未发布」） | by-session waiting 双轨 + null-deadline 30min + 读剪枝 + `pruneWaiting` + 词表 `mailbox|taskboard` | 无 | `node --test pi-auto-core/test/*.test.mjs` + contract-check + g5 + 离线写/双写/撤双删/去重取晚/剪枝/坏件阴控 |
| **P-2** | `pi-taskboard/src/{mailbox.mjs,core/notify.mjs,core/tx.mjs}`、`test/**` | Q2：session 目标 `--queue-if-offline` + `notify.deferred` + outbox 封存 + waiting 写/撤 + deadline 随 lease 续 | P-1 + mailbox 0.14.0 | outbox 正控（离线索 pending+deferred+waiting）、label 不排队、到点不丢件、sent 撤 waiting 阴控 |
| **P-3** | `pi-mailbox/bin/mailbox-send`、`index.ts`、`src/delivery/pending.ts`、`src/gc.ts`、`package.json`、`test/**` | Q6：queue-if-offline 写 by-session waiting（source mailbox，deadline queuedAt+7d）；drain 成功/GC 撤；定依赖方向且 g5=0 | P-1 | 离线写成功、drain 失败不撤/成功撤、GC 不误清、同 id 幂等、跨层依赖不违规 |
| **P-4** | `pi-taskboard/src/pump.mjs`、`src/wake-offline.mjs`（新）、`src/core/notify.mjs`、`src/core/tx.mjs`、`test/wake-offline.test.mjs`（新）、`test/outbox.test.mjs`、`test/offline-queue.test.mjs`（含 P-2 裁定修订） | Q3 opt-in pump 唤醒：预检 inactive/handedOffTo/子会话/存在性；主令牌 `POST /v1/sessions {id,cwd}`；冷却+每小时上限+退避+审计 | P-1/P-2/P-3 | 开 opt-in 调一次且无 boot、已 live 停、硬拒条件、429 退避上限、关 opt-in 0 调用阴控 |
| **P-5** | `pi-auto-{bg,timer,boot}/package.json`、`pi-auto/package.json`、`pi-auto-lease/package.json`、`pi-agent-handoff/package.json`、`pi-taskboard/package.json`、各 CHANGELOG（`package-lock.json` 归父会话收口；pi-mailbox/package.json 归 P-3） | Q7：依赖统一 `pi-auto-core`（P-1 定 0.3/0.4）；消除顶层 0.2 混装 | P-1 版本号 | `npm ls pi-auto-core` 统一；三包测试+contract+g5 |
| **P-6** | `pi-auto-core/README.md`、根 `README.md`、`docs/{ownership,capabilities}.md`、相关 CHANGELOG、`registry.tsv`（仅 pi-auto/pi-auto-core summary 列 AUTO_API_VERSION 与现行版本措辞） | 文档：waiting 双轨/导出/排障；清 U5 漂移（AUTO_API_VERSION=2/core@0.2.0/lease 0.1.0 等） | P-1..P-5 | 关键词 grep 断言 + contract-check + reviewer 抽核 |
| **P-7** | `pi-agent-handoff/src/{provider.ts,providers/hub.ts}`、`test/hub-provider.test.mjs`、`.pi/plans/keepalive-align-r2/evidence/fixtures/keepalive-r2/**`（与 H-5 同份）、`pi-auto-core/test/fixtures.test.mjs` | Q8c provider 按 kind 推导 relation（显式优先）+ Q10 plugin 夹具（waiting by-session/pid、pending、outbox、queued stdout 正/坏/重复） | P-1/P-2/P-3 | 显式 relation 不被覆盖、fixtures 被测试消费且与 hub 同份 hash、坏样本丢弃 |
| **R** | `.pi/plans/keepalive-align-r2/evidence/reviewer-report.md` | 产出方之外的 reviewer 独立重跑 P-1..P-7 gate + contract/G5 + 抽核夹具与文档，给 verdict | P-1..P-7 | `bash .pi/plans/keepalive-align-r2/gate.sh --lane r`；报告含 `SUMMARY pass=` 与 verdict |

## 建议派发顺序

1. Wave 0（并行）：`P-1`；hub `H-1`/`H-3`/`H-2` 同步。
2. Wave 1：`P-2`、`P-3`、`P-5`（依赖 P-1）；hub `H-4`/`H-5`。
3. Wave 2：`P-4`、`P-7`、`P-6`；hub `H-6`。
4. Wave 3（需用户授权）：`D-1`。

## 未决/待授权

- `D-1` 受控演练（隔离写临时状态 + 生产小任务复测）待用户授权。
- 发版/推送/pin 抬升由父会话在 gate 绿后按发布规则收口。
- 本计划仅同步，未派实现 lane、未改代码。


**待授权（不入队）**：**D-1** 跨仓受控演练——两步写状态（隔离临时 HOME/单进程 hub；生产小任务复测）均需用户授权；未授权只许 `--dry-run`。