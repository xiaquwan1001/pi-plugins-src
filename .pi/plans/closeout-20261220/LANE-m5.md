# LANE-m5 —— 全局自动状态审计 + 规划草案/框架设计（只读）

**角色**：researcher（只读调研/设计）｜**日期**：2026-12-20｜**写面**：`.pi/plans/auto-state-framework-20261220/**`、`.pi/plans/closeout-20261220/LANE-m5.md`（另按父会话要求写 subagent-artifacts 报告，不属仓内）
**未做**：未改产品代码/配置/生产状态；未写 `~/.pi/agent/state`（所有 fixture 都在 `/tmp`/缓存临时目录）；未 commit/tag/push；未动 hub/systemd。
**产出**：
- `.pi/plans/auto-state-framework-20261220/PLAN.md`（目标/范围/分阶段路线/待拍 Q1..Q10/验收）
- `.pi/plans/auto-state-framework-20261220/FRAMEWORK.md`（框架：分层/每类 schema 版本/单一真源与写方/生命周期与 GC/迁移兼容/观测 self-check/失败降级/hub 契约关系/测试阴控）
- 本报告

> 所有生产读数均为 **2026-12-20 16:23 +08:00** 左右只读快照；活会话持续写盘，数字随时间变，复算命令见 `FRAMEWORK.md §12`。

## 1. 审计摘要

`~/.pi/agent/state/auto/**` 现状可概括为**「单根 + 多写方 + 只有会话启动才触发的碎片化 GC」**：

1. **活跃态（session/timers/bg/waiting 在线投影）**：身份校验（`pid+procStart`）、原子写（`kit/src/atomic.mjs:19-38`）、读侧 fail-open 做得细；session 唯一写口被测试锁死（`pi-auto.test.mjs:1151-1154`）。
2. **离线/持久意图面**：`waiting/by-session` 已实现（contract v3）但**当前目录不存在**；`pruneWaiting` 只导出、**全仓无生产调用者**（`grep` 生产调用=0，仅 `waiting.mjs:473`/`contract.mjs:267`/`index.mjs:81` 等导出与测试），导致死信封永留。
3. **归档/外部面缺生命周期**：`takeover`（外部 handoff-watch 写）79 claims（最老 237.8h≈9.9 天）、`audit.log` 942,894B **无轮转**；`boot-consumed` 17 文件最老 9.7 天、`boot-done` 28 文件最老 6.4 天、`bg/` 10 目录无索引且 2 个无 `rc`——均无 TTL/GC；`audit.log` 有 1 行 768 字节 NUL 坏行。
4. **坏件永积**：`session-*.json` 9 个里 **4 个 0 字节**；`pruneDeadSessionStates` 对读不出 JSON 的件 `if (!disk) continue`（`state.mjs:52-53`），且测试有意锁「坏 JSON 保留」（`pi-auto.test.mjs:1156-1169`）→ 零字节/坏件既不当死删也不隔离，永久累积。
5. **写方登记漂移**：`docs/ownership.md:68` / `boundary-gates.mjs:99-115` 只登记 4 个仓内 writers（`pi-auto / pi-auto-timer / pi-auto-bg / pi-auto-boot`，G2 实测 `roots=9 violations=0`）；实际写 `state/auto` 的还有经 core 助手写 `waiting/**` 的 **pi-mailbox / pi-taskboard**，以及写 `takeover/allow.json`、`*.claim`、`audit.log`、`.lock` 的**仓外 handoff-watch**。
6. **遗留物**：`config.json`（无代码写方/读者；bak 有 `defaultOn:true`、现行缺该键）、`heartbeat/`（空、378h、无 writer）、`next.archived-20261219/`（手工归档）、`tmp_r11-boot-probe-*`（测试遗留）混在状态根。
7. **契约边界**：hub 只经 `pi-auto-unattended/contract`（`AUTO_API_VERSION=3`，`contract.mjs:36`；`pi-hub-server/src/auto-status.mjs:19,372-390`）读 live 会话，不直读 `state/auto`；离线 `waiting/by-session` hub 不可见（wake 协议 A3/Q5 已记）。任何路径/版本/GC 变更需同步 hub/handoff-watch/pi-source-gate 契约面，故建议**冻结路径**、P1/P2 原地做版本/隔离/GC，P3 才议布局与契约 v4。

## 2. 实测读数（采样 2026-12-20 16:23 +08:00；只读命令）

| 读项 | 读数 |
|---|---|
| `bg` | 112K，18 文件，10 目录；**索引 `bg/*.json` = 0**；2 目录无 `rc`（`bg-mxu7untv-6f1f` out.log 0B；`bg-mxudyzst-2d83` out.log 17B）；目录年龄 2.6–22.8h（<24h，尚未够 `DEAD_JOB_DIR_AGE_MS`） |
| `boot-consumed` | 108K，17 文件，8 目录；最老 9.7 天；含 `tmp_r11-boot-probe-10739a39` |
| `boot-done` | 116K，28 文件；最老 6.4 天 |
| `heartbeat` / `next` / `timers` | 0 文件（`heartbeat` mtime 378h 前；`next` 空；`timers` 空） |
| `next.archived-20261219` | 2 文件 / 12K（手工归档，无代码 owner） |
| `takeover` | 1.3M，84 文件 = 79 `.claim` + `allow.json`(583B,0600) + `allow.json.bak-taskboard-wire`(233B) + `audit.log`(**942,894B**) + `trigger`(25B) + `.lock`(0B)；claims 最老 **237.8h**、最新 7.1h；allow.json 6 工作区 enabled、`defaultEnabled:false` |
| `waiting` | 1 文件 `1272361.json`（122B，0600）：`pid=1272361` **/proc 不存在**、`entries:[]`、sessionId `d82cd76a…`、3.3h 前；`waiting/by-session/` **不存在** |
| `audit.log` | 248,288B / 1977 行；轮转件 2 个：`audit.log.3223350`(2,097,244B, Dec 19) / `audit.log.3477206`(2,097,249B, Dec 16)；**坏行 1 条**：offset 72687 起 768 字节 NUL；权限 0664 |
| `session-*.json` | 9 文件：5 可解析（活 pid + procStart 匹配）；**4 个 0 字节**（`session-327257/3880646/3880654/3880655`，mtime Dec 17 23:29 / Dec 19 23:58） |
| 权限分布 | `find . -maxdepth 2 -type f -printf '%m\n' | sort | uniq -c` → `600×3、644×80、664×46` |
| `config.json` | 135B；`{version:1, installedAt, daemonRemindedAt, daemonOk:false}`；`.bak-20261219` 156B 含 `defaultOn:true`；仓内 grep 无写方/读者 |
| 写方登记 | `docs/ownership.md:68` 写方 4 个（pi-auto/timer/bg/boot）；`node tools/boundary-gates.mjs g2` → `G2 roots=9 violations=0`（漏 mailbox/taskboard/handoff-watch） |
| `pruneWaiting` 生产调用 | `grep`（排除 node_modules/test/导出实现）**0 命中** |
| 相邻根（边界参考） | `~/.pi/agent/mailbox/pending/` 0 文件 + 1 空目录 `de83077b…`；`inbox/` 5 个 `.dropped` + 16 pid 目录；`presence/` 11 文件（4 活 / 7 死 pid 残留）；`~/.pi/agent/state/agent-handoff/briefs/` 168 文件 / 1.5M（最老 2026-11-27）、`audit.log` 93K |

**代码锚点（复核用）**：
- 根/路径：`pi-auto-core/src/paths.mjs:41-46,48-50,58-64,67-70,92-101`
- session 写/清：`pi-auto/src/units/session/runtime.ts:126-131`；`pi-auto/extensions/pi-auto.ts:231-232,262-263`；`pi-auto-core/src/state.mjs`（`state.mjs:21-23,37-63`，坏件跳过 `:52-53`）
- timer：`pi-auto-timer/src/store.ts:107-137,149-161,180-214,222-245`
- bg：`pi-auto-bg/src/store.ts:175-187,193,206-261,269-294,300-329`；`pi-auto-bg/src/index.ts:130-243,366-402`
- boot：`pi-auto-boot/src/units/boot/index.ts:79-113,170-180`；`pi-auto/src/units/session/boot-done.ts:56-63`
- waiting：`pi-auto-core/src/waiting.mjs:60-65,110-145,197-220,356-386,398-424,427-461,473-492`；`contract.mjs:36,97-124,166-252`
- takeover：外部 `~/.pi/agent/bin/handoff-watch` → 实际 `handoff-watch:149-151,236-264,313-321,681-683,704-723,773-800`
- 审计轮转：`pi-plugin-kit/src/log.mjs`（`log.mjs:5,52-72,83-102,116-126`）；`pi-auto-core/src/paths.mjs:78,92-101`
- 契约/hub：`pi-auto-core/contract.mjs`（`contract.mjs:36`）；`/home/xuqianhui/pi-hub/pi-hub-server/src/auto-status.mjs:19,372-390`

## 3. 正控 / 阴控（框架判据 / 坏样本视角）

> 设计 lint 也要正/阴控：正控证明「机制按设计工作」，阴控用坏样本证明「当前缺口会被判据抓到（修前应为红）」。本轮实际在临时目录跑了一次只读 fixture（`node /tmp/m5-fixture-test4.mjs`，租户 `PI_AUTO_AGENT_STATE` 指向 `/home/xuqianhui/.cache/pi-tmp/m5-state4-*`；只读复制生产坏样本 + 合成夹具；**不写生产**；采样 2026-12-20 16:22–16:23）。

### 3.1 正控（通过）
| 正控项 | 实测结果 |
|---|---|
| 死 pid 非空 session 回收 | `pruneDeadSessionStates()` → `{"removed":1}`（合成 `session-777001.json` 被删） |
| 活 pid + procStart 身份匹配保留 | `session-1.json`（pid 1 活，`procStart(1)=10`）保留；fixture 前次用 `live copies` 时被移除的只是期间已退出的会话 |
| 读侧 fail-open | `describeSession({pid:777001})` → `found:false, problem:"no-state"`，不抛 |
| `pruneWaiting` 死封套/坏件/过期清理 | `{"removedFiles":5,"prunedEntries":1}`：死 pid `777999.json`、活 pid 错 procStart `777998.json`、`by-session/s-expired.json`、`s-empty.json`、坏 JSON `s-bad.json` 被清 |
| 有效等待不误删 | 活 pid 信封 `<selfPid>.json` 的未到期条目 `keep` 保留；`by-session/s-future.json` 未到期保留 |
| G2 当前基线 | `G2 roots=9 violations=0`（但见阴控 #6） |

### 3.2 阴控（坏样本 → 判据命中，现况红/待修）
| 阴控项（坏样本） | 实测/证据 | 对应框架判据（FRAMEWORK §11.2） |
|---|---|---|
| 零字节 session：`pruneDeadSessionStates` 不删也不报 | fixture 中复制生产 `session-327257.json`（0B）**仍在原地**；`describeSession` 只给 `problem:"no-state"`（与「无状态」不可区分）；代码 `state.mjs:52-53` | #1/#2 红（无 quarantine/无观测） |
| 未知版本等待箱被当已知读 | 合成 `by-session/s-v99.json`（`contractVersion:99`）被 `readWaitingEntriesForSession` 原样读出 `entries:[…ref:"v99"]`；代码 `waiting.mjs:120,141` 用 `Number(...)||3` 无校验 | #3 红 |
| 死 waiting 信封永留（无生产调用） | 生产 `waiting/1272361.json`（pid 已死、entries 空）；`pruneWaiting` 生产调用 grep=0 | #5 红 |
| 零索引 bg 孤儿 + 无 rc 现场 | `bg_dirs=10, bg_index=0`；`bg-mxu7untv`/`bg-mxudyzst` 无 `rc`；超时/杀进程保底仅在活进程 poller（`bg/index.ts:169-200`） | #6 红（GC/审计缺；[推断] owner 死后无人杀） |
| takeover 无界 | 79 claims（最老 237.8h）、`audit.log` 942,894B 无轮转（`handoff-watch:236-244` 裸 append、`:247-264` 全读）；成功不 drop claim（`:773-800`） | #7 红 |
| 写方登记漏 3 方 | ownership/G2 只列 4 仓内包；pi-mailbox/pi-taskboard 经 core 写 waiting、handoff-watch 写 takeover 未登记（`docs/ownership.md:68`；`boundary-gates.mjs:99-115`） | #8 红（只看 ownership 的自检必漏） |
| 审计坏行/NUL | `audit.log` offset 72687 起 768 字节 NUL（1 行）；无 doctor 统计 | #10 红（观测缺口；NUL 与 Dec 19 23:58 的 0B session 时间相邻，属 [推断] 未证实同源） |
| 遗留物无 owner | `config.json`(+bak) 无代码读写；`heartbeat/` 空 378h；`next.archived-20261219` 手工；`tmp_r11-boot-probe-*` 测试残留 | #2/#8 信息项（需 Q7 裁定） |

## 4. 框架要点（详见 FRAMEWORK.md）

- **冻结现行路径（Q1 建议）**：跨仓契约面（hub contract / handoff-watch / pi-source-gate / mailbox+taskboard 写助手）使路径迁移成本高收益低；P1/P2 原地做版本/quarantine/GC，P3 才议布局 v2。
- **三层 GC 触发**：T1 会话终态即时、T2 `session_start` 扫描（现有；补 `pruneWaiting`+quarantine TTL）、**T3 新增全局 `auto-state gc`**（systemd timer 每小时；`--dry-run` 默认、幂等、预算、全审计）——解决「无会话启动就永不清理」。
- **先自检后清理**：只读 `auto-state doctor`（JSON + `--strict` + `--selftest` 正/阴控）；写方登记与 `STATE_ROOTS` 双向对拍；未知版本/活身份/in-flight claim/被引用 bg 一律不删。
- **坏件先隔离**：`quarantine/`（原子 rename+`state-quarantined` 审计+7d TTL），把「坏 JSON 保留=永积」变为「可追回 + 有界」；修现有测试期望而不破保守方向。
- **外部状态收口（Q3）**：`handoff-watch` 的 claims TTL、`takeover/audit.log` 轮转与全读表演进；`takeover/allow.json` 保持 `version:1` 与 `pi-source-gate` fail-closed 契约。
- **hub 契约**：P1/P2 不改 `AUTO_API_VERSION=3`/`describeSession` 输出/reaper；离线 waiting 可见性（A3/Q5）走 additive v4（Q6 待拍）；GC 与读侧同口径（`validExpectWake`+30min），绝不删未过期 waiting/未 drain pending。

## 5. 建议实施顺序（给父会话）

1. **P1-1 只读 doctor + P1-4 `pruneWaiting` 接生产调用 + P1-3 quarantine（覆盖零字节）** —— 最小、风险最低、立刻解决「死 waiting/零字节永积 + 无观测」；须先随 m3 的 `pi-auto-core 0.4.0` 发布/安装使 `pruneWaiting` 真落到运行面。
2. **P1-2 版本字段 + P1-5 ownership/G2 补齐** —— 防未知版本误读与写方漂移，改动纯 additive。
3. **P2-1 全局 GC 调度 + P2-3 保留期** —— 有 doctor 基线后再开 `--apply`，先 `--dry-run` 取证。
4. **P2-2 handoff-watch 收口 + P3 可选布局/契约 v4** —— 涉及仓外脚本与 hub 协议，需 Q3/Q6 拍板。
5. 任何实施 lane：隔离 fixture 正/阴控 + `driver --dry-run` 零写断言 + `gate` rc=0；生产 `--apply` 需用户单独授权。

## 6. 待拍问题（Q1..Q10）

见 `PLAN.md §5`（摘要：Q1 冻结路径 vs 迁移；Q2 GC 调度 owner；Q3 handoff-watch 归属；Q4 零字节处置；Q5 保留期数字；Q6 hub v4 离线观测；Q7 遗留物处置；Q8 waiting RMW 锁；Q9 audit 单文件 vs 拆分；Q10 doctor 是否常设门）。

## 7. 门禁

```
$ bash .pi/plans/closeout-20261220/gate.sh --lane m5
== closeout-20261220 ==

[5] m5 全局自动状态框架
PASS m5 auto state framework

SUMMARY pass=1 fail=0 skip=0
gate 退出码：0
```

（实际执行命令与输出见下节「gate 记录」；lane 写面核对：仅新增/修改 `.pi/plans/auto-state-framework-20261220/{PLAN.md,FRAMEWORK.md}` 与 `.pi/plans/closeout-20261220/LANE-m5.md`；未动产品代码/配置/生产状态。）

### gate 记录
- 命令：`bash .pi/plans/closeout-20261220/gate.sh --lane m5`
- 结果：rc=0；`PASS plan-md`、`PASS framework-md`、`PASS m5-report`。
- 结论：**gate 退出码：0**
