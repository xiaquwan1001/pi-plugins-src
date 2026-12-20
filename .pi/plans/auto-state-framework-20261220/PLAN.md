# auto-state-framework-20261220 —— 全局自动状态规划草案与框架设计

**状态**：draft（lane m5，2026-12-20；只读调研 + 设计，不改产品代码/配置/生产状态）
**用户口径**：「全局自动状态可以规划草案并设计框架」（本轮只出 PLAN + FRAMEWORK，不实施）
**基线**：`/home/xuqianhui/pi-plugins`（HEAD `514230c`，工作树含其它 lane 在途改动，本 lane 只写本目录）
**只读对象**：`~/.pi/agent/state/auto/**`、相关读写代码（`pi-auto-core` / `pi-auto` / `pi-auto-timer` / `pi-auto-bg` / `pi-auto-boot` / `pi-auto-lease` / `pi-taskboard` / `pi-mailbox` / `pi-agent-handoff` / `pi-source-gate`）、仓外 `~/.pi/agent/bin/handoff-watch`、`pi-hub` 只读契约面
**配套文档**：[`FRAMEWORK.md`](./FRAMEWORK.md)（建议框架）、[`../closeout-20261220/LANE-m5.md`](../closeout-20261220/LANE-m5.md)（审计读数与门禁报告）

---

## 1. 目标

把目前**散落在 `~/.pi/agent/state/auto/**`、由 4 个仓内包 + 1 个仓外脚本 + 2 个经 core 助手写入的包共同维护、GC 触发点各写各的**全局自动状态，收口成一个可审计、可复算、可渐进迁移的框架设计：

1. 每类状态的**真源 / 唯一写方 / 读者 / 生命周期 / GC / 版本**在一张表里说清（当前实况 + 目标状态）。
2. 给出**分层目录、schema 版本规则、GC 触发模型、坏件隔离、观测 self-check、失败降级、与 hub contract 的关系**。
3. 给**分阶段路线**（每阶段有明确写面、验收、阴控）与**待用户拍板的问题**，不实施、不伪称已落地。
4. 审计读数全部带 `file:line` 或只读命令/复算命令，可在任意时刻重跑复算（时间敏感读数标采样时刻）。

非目标（本轮不做）：不改 `pi-auto*`/`pi-mailbox`/`pi-taskboard`/`pi-agent-handoff` 源码；不改 `handoff-watch`；不移动/删除任何生产状态文件；不 commit/tag/push；不动 hub/systemd；不开启 `PI_TASKBOARD_WAKE_OFFLINE` 等开关。

## 2. 范围与边界

| 在范围内 | 不在本轮范围（后续阶段另立计划） |
|---|---|
| `~/.pi/agent/state/auto/**` 全量盘点（session/timers/bg/waiting/next/takeover/heartbeat/boot-consumed/boot-done/audit.log/config 等） | 真正实施代码改动（P1+ 另立实施 lane，按现有 lane 写面纪律） |
| 写方/读者/生命周期/GC/并发/坏件/孤儿/观测缺口 | 生产状态清理/迁移执行（需用户单独授权） |
| 建议框架（目录/版本/GC/自检/降级/hub 契约关系/测试阴控） | 改 hub 契约（离线 waiting 可见性 = 待拍 Q5/Q6） |
| 相邻根只做边界读数（mailbox pending、agent-handoff briefs、taskboard state）用于判边界 | taskboard/taskboard 回调、wake 实现、版本发布（属 m2/m3/m4 等其它 lane） |

## 3. 现状基线（摘要；逐项证据见 FRAMEWORK §2 与 LANE-m5.md）

采样：**2026-12-20 16:23 +08:00**（`~/.pi/agent/state/auto`；运行中会话持续写盘，读数为该时刻快照）。

- 目录体量：`takeover` 1.3M（84 文件：79 `.claim` + `allow.json` + `allow.json.bak-taskboard-wire` + `audit.log` 942,894B + `trigger` + `.lock`）、`bg` 112K（10 目录 / 18 文件，**0 个索引**）、`boot-consumed` 108K（17 文件 / 8 目录）、`boot-done` 116K（28 文件）、`handle` 0（`heartbeat`/`next`/`timers` 全空）、`waiting` 1 文件（`1272361.json`，pid 已死，`by-session/` 不存在）、`audit.log` 248,288B（1977 行；轮转件 2 个各 ~2MiB）。
- `session-*.json` 9 个：**4 个 0 字节**（`session-327257/3880646/3880654/3880655`，坏 JSON）+ 5 个可解析（活会话，含 `procStart`）。
- 已实测的**坏样本/孤儿**：零字节 session 永不被清（`state.mjs:52` `if (!disk) continue`，且测试 `pi-auto.test.mjs:1156-1169` 有意锁「坏 JSON 保留」）；死 `waiting/1272361.json` 永不被清（`pruneWaiting` 无生产调用者）；`takeover/*.claim` 最老 237.8h（~9.9 天）、无 GC；`takeover/audit.log` 942KB 无轮转；`bg/` 无索引 + 2 个目录无 `rc`；`audit.log` 有 1 行 768 字节 NUL 坏行；`config.json`/`heartbeat`/`next.archived-20261219` 为无代码 owner 的遗留物。
- 所有权漂移：`docs/ownership.md:68` + `tools/boundary-gates.mjs` 的 `state/auto` writers 只登记 `pi-auto / pi-auto-timer / pi-auto-bg / pi-auto-boot`（G2 实测 `roots=9 violations=0`），但实际写入面还包括经 core 助手写 `waiting/**` 的 **pi-mailbox / pi-taskboard**，以及写 `takeover/allow.json`、`takeover/*.claim`、`takeover/audit.log`、`takeover/.lock` 的**仓外 handoff-watch**。
- 契约现状：`AUTO_API_VERSION = 3`（`pi-auto-core/contract.mjs:36`）；hub 只经 `pi-auto-unattended/contract` 的 `describeSession` 读（`pi-hub-server/src/auto-status.mjs:19,372-390`），不直读 `state/auto`；离线 `waiting/by-session` 对 hub 不可见（wake 协议 A3/Q5 已记）。

## 4. 分阶段路线

> 原则：**先可观测、再版本化/隔离坏件、再清积压/接全局 GC、最后才动布局与契约**。每阶段独立可回滚，不要求先完成上阶段才可观察。

### P0（已完成，本轮）：只读审计 + 设计
- 产出：本 `PLAN.md` + `FRAMEWORK.md` + `LANE-m5.md`。
- 门：`bash .pi/plans/closeout-20261220/gate.sh --lane m5` rc=0（本 lane 唯一门）。

### P1：自检 + 版本可辨认 + 坏件隔离（最小侵入，不改路径/不改 hub 契约）
- **P1-1 只读 `auto-state doctor`**：新模块/CLI（建议放 `pi-auto-core` 纯只读导出，如 `state-audit.mjs`，CLI 走 `pi-auto-core/scripts` 或任务板只读子命令）输出 JSON：各类计数/大小/年龄、坏 JSON、零字节、死 pid/procStart 不匹配、版本分布、GC 候选；`--strict` 对异常 exit 1；`--selftest` 用隔离 fixture 跑正/阴控。**只读、零写盘**，可直接对生产取样。
- **P1-2 版本化（additive）**：`session-<pid>.json` 加可选 `schemaVersion:2`（缺省按 v1 读）；`bg/<id>/meta.json`（`schemaVersion:1`，含 `id/pid/procStart/sessionId/startedAt/deadlineAt/ownerPid/ownerProcStart`）与索引同写；`takeover/*.claim` 可选 `schemaVersion`；统一规则「每类信封只有一个版本字段」。未知版本**不删不覆写**，读侧 fail-open 并落审计 `state-version-unknown`。
- **P1-3 坏件隔离（quarantine）**：`state/auto/quarantine/` + 原子 rename + 审计 `state-quarantined`（带 reason/size/mtime/原路径）；先覆盖零字节/坏 JSON 的 `session-*.json`、`timers/*.json.bad`（现仅死 pid 才清，见 `timer/store.ts:222-245`）、坏 `boot-done`；quarantine 自身 7d TTL。**方向：先隔离可追回，不直接 rm**。
- **P1-4 waiting 真正接 GC**：在生产调用点调用现成 `pruneWaiting(autoRoot(),{now})`（已在 `waiting.mjs:473-492` 实现）：`session_start`（pi-auto 入口）+ 全局 GC 入口双调；不动读侧语义（`validateExpectWake` + 30min grace 已冻结）。
- **P1-5 所有权表与 G2 补齐**：`docs/ownership.md §2` 与 `tools/boundary-gates.mjs#STATE_ROOTS["state/auto"]` 增列实际写方（`pi-mailbox`/`pi-taskboard` 经 core helper；外部 `handoff-watch` 显式登记为 external writer 或建 `state/auto/OWNERS.md`），negative mutation：删登记后 G2 必红。
- 写面（实施阶段建议）：`pi-auto-core/**`（新只读 audit + 版本/隔离 helper）、`pi-auto/**`（session_start 调用）、`pi-auto-timer/**`、`pi-auto-bg/**`、`pi-auto-bg/**`、`pi-auto-boot/**`、`docs/ownership.md`、`tools/boundary-gates.mjs`、各包 `test/**`。**不改** `pi-mailbox`/`pi-taskboard` 写路径（只调用统一 helper）。
- 验收：doctor 生产只读基线输出；fixture 正控（活/有效件保留、死件/坏件入隔离或删）+ 阴控（零字节不静默当 no-state、v99 不误读、活 pid+同 procStart 不误删、有效 waiting 不误删）；`node --test pi-auto-core/test/*.test.mjs` 全绿；G2 增列后 `violations=0`；`gate` rc=0；无任何路径迁移、`AUTO_API_VERSION` 仍 3。

### P2：全局 GC 调度 + 久积归档与外部状态收口
- **P2-1 全局 GC 触发**：新增 `auto-state gc --dry-run|--apply`（实现复用 doctor/各包 prune：`pruneDeadSessionStates`、`pruneDeadTimerFiles`、`pruneDeadBgJobs`+`pruneDeadBgDirs`、`pruneWaiting`、quarantine TTL、boot-consumed/boot-done/handoff briefs 保留期、takeover claims 保留期、审计轮转件保留期），由 systemd user timer 每 1h 跑一次（建议独立 `auto-state-gc.timer`，或先复用 `taskboard-pump.timer` 15s 拍里每 1h 门一次——**待拍 Q2**）；要求：单实例 flock、仅删除可证明死亡/过期项、全部删除写审计（`dryRun` 也输出 JSON 汇总）、GC 预算上限（单次扫描文件/字节上限）。
- **P2-2 外部 `handoff-watch` 状态收口**（需 owner 授权）：`takeover/audit.log` 改用 `appendAuditLine`/`rotateLogUnique` 轮转（现 `handoff-watch:236-244` 裸 append、`:247-264` 每次全读）；`*.claim` 加保留期（建议 7d 后 `takeover-claim-pruned` 审计删除；保留 30min 冷却判据不变）；`allow.json` 备份/手工件移出或清理；`next.archived-*`、`config.json(.bak)`、`heartbeat/` 按用户裁定归档/删除。
- **P2-3 保留期落地**（建议值见 FRAMEWORK §6，待拍 Q5）：`boot-consumed` 30d、`boot-done` 7d（幂等窗口已过）、`quarantine` 7d、`agent-handoff/briefs` 30d 或总量上限、`audit.log.*` 保留 7d 改在每次 append 检查（现只在轮转时 prune，流量低时旧轮转件永留）。
- 验收：隔离 fixture `gc --apply` 正控（清死留活、幂等二次 0 删除、dry-run 零写）+ 阴控（live/valid 不删、未知版本不删、引用中 bg 目录不删、未到期 waiting 不删）；生产只允许 `--dry-run` 出基线，不 apply；audit 有 `gc-*` 行；`gate` rc=0。

### P3（可选）：布局迁移与契约扩展
- **P3-1**（可选，收益低优先不做）：把 `session-<pid>.json` 等迁到 `sessions/`、`takeover/{claims,logs}`、`archive/boot-*`、`logs/audit.log` 等目标布局；必须双读一期 + 单期双写 + `meta/layout.json` 记录 + rollback 开关；`PI_AUTO_AGENT_STATE` 隔离测试。
- **P3-2（需双方新裁定）**：若 hub 要观测离线 waiting 或 GC 健康计数，走 additive `AUTO_API_VERSION=4`（`describeSession({pid:null, sessionId})` 读 by-session；不暴露 `ref`/`deadline`；不改 reaper 判据）——承接 wake 协议 Q5/Q10。
- 验收：旧读方全部兼容（旧客户端只见旧字段）；hub 契约对拍；回滚演练；阴控：未知版本/旧路径双读冲突必须报错不猜。

## 5. 待拍问题（需用户/owner 决策）

| # | 问题 | 选项 | 建议 | 影响 |
|---|---|---|---|---|
| Q1 | 是否迁移文件路径（`sessions/` 等）？ | ①仅原地加版本字段（冻结路径）②P3 双读双写迁移 | **①**（收益低、风险高；hub/handoff-watch/mailbox/taskboard 现路径都是契约面） | 若迁移=跨 3 仓+1 脚本协调 |
| Q2 | 全局 GC 的调度 owner | ①扩 `taskboard-pump.timer`（每 1h 门）②新建 `auto-state-gc.timer` | **②**（职责清晰；pump 15s 拍与 GC 解耦）；可先 ① 过渡 | 决定是否动 systemd unit |
| Q3 | 仓外 `handoff-watch` 状态（takeover）归属 | ①纳入框架，改脚本加轮转/claim TTL ②仅文档声明为 external writer，保留现状 | **①**（现状 79 claims/942KB 已证实无界增长） | 需 owner 授权改 `~/.pi/agent/bin/handoff-watch` |
| Q4 | 零字节/坏 JSON session 文件处置 | ①移动 quarantine + 7d 清理 ②直接删（改现有测试口径）③维持保留 | **①**（不破 `pi-auto.test.mjs:1156-1169`「坏 JSON 不删」的保守口径，同时解除永积） | 需改测试期望为「进 quarantine」 |
| Q5 | 各保留期数字（boot-consumed/boot-done/claims/briefs/quarantine） | 建议 30d / 7d / 7d / 30d 或 1.5M cap / 7d | 先按建议值，可由 env 覆盖 | 影响磁盘与可追溯性 |
| Q6 | 离线 waiting/GC 统计是否暴露给 hub | ①保持 v3 隐藏 ②新增 v4 additive（§P3-2） | 可先不做；P1/P2 纯插件内闭环 | 若做需 hub 侧同步与协议裁定 |
| Q7 | 历史遗留（`config.json(.bak)`、`heartbeat/`、`next.archived-20261219`、`tmp_r11-boot-probe-*`、manually archived） | ①归档到 `archive/` 后清 ②直接删 ③不动 | **①**（先归档留证） | 需用户授权 |
| Q8 | waiting 双轨并发写（by-session RMW 丢更新风险） | ①引入文件锁/重试 ②强制单写方路由 ③接受现状 | 先做 ②+doctor 检测跳变；再评估 ① | 影响 mailbox/taskboard 写路径 |
| Q9 | `audit.log` 是否按写方拆分 | ①继续共享单文件（2MiB 轮转）②拆 `audit/<writer>.log` | **①**（共享便于排障；先修 NUL 坏行/保留期触发） | 拆分=改所有调用点与文档 |
| Q10 | 是否接受 doctor 成为常设只读门（CI/夜服） | ①常设只读信息 ②`--strict` 阻断 | 先 ① 观测，稳定后再 ② | 影响 `verify.sh`/夜服门 |

## 6. 验收

**本轮（m5）**：
1. `bash .pi/plans/closeout-20261220/gate.sh --lane m5` → `gate 退出码：0`（`PLAN.md`、`FRAMEWORK.md` 非空且含 `state/auto` 与生命周期/GC 关键词；`LANE-m5.md` 含 `gate 退出码：0` 与 `阴控`）。
2. 未改任何产品代码/配置/生产状态、未 commit/tag/push（写面仅本目录 + `LANE-m5.md`）。
3. 报告含：审计摘要、实测读数（带采样时刻）、正控/阴控（框架判据/坏样本视角）、复算命令。

**后续阶段（P1+，另立计划）**：
- P1：doctor 基线 + quarantine + `pruneWaiting` 接生产调用 + 版本字段 + owner/G2 补齐；fixture 正/阴控全绿；`node --test pi-auto-core/test/*.test.mjs` 与相关包测试绿；`AUTO_API_VERSION` 不变（3）；无路径迁移。
- P2：`gc --dry-run` 生产只读基线可见且无误报；隔离 fixture `--apply` 正/阴控通过、幂等；`audit.log` 有 `gc-*`；外部 takeove 轮转/claim TTL 经 owner 许可落地。
- P3（若获批）：双读双写迁移 + 回滚演练 + hub 契约 v4 对拍。

## 7. 复算命令（只读，采样值随运行时会变）

```bash
# 体量/计数（采样时刻：2026-12-20 16:23 +08:00）
cd ~/.pi/agent/state/auto
ls -la; for d in bg boot-consumed boot-done heartbeat next next.archived-20261219 takeover timers waiting; do printf "%-24s %s files=%s\n" "$d" "$(du -sh "$d"|cut -f1)" "$(find "$d" -type f|wc -l)"; done
echo "audit.log size=$(stat -c%s audit.log) lines=$(wc -l < audit.log)"
echo "session_files=$(ls session-*.json|wc -l) zero_byte=$(find . -maxdepth 1 -name 'session-*.json' -size 0|wc -l)"
echo "takeover_claims=$(ls takeover/*.claim|wc -l) takeover_audit_bytes=$(stat -c%s takeover/audit.log)"
echo "bg_dirs=$(find bg -mindepth 1 -maxdepth 1 -type d|wc -l) bg_index=$(find bg -maxdepth 1 -name '*.json'|wc -l)"
# 代码锚点
cd /home/xuqianhui/pi-plugins
nl -ba pi-auto-core/src/state.mjs | sed -n '33,63p'       # pruneDeadSessionStates：坏 JSON 跳过
nl -ba pi-auto-core/src/waiting.mjs | sed -n '466,492p'    # pruneWaiting
grep -rn "pruneWaiting" --include='*.mjs' --include='*.ts' . | grep -v node_modules | grep -v /test/  # 仅导出/实现/文档
nl -ba pi-auto-core/contract.mjs | sed -n '31,38p'         # AUTO_API_VERSION=3
grep -n "state/auto" docs/ownership.md | head -3          # owners 表
node tools/boundary-gates.mjs g2 | tail -1                 # G2 roots=9 violations=0
```

## 8. 风险与不做

- **不伪造已落地**：P1+ 全是建议路线；本轮未改代码，`pruneWaiting` 仍无生产调用、零字节仍会永积、takeover 仍无 GC/轮转。
- **时间敏感**：会话文件/audit.log 由活会话持续写；本文件所有数字注明采样时刻，不当绝对结论。
- **跨仓耦合**：`state/auto` 被 hub（经 contract）、`handoff-watch`（外部脚本）、`pi-source-gate`（allow.json）、`pi-peer-agent`/`pi-taskboard` 读取；任何路径/版本/GC 变更需协调，不能单仓改。
- **GC 的阴面**：删错 `waiting/by-session` 或未 drain 的 pending 会让 m2 唤醒丢件；因此 GC 必须只删「可证明死亡/过期」项，且用隔离 fixture 正/阴控锁死。
- **权限**：`state/auto` 文件权限混杂（600/644/664，`find` 实测 3 个 600、80 个 644、46 个 664）；写敏感内容（allow.json、waiting、boot-done text）时权限一致性属框架 P2 观测量，本轮仅记录不改。
