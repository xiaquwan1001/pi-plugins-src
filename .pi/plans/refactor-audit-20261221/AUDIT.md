# pi-plugins 代码优化/重构审计（2026-12-21）

> 实施状态：**批 1 已落地**（R7 + R4a/R4b/R4d/R4e/R4f + R1/R2/R3），`bash tools/verify.sh --tests` = `SUMMARY pass=16 skip=0 fail=0 mode=full`，`proj-audit --check` rc=0（FAIL=0 WARN=0）。R2 只做了查询收窄（未加 events 保留期清理）；R3 只跳过「空配置/空名单」的 hub 列表请求（非空配置仍照旧）。

基线：`HEAD=e8ed942`，工作树干净。`bash tools/verify.sh` = `SUMMARY pass=14 skip=0 fail=0 mode=fast`；
`proj-audit --check` = **rc=1**（`FAIL=0 WARN=4`，其中 `NEW WARN docs-orphan +3`、`NEW WARN tool-undocumented +1`，见 §4）。

本轮只做盘点，不改源码/配置。所有数字均来自本机实跑命令或源码行号。

## 1. 结论总览（建议执行顺序）

| 级别 | 编号 | 位置 | 内容 | 收益/风险 |
|---|---|---|---|---|
| P1 | R1 | `pi-taskboard/src/pump.mjs` | 每拍重复读 spawn ledger 3–4 次 + 循环体重复 | 15s 定时器热路径去重/降 IO，低风险 |
| P1 | R2 | `pi-taskboard/src/pump.mjs:176-198` | 每拍全表读 `events` 并逐行 `JSON.parse`（events 无清理，现 1594 行） | 随历史增长线性变慢，中低风险 |
| P2 | R3 | `pi-taskboard/src/boot/run.mjs:269,281` | 无待办会话时仍无条件请求 hub `/v1/sessions` + `/v1/workspaces` | 5min 定时器空转减网络，低风险 |
| P2 | R4 | 多处 | 5 组可直接合并的重复实现（R4a–R4f） | 约可删 80–100 行重复，低风险 |
| P2 | R5 | 5 处大函数 | 超长函数/单闭包拆分候选（见 §3） | 可读性/可测性，中高风险，逐项独立提交 |
| P2 | R6 | `pi-auto/src/contract.mjs` vs `contract.ts` | 两份手写导出面已漂移（mjs 缺 5 个 waiting 导出） | 维护性/契约漂移风险，加机检即可 |
| P2 | R7 | 仓级文档/脚本 | `proj-audit --check` 现存 4 条 NEW WARN（rc=1） | 收尾门回归绿，极低风险 |

不做/刻意保留：见 §5。

## 2. 性能与重复 IO（R1–R3）

### R1 `pump` 每拍重复扫描 spawn ledger（15s 一次）

- 读取实现重复两份：
  - `pi-taskboard/src/pump.mjs:73` `readSpawnRecords(env)`（`spawns/*.json` readdir+JSON.parse）
  - `pi-taskboard/src/pump.mjs:104` `spawnLedgerSessionIds(env)`（同一目录再读一遍）
- 单次非 dry-run `pumpOnce` 的调用点：
  - `:349` `spawnsThisHour(env, now)`（选任务配额）
  - `:384` `spawnLedgerSessionIds(env)`（复用排除集）
  - `:555` `spawnsThisHour(env, now)`（结果汇总）
  - `:560`（opt-in wake 开启时再算一次 `spawnsThisHour`）
  - 即普通拍 ≥3 次、开 wake ≥4 次完整目录读+解析；timer 为 `pi-taskboard/systemd/taskboard-pump.timer` `OnUnitActiveSec=15s`。
- 另有冗余别名 `:95 const spawnsThisHour = countSpawnsThisHour;`。
- 建议：`pumpOnce` 开头取一份快照 `{records, count, ids}`（`readSpawnRecords` 一次），`:349/:384/:555/:560` 全部复用，并把 `spawnLedgerSessionIds` 内部循环改为对同一 records 调摘要函数。
- 验收：`npm --prefix pi-taskboard test` 仍 163/163；可加单测注入 `PI_TASKBOARD_STATE` 下 N 个 spawn 文件，断言目录只读一次（用 fs stub 或计数包装）。

### R2 `pump` 每拍全表扫描 `events`

- `pi-taskboard/src/pump.mjs:176-198` `exclusionSessionIds(db)`：
  `:187` `SELECT actor, detail FROM events`（无 WHERE/索引）后逐行 `JSON.parse(detail)`。
- `events` 表无保留期清理：实查本机 `~/.pi/agent/state/taskboard/board.db`：`events=1594`、`tasks=217`、DB 1.81 MB；随事件累积，每 15s 成本线性增长。
- 建议（任选，按收益排序）：
  1. 给 events 增保留策略（例如 reap/rotate 时删 30 天前事件）并建 `events(event)` 或 `events(task_id)` 索引；
  2. 或把查询收窄：`SELECT DISTINCT actor FROM events WHERE actor IS NOT NULL` + `SELECT detail FROM events WHERE detail LIKE '%"sessionId"%'`（减少 90%+ 的 JSON.parse）。
- 验收：现有 `pump`/`reuse`/`offline-queue` 测试全过；本地 DB 上 EXPLAIN QUERY PLAN 不再 `SCAN events` 全量解析。

### R3 `boot` tick 在无候选时仍拉 hub 全量列表

- `pi-taskboard/src/boot/run.mjs:269` 无条件 `GET /v1/sessions?live=1`，`:281` 无条件 `GET /v1/workspaces?limit=2000`；
  `:174` 已算出 `sessions = mergeBootSessions(...)`，但即使 `sessions.length === 0` 或当前 tick 无匹配条目/全 disabled 也会发两个请求（`:269` 前只做了 `--wait-ready` 与配置/名单解析）。
- 定时器 `pi-taskboard/systemd/taskboard-boot-schedule.timer` `OnCalendar=*:0/5`。
- 建议：在配置/名单解析后先按 `tick` 与 `enabled` 预筛；若无人需要判定（或全部明显 skip），保留 `planBootSessions` 产出的 skip 输出但跳过 hub 两个 GET（`--wait-ready` 仍保留，因为那是对齐 hub 就绪的显式参数）。注意 JSON 输出的 `liveBefore/willOpen/liveAfter` 形态保持。
- 验收：`pi-taskboard/test/boot.test.mjs`、`boot-list.test.mjs`；新增「空配置不调用 hub」阴/阳控（注入 fetchImpl 断言调用数 0）。

## 3. 重复实现可合并（R4）与大函数拆分候选（R5）

### R4 具体重复（均已实测）

| # | 重复点 | 行号 | 建议 |
|---|---|---|---|
| R4a | 本地时间 `YYYY-MM-DDTHH:MM` 解析两份 | `pi-taskboard/src/boot-list.mjs:187` `defaultParseAt` ↔ `pi-taskboard/src/boot/schedule.mjs:84` `parseAtLocal`（校验/报错文案逐字相同） | boot-list 直接默认 `parseAt = parseAtLocal`（注意错误类由 `Error` 变 `BootConfigError`，仅断言 message 的测试不受影响） |
| R4b | 快照构造体两份 | `pi-project-rules/src/snapshot.mjs:327-349` `snapshotFromLoaded` ↔ `:352-374` `currentSnapshot`（约 22 行相同 docs/rules map+sort） | 抽 `buildSnapshot(loaded, now, {registrySha, stateHash})`；`absent` 分支单独短路 |
| R4c | spawn ledger 读循环两份 | `pi-taskboard/src/pump.mjs:73-91` ↔ `:104-124`（约 18 行相同目录读 + 坏 JSON 跳过） | 随 R1 合并为一次快照 |
| R4d | delivered ledger 读两份 | `pi-mailbox/src/delivery/pending.ts:55-68` `deliveredIds` ↔ `pi-mailbox/src/delivery/drain.ts:57-77` `loadDeliveredLedger`；TTL 常量已分叉（pending 硬编码 `24*60*60_000` :61，drain 导出 `DELIVERED_ID_TTL_MS` :38） | 抽 `src/delivery/ledger.ts`（读/写/裁剪/`readDeliveredIds`），pending 只调共享读函数 |
| R4e | 文件遍历 `walk` 两份 | `scripts/prepublish-scan.mjs:194-204` ↔ `scripts/private-patterns.mjs:379-389`（逐字相同 11 行） | 由 `private-patterns.mjs` 导出 `walkFiles`，prepublish-scan 复用 |
| R4f | 日志阈值字面量重复 | `pi-mailbox/src/log.mjs:16`、`pi-peer-agent/src/state.mjs:44`、`pi-session-registry/extensions/pi-session-registry.ts:44` 均写 `2 * 1024 * 1024`；kit 已有 `DEFAULT_LOG_MAX_BYTES`（`pi-plugin-kit/src/log.mjs:5`） | 改为 `DEFAULT_LOG_MAX_BYTES`（保留导出名，行为零变化） |

### R5 大函数/单闭包拆分候选（按收益/风险排序）

| 文件/函数 | 规模 | 现状与建议 |
|---|---|---|
| `pi-session-integrity/src/guard.mjs:27 createGuard` | 550 行 / 文件 576（95%） | 整个文件是一个大闭包；按已有语义段（`claimNow` / `ensureRole` / `scan` / `selfCheck` / `claimForWrite`）抽内部子模块或返回对象；风险中，先加行为快照测试再动 |
| `pi-taskboard/src/boot/run.mjs:46 runBoot` | 422 行 / 文件 467（90%） | 名单文件解析段（:109-174）、hub 快照（:244-337）、输出汇总段可独立函数化；顺带落 R3 |
| `pi-taskboard/src/cli.mjs:245 main` | 398 行 / 文件 644（62%） | 巨型 switch；可按命令改成 handler 表（`commands = { create(ctx), list(ctx), ... }`），降低单函数圈复杂度 |
| `pi-mailbox/src/delivery/drain.ts:191 drainInbox` | 336 行 / 文件 526（64%） | 认领/放回/死信/投递循环拆成 `claimOne` + `deliverClaimed` 两个内部步骤；与 R4d ledger 模块同批 |
| `pi-agent-handoff/src/provider.ts:175 createHandoffProvider` | 340 行 / 文件 531（64%） | 把 submit/重试/错误清理拆成纯 helper + 闭包薄装配 |
| `pi-taskboard/src/pump.mjs:304 pumpOnce` | 279 行 / 文件 582 | 可抽 pick-planning / dispatch-one；顺带落 R1/R2 |
| `pi-taskboard/src/wake-offline.mjs:171 wakeOffline` | 280 行 / 文件 450 | 候选收集、预检、POST 落账分三段；低风险（已有大量单测） |
| `pi-auto/src/units/session/switch.ts:60 registerSwitch` | 241 行 | 与 `settle.ts` 286 行同属会话状态机，建议等 pi-auto 主体拆分方向明确再动（用户前轮约定） |

### R6 契约导出手写面漂移

- `pi-auto/src/contract.mjs`（发布 ABI 出口）与 `pi-auto/src/contract.ts`（测试/跨仓契约门面）都手写 re-export 清单。
- 实测差集：`contract.mjs` 有而 `contract.ts` 无：`WAITING_GRACE_MS, pruneWaiting, readWaitingBySessionEnvelope, waitingBySessionDir, waitingBySessionPath`（v3 waiting 新增项只进了 `.mjs`）；反向差异为 policy/units 出口（预期）。
- 建议：加一条仓级/包内机检（从两份文件解析 export 名，断言 v3 waiting 名单一致），或让 `contract.mjs` 从 `pi-auto-core/contract` 生成；不建议直接把全部 policy 出口塞进 `.mjs`（会扩大发布 ABI）。

## 4. 仓级卫生（R7，当前 `proj-audit --check` 已红）

`cd /home/xuqianhui/pi-plugins && proj-audit --check` → rc=1，输出：

- `WARN docs-orphan`: `docs/capabilities.md`、`docs/night-ops.md`、`docs/ownership.md` 未被 README/INDEX/AGENTS 收录（实际 `docs/ownership.md` 只在 `scripts/README.md` 被引用；根 `README.md` 无链接）。
- `WARN tool-undocumented`: `scripts/cleanroom/check-clean-install.sh` 文件名未出现在任何文档/CI。
- 修法：根 `README.md` 增加 3 个 docs 链接（一行一个即可），`scripts/README.md` 补 `cleanroom/check-clean-install.sh` 一行契约说明。
- 另：根目录忽略物 `pi-plugins-0.0.0.tgz`（3.7 MB）与 `__pycache__/`（56 KB）可删（均已被 `.gitignore` 忽略，不在 git 对象里）；`.pi/plans` 2.4 MB、`archive/` 11 MB 为已跟踪历史材料，不建议在重构批清理。

## 5. 不建议动 / 刻意保留

- `pi-wechat-gateway/src/vendor/**`（3251 行）：上游 `openclaw-weixin` 闭包，有 `vendor-probe.ts` 面校验；不就地重构，升级走整体替换。
- `pi-taskboard/src/core/callback.mjs:191-265` 的同步 HTTP（`spawnSync(node -e fetch)` + `Atomics.wait` 退避）：为保持「写路径同步可丢旁路」契约，单值测试锁了阻塞上界（`callback.test.mjs:330`）；只有明确接受异步 commit 后投递时再改，否则只作为已知代价记录。
- `pi-auto/src/units/session/idle.ts:1-45` 的 idle 轻推（`@deprecated`，默认 0）与 `switch.ts:133-136` 的 `handoff` 旧 action（14 天零命中后删）：属于已公告的兼容窗口，按版本政策删，不混入本轮重构。
- `pi-auto-lease/src/lease.ts` 的严格端点门槛（`PI_HUB=1`+URL+TOKEN，不读 listen.json）与 `pi-hub-client` 的宽松解析是两种语义，保留。
- `pi-taskboard/src/boot/hub.mjs` 对 `pi-hub-client` 的薄适配（保留 `{ok,status,data}` 形状）与 `pi-plugin-kit` 对 `pi-auto-core` 的薄委托：前轮 G5 棘轮已认可，勿再下沉。

## 6. 建议批次

1. **批 1（低风险、可观测收益）**：R7（文档链接，清 proj-audit NEW）→ R4a/R4b/R4e/R4f（纯去重）→ R1/R2/R3（pump/boot 热路径）。
2. **批 2（结构，逐项独立提交 + reviewer）**：R4d+R5 drainInbox → R5 boot/run → R5 cli/main → R5 guard/selfCheck → R5 provider。
3. **批 3（契约）**：R6 导出漂移机检；再评估 R5 wake-offline/pumpOnce 拆分。
