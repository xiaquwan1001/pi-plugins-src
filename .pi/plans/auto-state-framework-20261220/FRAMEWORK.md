# FRAMEWORK —— 全局自动状态框架设计草案（auto-state-framework-20261220 / lane m5）

**状态**：draft（只读调研 + 设计；未改任何产品代码/配置/生产状态）
**根**：`autoRoot = PI_AUTO_AGENT_STATE || <agentDir>/state/auto`（唯一解析入口 `pi-auto-core/src/paths.mjs:41-46#autoRoot`；默认 `<agentDir>=~/.pi/agent`）
**采样时刻**：所有生产读数均为 **2026-12-20 16:23 +08:00** 左右的只读快照（活会话持续写盘，数值随时刻变化；命令见 §12）
**配套**：`PLAN.md`（目标/路线/待拍）、`../closeout-20261220/LANE-m5.md`（读数与正/阴控报告）

标注约定：`[证据]` = 代码 `file:line` 或只读命令输出；`[推断]` = 基于证据的推论；`[建议]` = 框架设计选择，非现状陈述。

---

## 0. 一句话结论

`state/auto` 目前是**「单根 + 多写方 + 按会话启动触发的碎片化 GC」**：活跃状态（session/timers/bg/waiting 在线投影）读写/失败降级总体做得细（身份校验 `pid+procStart`、原子写、坏件 fail-open），但**跨进程/离线/归档面**（`waiting/by-session`、`next`、`takeover`、`boot-consumed`、`boot-done`、`audit.log` 轮转件、零字节坏件）缺统一生命周期与全局 GC，且**写方登记（ownership/G2）落后于实际写方**。建议框架 = **原地保路径 + 版本可辨认 + 坏件隔离 + 三层 GC 触发 + 只读 doctor 自检 + 外部写方登记**，分 P1（自检/版本/隔离/waiting GC）/P2（全局 GC/归档/外部收口）/P3（可选布局与 hub 契约 v4）推进。

---

## 1. 设计原则

1. **单一根、单一解析器**：所有自动状态都在 `autoRoot()` 下，禁止第二套默认路径；env `PI_AUTO_AGENT_STATE` 优先（隔离测试/演练用）。
2. **按类唯一写方（single writer per class）**：读者不升级成写者；共享写入只经 core 的写助手（`pi-auto-core` 是 `waiting/**` 的唯一实现 owner，调用方是登记写方）。
3. **读 fail-open、写原子、删 fail-safe**：坏 JSON/身份不匹配读侧当「没有」；写用 `<file>.<pid>.tmp`+rename（`pi-plugin-kit/src/atomic.mjs:19-38`）；GC 只删**可证明死亡或过期**的件，不确定的一律保留/隔离。
4. **版本可辨认、additive 演进**：每类磁盘信封有且只有一个版本字段；旧读方忽略新字段；未知版本不删不覆写、读侧按 legacy/absent 处理并审计。
5. **坏件先隔离（quarantine），不静默丢**：解析失败/零字节/孤儿现场 move 到 `quarantine/` 并留审计，保留可追回窗口，避免「坏 JSON 保留=永积」与「静默删=证据消失」两极。
6. **分层**：进程级易失状态 / 跨进程持久意图 / 历史归档与账本 / 锁与触发面 分层治理，不同层不同 GC 触发与保留期。
7. **观测先于清理**：先有只读 `doctor`（可复算、可 `--selftest`），再有 `gc`；所有删除写审计。
8. **契约边界不破**：hub 只经 `pi-auto-unattended/contract` 读（`AUTO_API_VERSION=3` 冻结）；`state/auto` 内部布局/版本/GC 属插件内政，hub 可见面变更走 additive 合约新裁定。

---

## 2. 现状审计（逐类：路径 / 信封版本 / 写方 / 读者 / 生命周期与 GC / 实测 / 缺口）

### 2.1 总览表

| 类别 | 路径（相对 state/auto） | 信封/版本 | 写方（代码锚点） | 读者 | 现行生命周期 / GC 触发 | 采样读数（16:23） | 主要缺口 |
|---|---|---|---|---|---|---|---|
| 会话状态 | `session-<pid>.json` | **无版本字段**（AutoState，`pi-auto-core/index.d.mts:6-27`） | **pi-auto**（唯一写口 `runtime.ts:126-131#saveState` → `state.mjs:21-23`；测试锁唯一写口 `pi-auto.test.mjs:1151-1154`） | pi-auto-core（`contract.mjs:97-104`）、pi-auto-lease、pi-auto-timer/bg（`state.mjs:87-100`）、hub 经 contract（`auto-status.mjs:372-390`） | 建：session_start/touch；删：`session_shutdown` 仅 `reason==="quit" && !keepAlive`（`pi-auto.ts:262-263`）；清死件：仅在**下次 `session_start`** 调 `pruneDeadSessionStates`（`pi-auto.ts:231-232`；`state.mjs:37-63`）；**坏 JSON/零字节直接跳过**（`state.mjs:52-53`） | 9 文件：5 活（可解析+pid 活+procStart 匹配）；**4 个 0 字节**（`session-327257/3880646/3880654/3880655`，最老 Dec 17 23:29） | 无版本字段；零字节/坏 JSON 永不被清；GC 依赖有会话启动；`keepAlive=true` 会话退出后状态留到下次启动 |
| 计时器 | `timers/<pid>.json`（+ `.bad` 现场） | `v:2` 信封（`{v,pid,procStart,entries[]}`；读侧兼容 v1 裸数组仅用于退休，`store.ts:37-44,107-137`） | **pi-auto-timer**（`store.ts:149-161#writeTimers`；`writeTimers([])` 即删文件） | pi-auto-core `contract.mjs:107-114`、pi-auto-lease、timer 自身 | 建：`auto_timer`/`/timer`；终态：到点 fire 后移除（`timer/index.ts:76-95`）、`off` 撤本会话非 shared（`:154-170`）、`session_shutdown reason=quit` 清空（`:201-206`）；清死件/坏件：`pruneDeadTimerFiles` 仅 `session_start`（`pi-auto.ts:224-225`，`store.ts:222-245`）；v1 退休 `retireLegacyTimers`（`store.ts:180-214`） | `timers/` 空（0 文件，目录 mtime 21.3h 前） | 无 `.bad` 清理于无会话时；坏件 salvage 只 rename+审计（`store.ts:87-99`），死 pid 的 `.bad` 只在下个 session_start 清 |
| 后台命令 | `bg/<pid>.json`（索引）+ `bg/<id>/{out.log,rc}`（现场） | `v:2` 索引（`{v,pid,procStart,entries[]}`，`store.ts:47-53`）；`BgJob` 含 `pid/procStart/sessionId/origin/deadlineAt/...`（`:14-42`） | **pi-auto-bg**（`store.ts:175-187#writeJobs`；目录/rc 由 `index.ts:366-402` spawn 写） | pi-auto-core `contract.mjs:117-124`、bg 自身、lease 计数 | 建：`auto_bg run`；终态：轮询 5s（`index.ts:130-243`）读 rc/超时杀/死 pid 结单；索引清死条：`session_start`→`bgPort.prune()`（`pi-auto.ts:228-229`，`store.ts:206-261`）；死索引文件回收 `referencedJobIds`（`:269-294`）；无人认领目录 >**24h** 删（`:193,300-329`） | `bg/` 10 目录 / 18 文件、**0 个索引**；2 目录无 `rc`（`bg-mxu7untv-6f1f` 0B 日志、`bg-mxudyzst-2d83` 17B 日志）；年龄 2.6–22.8h（均 <24h） | 无索引后目录变孤儿；超时保底只在活进程 poller（`:169-200`），owner 死后无人杀；目录 >24h 被删时可能对应仍在跑的脱离进程（`[推断]`，目录无 procStart/pid 可核） |
| 等待箱（在线投影） | `waiting/<pid>.json` | `contractVersion:3` 信封（`waiting.mjs:5-13,110-126`） | 经 core 助手：**pi-mailbox**（`pending.ts`、`mailbox-send`）与 **pi-taskboard**（`notify.mjs:46-64,160,202`、`tx.mjs:22-28`）+ 会话自身（core 写） | pi-auto-core `contract.mjs:220-224`、pi-auto-lease（`lease.ts` 扩展 `:29-35`）、hub 经 contract | 写 `writeWaitingForSession` 双写（`waiting.mjs:356-376`）；撤 `removeWaitingForSession` 双撤（`:379-386`）；读时剪过期（`:197-220`）；**`pruneWaiting` 已实现（`:473-492`）但全仓无生产调用者** | `waiting/` 仅 `1272361.json`：pid 1272361 **已死**、`entries:[]`、sessionId `d82cd76a…`、3.3h 前 | **死信封永留**（pruneWaiting 未接）；`waiting/by-session/` 目录不存在（当前无离线真源）；RMW 无锁（见 §5.3） |
| 等待箱（离线真源） | `waiting/by-session/<sessionId>.json` | `contractVersion:3`（`waiting.mjs:37-42,132-145`） | 同上（仅经 `writeWaitingForSession/removeWaitingForSession`） | core `readWaitingEntriesForSession`（`waiting.mjs:197-206`）→ `contract.mjs:222`；lease；**hub 看不到**（见 §10） | 空信封保留由 `pruneWaiting` 收（`waiting.mjs:316,427-461`），但未被调用 | 0 文件（目录不存在） | 版本字段不做校验：`Number(disk.contractVersion) || 3`（`waiting.mjs:120,141`）→ v99 也按 v3 读（fixture 实测，见 §11.4） |
| 下一批 marker | `next/<cwdTag>.json` | `version:1`（`marker.ts:59-83`；可选 v2 字段 taskId/attempt/stage/checkpoints） | **pi-auto**（`auto_switch off` + next；`switch.ts:200`，`marker.ts:105-127`）；删：pi-auto `on`/handoff（`runtime.ts:185-196`，`switch.ts:166`，`marker.ts:133-158`） | **仓外 handoff-watch**（`~/.pi/agent/bin/handoff-watch` glob `next/*.json`）、`pi-source-gate` 只读 allow（非 next） | pi-auto 写；handoff-watch 消费（成功/过期/stale-done 删 marker）、24h TTL（`handoff-watch` `MARKER_TTL_S`）；**生命周期跨两个 owner** | `next/` 空（0 文件）；`next.archived-20261219/` 2 文件（手工归档，非代码管理） | 裸 off/过期 marker 曾致 watcher 空转（`.pi/plans/forward-agent-noise-20261219.md` 记 167 次 skip）；手工归档目录混进状态根 |
| 接管控制面 | `takeover/allow.json` | `version:1`（`{version,defaultEnabled,workspaces[]}`；`handoff-watch:129-137`；只读 owner `pi-source-gate/index.mjs:27`） | **仓外 handoff-watch**（`write_allowlist` tmp+replace，`handoff-watch:132-137`） | handoff-watch、**pi-peer-agent**、**pi-taskboard**（经 `pi-source-gate` 解析，`pi-source-gate/index.mjs:68-70`），pi-source-gate | 手工 `--enable/--disable/--default`；fail-closed 坏文档=空表（`:102-112`） | 583B，6 工作区 enabled、defaultEnabled=false、0600；另有 `allow.json.bak-taskboard-wire`（手工备份） | ownership.md 只列了读方（`ownership.md:68` readers），未登记外部写方；备份残留 |
| 接管 claims/账本/锁/触发 | `takeover/*.claim`、`takeover/audit.log`、`takeover/.lock`、`takeover/trigger` | claim 为 JSON 无版本（`{at,cwd,pid,sessionId}`）；audit.log JSONL 无版本 | claim/audit/.lock：**handoff-watch**（`write_claim` O_EXCL `:704-717`；`append_audit` 裸 append `:236-244`）；`trigger`：**pi-auto**（`marker.ts:184-193`） | handoff-watch（`claimed` 判据 `:681-683`、冷却 `:313-321`、`recent_attempts` 全读 audit `:247-264`）；trigger 由外部 watcher/unit | 成功 handoff **不 drop claim**（`:773-800` 成功路径无 `drop_claim`），仅失败 drop（`:800,817,824`）；**claims 无 GC**；**audit.log 无轮转**；`.lock`/`trigger` 常驻覆写 | **79 claims**（最老 237.8h≈9.9d，最新 7.1h）；`audit.log` **942,894B**；`.lock` 0B（Dec 10）；`trigger` 25B | 无界增长；`recent_attempts` 每次全读 942KB→随年限线性变慢；claim 只有 mtime<30min 冷却语义，旧 claim 纯垃圾 |
| 开机简报归档 | `boot-consumed/<cwd-flat>-<cwdTag>/<ts>-INBOX.md` | 无 JSON 信封（markdown 文件；目录名由 `paths.mjs:67-70` 派生） | **pi-auto-boot**（rename 认领 CAS，`boot/index.ts:102-113`） | 仅人工（`boot-consumed` 可找回） | 认领即 rename 归档，**不回滚**（`boot/index.ts:12-18`）；**无 GC/保留期** | 8 目录 / 17 文件 / 108K；最老 9.7 天；含测试遗留 `tmp_r11-boot-probe-10739a39` | 无界；含 home 路径扁平名（隐私/噪音）；无版本/清理 |
| 干完播报幂等件 | `boot-done/<safe-sid>-<sha8>.json` | `version:1`（`boot-done.ts:56-63` 文件名规则；样本含 `{version,at,cwd,sessionId,slug,text}`） | **pi-auto**（`boot-done.ts:148+`；`off` 时 `PI_HUB_BOOT=1` 认领 `wx`） | 仅 pi-auto 自身幂等判据 | 成功保留；no-gateway/send-failed 释放认领可重试（`boot-done.ts:15-16`）；**无 GC** | 28 文件 / 116K；最老 6.4 天 | 幂等只需会话/短窗；无界且含播报正文（保留敏感文本） |
| 审计旁路 | `audit.log`、`audit.log.<pid>` | JSONL，无版本（`ts`+`kind`+字段） | **多写方**：pi-auto / pi-auto-timer / pi-auto-bg / pi-auto-boot（经 core `paths.mjs:92-101#audit` → kit `appendAuditLine`） | 人、排障、doctor | 追加；>2MiB rename 成 `audit.log.<pid>`（`kit/log.mjs:5,52-72`）；`<pid>` 历史保留 7d **但只在下次轮转时 prune**（`:83-102`） | 248,288B / 1977 行；轮转件 2 个各 ~2MiB（Dec 16 / Dec 19）；**坏行：offset 72687 起 768 字节 NUL（1 行）**；权限 0664 | 多写方共享无分片；低流量时旧轮转件不清；坏行无自检；NUL 与 Dec 19 23:58 的 0 字节 session 时间相邻（`[推断]` 同源写异常，未证实） |
| 旧配置/遗留 | `config.json`、`config.json.bak-20261219`、`heartbeat/` | `version:1`（`{version,installedAt,daemonRemindedAt,daemonOk}`） | **无代码写方**（全仓 grep `daemonOk/installedAt/defaultOn` 无命中） | 无代码读者 | 无 | 135B + 156B（bak 有 `defaultOn:true`，现行缺该键）；`heartbeat/` 空、mtime 378h 前 | 悬空 legacy 状态，备份与现行语义不一致，易误导 |

### 2.2 采样读数（可复算命令见 §12；时刻 2026-12-20 16:23 +08:00）

- 目录体量：`bg 112K/18f`、`boot-consumed 108K/17f`、`boot-done 116K/28f`、`heartbeat 0f`、`next 0f`、`next.archived-20261219 12K/2f`、`takeover 1.3M/84f`、`timers 0f`、`waiting 1f`。
- 文件权限：`find . -maxdepth 2 -type f -printf '%m\n' | sort | uniq -c` → `600×3、644×80、664×46`（混合：waiting/takeover allow 为 600，session/audit 为 664）。
- 坏件：JSON 解析失败 4 个（全为 0 字节 `session-*.json`）；`audit.log` NUL 行 1 条（768B）。
- 年龄：`takeover/*.claim` 最老 237.8h；`boot-consumed` 最老 9.7d；`boot-done` 最老 6.4d；`takeover/audit.log` mtime 2.5h 前；`heartbeat` 378h。
- 写方登记：`G2 roots=9 violations=0`，但 `docs/ownership.md:68` 的 `state/auto` writers 只有 4 个仓内包；`waiting/**` 的调用写方 pi-mailbox/pi-taskboard 与外部 handoff-watch 未登记（见 §5）。

---

## 3. 分层目录与目标布局

### 3.1 分层（逻辑层，与现行路径解耦）

| 层 | 语义 | 现行路径（保持不动，P1/P2） | 目标布局（P3 可选） |
|---|---|---|---|
| **L0 meta** | 布局/迁移/保留期配置（新增） | — | `meta/layout.json`（`layoutVersion`、`migratedFrom`、`retention`、`updatedAt`） |
| **L1 进程易失** | 活会话运行态，按 pid 一份，进程死即失效 | `session-<pid>.json`、`timers/<pid>.json`、`bg/<pid>.json`、`waiting/<pid>.json`、`takeover/trigger` | `sessions/<pid>.json`、`timers/`、`bg/`、`waiting/`（同结构） |
| **L2 跨进程持久意图** | 谁在等什么/该叫醒谁/无值守白名单 | `waiting/by-session/<sid>.json`、`next/<cwdTag>.json`、`bg/<id>/{out.log,rc,meta.json}`、`takeover/allow.json` | 同；`bg/<id>/meta.json` 新增 |
| **L3 历史/账本/归档** | 只增或保留期回收 | `audit.log(.N)`、`boot-consumed/**`、`boot-done/**`、`takeover/audit.log`、`takeover/*.claim` | `logs/audit.log(.N)`、`logs/takeover.log(.N)`、`archive/boot-consumed/<cwdTag>/…`、`archive/boot-done/…`、`takeover/claims/` |
| **L4 隔离/锁** | 坏件现场与互斥 | （新）`quarantine/`；`takeover/.lock` | `quarantine/<class>/<file>.<reason>.<ts>`、`locks/` |

### 3.2 目标布局（仅 P3 获批才迁；P1/P2 **原地**）

```
<agentDir>/state/auto/
  meta/layout.json                      # {layoutVersion:1, retention:{...}, updatedAt}
  # L1 进程易失（P3 可迁 sessions/；P1 保持 session-<pid>.json 原地）
  sessions/<pid>.json                   # AutoState + schemaVersion:2
  timers/<pid>.json                     # v:2 信封（不变） + <pid>.json.bad 保留期后入 quarantine
  bg/<pid>.json                         # v:2 索引（不变）
  bg/<id>/{out.log,rc,meta.json}        # meta.json 新增（身份/超时/归属，脱离索引也可判活）
  waiting/<pid>.json                    # contractVersion:3（不变）
  waiting/by-session/<sid>.json         # contractVersion:3（不变）
  next/<cwdTag>.json                    # version:1（不变；消费方 handoff-watch 不变）
  takeover/{allow.json, .lock, trigger} # allow.json version:1（不变，契约面）
  takeover/claims/<cwdTag>-<sid>.claim  # claims 子目录（P3；P1/P2 原地）
  logs/audit.log(.N)                    # P3；P1/P2 保持 audit.log 原地
  logs/takeover.log(.N)                 # P3；先给 takeover/audit.log 加轮转
  archive/boot-consumed/<cwdTag>/<ts>-INBOX.md
  archive/boot-done/<sidTag>.json
  quarantine/<class>/...
  config.json / heartbeat / next.archived-*   # 遗留：归档 quarantine/legacy 后移出（待拍 Q7）
```

**为什么 P1/P2 不迁路径**：`state/auto` 路径是跨仓面——hub 经 contract 读（`contract.mjs` 里的 `statePath/timersPath/bgIndexPath/waitingPath`）、外部 `handoff-watch` 硬编码 `next/`+`takeover/`（`:146-151`）、`pi-source-gate` 解析 `takeover/allow.json`（`:68-70`）、`pi-mailbox`/`pi-taskboard` 经 core 写 waiting。改路径=改 3 仓+1 脚本+契约版本，收益仅为整洁；**建议冻结路径（Q1）**，版本/GC/隔离全部可原地完成。

---

## 4. 每类状态 schema / 版本规则

**统一规则**（`[建议]`）：
- **一个信封一个版本字段**，沿用现制名，不新增第二套：`waiting/*` → `contractVersion`（现 3）；`timers/*`、`bg/*` → `v`（现 2）；`next/*`、`takeover/allow.json`、`boot-done/*`、`config.json` → `version`（现 1）；`session-<pid>.json` 新增 `schemaVersion:2`（现无，缺省=v1）；`takeover/*.claim` 新增可选 `schemaVersion:1`；`bg/<id>/meta.json` 新增 `schemaVersion:1`。
- **读方**：缺失版本=legacy 语义；版本在已知集合内按对应语义读；**未知版本**（如 contractVersion 99）=不解析该文件（当 absent，fail-open）+ 落审计 `state-version-unknown`（带 path/version），**不删除、不覆写**。
- **写方**：写前若发现磁盘同文件是未知版本/坏件，先走 quarantine 再写新文件（不静默覆盖）；正常写入保持原子 rename。
- **演进**：只加可选字段（旧读方忽略）；语义变更/删字段=升主版本+双读一期。

| 类 | 现版本 | P1 建议 | 兼容/阴控 |
|---|---|---|---|
| `session-<pid>.json` | 无 | 加 `schemaVersion:2`（纯 additive） | 未知 schemaVersion 不当作自动可删；读侧 fail-open；旧 pi-auto 忽略新键 |
| `timers/<pid>.json` | `v:2`（读认 v1 裸数组用于退休） | 保持 | v1 退休路径保留；坏件→quarantine（死 pid） |
| `bg/<pid>.json` | `v:2`（读认 v1） | 保持；新增 `bg/<id>/meta.json`(`schemaVersion:1`) | 有 meta 可身份校验/超时兜底；无 meta 的旧目录按年龄 GC |
| `waiting/<pid>.json` / `by-session` | `contractVersion:3` | 保持语义；**读侧校验版本**，未知拒绝（当 absent+审计） | 兼容 v3 组合；`WAITING_SOURCES`/`WAITING_GRACE_MS` 不变 |
| `next/<cwdTag>.json` | `version:1` | 保持（含可选 v2 字段） | 旧 watcher 忽略可选字段；24h TTL/消费口径不变 |
| `takeover/allow.json` | `version:1` | 保持（pi-source-gate 是解析 owner，fail-closed） | 坏文档保持 fail-closed；备份件不得冒充 |
| `takeover/*.claim` | 无 | 可选 `schemaVersion:1`；新增保留期 | 旧 watcher 不读新键无影响；in-flight claim 不删 |
| `boot-done/*.json` | `version:1` | 保持 | 幂等判据不变 |
| `audit.log` 事件 | 无 | 可选 `v:1`（非必须；按 `kind` 解析） | 旧行无 `v` 照读；坏行计数进 doctor |
| `config.json` | `version:1` | 标记 `deprecated`（P2 归档） | 无代码读者，不参与逻辑 |

---

## 5. 单一真源与写方（owner matrix）

### 5.1 根解析与写助手（唯一实现）
- 根：`pi-auto-core/src/paths.mjs:41-46#autoRoot`（唯一）；`contract.mjs:68-70#autoRoot`、`waiting.mjs:30-32#waitingRoot`、`pi-auto/src/contract.mjs` 均薄委托。
- 路径派生：`statePath`（`paths.mjs:48-50`）、`nextMarkerPath`（`:62-64`）、`bootConsumedRoot`（`:67-70`）、`timersPath`（`timer/store.ts:62-64`）、`bgIndexPath`（`bg/store.ts:83-85`）、`waitingPath/waitingBySessionPath`（`waiting.mjs:35-49`）、`bootDoneMarkerPath`（`boot-done.ts:59-63`）。新增类别必须先在此登记。
- 共享写助手：`writeWaitingForSession/removeWaitingForSession/pruneWaiting`（`waiting.mjs:356-386,473-492`）是 `waiting/**` 唯一写实现；`writeJsonAtomic`（kit `atomic.mjs:19-38`）是原子写唯一实现；`audit()`（`paths.mjs:92-101`）是审计唯一入口。

### 5.2 现状写方 vs 应登记写方（ownership.md §2 / G2）

`docs/ownership.md:68` 与 `tools/boundary-gates.mjs:99-115` 当前 `state/auto` writers = `pi-auto, pi-auto-timer, pi-auto-bg, pi-auto-boot`（readers = `pi-auto-core, pi-auto-lease, pi-peer-agent, pi-taskboard, pi-source-gate`）。实际写面：

| 子路径/文件 | 实际写方 | 登记现状 | 建议登记 |
|---|---|---|---|
| `session-<pid>.json`、`next/**`、`boot-done/**`、`takeover/trigger`、`audit.log` | pi-auto（+core audit） | ✅ pi-auto | 保持；`takeover/trigger` 明列 |
| `timers/**` | pi-auto-timer | ✅ | 保持 |
| `bg/**` | pi-auto-bg | ✅ | 保持（含 `bg/<id>/meta.json`） |
| `boot-consumed/**` | pi-auto-boot | ✅ | 保持 |
| `waiting/**`（`<pid>.json` + `by-session/*`） | **pi-mailbox**、**pi-taskboard**（经 core helper） | ❌ 未列（G2 未抓到因两者不出现路径字面量） | 增列两写方 + `waiting` 子面；G2 增加「经 core 助手调用」判据或显式登记 |
| `takeover/allow.json`、`takeover/*.claim`、`takeover/audit.log`、`takeover/.lock` | **仓外 handoff-watch** | ❌ 只列了读方 | 显式 `externalWriters:["handoff-watch"]`（或迁到 `meta/owners.json` 并在 G2 白名单）；文档写清路径/形状/TTL |
| `quarantine/**` | GC/doctor（P1 新增，建议 pi-auto-core 提供 helper，调用方登记） | — | 新增子面 |

**阴控（所有权）**：只看 ownership.md 做自检会漏 3 个真实写方 → 框架要求写方登记表与 `STATE_ROOTS` 双向对拍（含「core 写助手调用方」），移除任一登记 G2/doctor 必红。

### 5.3 并发写规则
- **按 pid 分文件**（`session-<pid>`、`timers/<pid>`、`bg/<pid>`、`waiting/<pid>`）：不同进程写不同文件，无跨进程竞态；同进程 `/reload` 换实例仍是顺序写（`writeState` 唯一写口，测试锁 `pi-auto.test.mjs:1151-1154`）。
- **`waiting/by-session/<sid>.json` 是唯一多进程同文件面**：`mailbox-send`/taskboard CLI/会话 drain 都可能 read-modify-write（`waiting.mjs:250-264,366-371`），`writeJsonAtomic` 只保证单次写原子，**不保证 RMW 不丢更新**（`[推断]`：两进程同时读到旧 entries，各自 append 后先后 rename，后者覆盖前者）。`[建议]` P1 先在 doctor/审计里检测「refs 跳变/重复写入」，P2 按 Q8 决定加文件锁（`<file>.lock` O_EXCL + 过期）或把写路由到单一方。**阴控**：并发 fixture 两写者各插一条不同 ref，现状下期望至少一次丢更新（证明风险），加锁后两条都在。
- **`takeover/*.claim`**：O_EXCL 抢位（`:704-717`）天然互斥；`allow.json` tmp+replace 无锁（人工低频，可接受但需登记）。
- **`audit.log`**：多进程 `appendFileSync` O_APPEND 追加，轮转唯一名（`kit/log.mjs:52-72`）；轮转与追加竞态下最坏丢一代（`[推断]`，NUL 坏行成因未证实，见 §9）。

---

## 6. 生命周期与 GC

### 6.1 状态机（每类）

```
写入(create) ──> 活跃(active/live) ──> 终态(terminal: done/lost/failed/expired/consumed)
                      │                         │
                      ├─ 进程死/退出 ───────────┤
                      ▼                         ▼
              可证明死亡(dead-check)      TTL 到期/归属已结
                      │                         │
                      └──────> quarantine/ 或 删除（带审计）─ avg 保留期 ─> 物理删除
```

判定顺序（GC 安全闸，先判活再判龄）：① 解析（坏 JSON/零字节 → quarantine 候选，不做 live 判定）；② 版本（未知版本 → 保留 + 审计）；③ 身份（`pid===filename`、`procStart==/proc/<pid>`；`holderMatches` 见 `waiting.mjs:60-65`、`state.mjs:54`、`store.ts:185`）；④ 归属/引用（是否被其他索引/ waiting/pending 引用）；⑤ 年龄/TTL；⑥ 删除或 quarantine（原子 rename 优先）；⑦ 写审计（删除也记）。

### 6.2 三层 GC 触发模型（`[建议]`）

| 触发层 | 时机 | 负责范围 | 现状→目标 |
|---|---|---|---|
| **T1 即时（本会话终态）** | `auto_switch off`、timer fire、bg 结束、waiting 撤条目、session quit | 撤内存句柄 + 删/改自己那份状态；不碰别人 | 已做（`runtime.ts:175-207`、`timer/index.ts:76-95,154-170,201-206`、`bg/index.ts:130-243`）保留 |
| **T2 启动扫描** | 每个 `session_start`（`pi-auto.ts:224-235` 顺序：timer.prune → timer.reconcile → bg.prune → pruneDeadSessionStates → bg.refresh） | 死 pid 的 timer/bg/session 文件 | 已做；**补**：`pruneWaiting`、quarantine TTL、boot/takeover 轻量检查 |
| **T3 全局定时 GC** | 独立 systemd user timer 每 1h（或 pump 每 1h 门）跑 `auto-state gc` | 无会话启动时也能清：死 session/timer/bg、waiting dead/过期/空 by-session、bg 孤儿目录、quarantine TTL、boot-consumed/boot-done/briefs 保留期、takeover claims TTL、审计轮转件保留期、审计坏行报告 | **新增**（现状无全局 GC；无会话则 `waiting`/`boot-*`/`takeover`/旧轮转件永不清理） |

`auto-state gc` 约束（`[建议]`）：
- `--dry-run` 默认；`--apply` 才写；输出 JSON `{scanned, candidates:[{class,path,reason,ageMs,action}], removed, quarantined, bytes, skipped:{unknownVersion,alive,referenced}, durationMs}`。
- 幂等：同一 `now` 第二次 `--apply` 删除数=0；`--apply` 自身写 `audit.log` 一行 `gc-apply`（失败不影响退出语义？建议失败非零但记录）。
- 预算：单次最多 N 文件/M 字节（防一次性删爆）；按类顺序执行，先 quarantine 再清理。
- 不删/不隔离清单：活 pid 且 procStart 匹配；未知版本；被 `bg/<pid>.json` 引用的 `bg/<id>/`；未过期 waiting（`validExpectWake`）；有 pending 消息对应的 waiting（`pending/<sid>/` 与 waiting ref 交叉核对）；in-flight claim（marker 仍存在且未过期）；当前进程正在写的文件（pid==self）。

### 6.3 每类保留期 / GC 规则（建议值待拍 Q5）

| 类 | 终态/死亡判据 | 现状 GC | 建议 TTL/保留 | 删除前动作 |
|---|---|---|---|---|
| `session-<pid>.json` | pid 死 or procStart 不匹配 | `session_start` 删（`state.mjs:37-63`） | 死判据命中即删；**0 字节/坏 JSON → quarantine 7d**（修正 `state.mjs:52-53` 跳过）；`keepAlive=true` 死会话也按 dead 清 | 坏件 move+审计；好件删+`state-prune`（已有） |
| `timers/<pid>.json(.bad)` | pid 死 | `session_start`（`store.ts:222-245`） | 同左；`.bad` 死 pid 删（已有 `timers-bad-pruned`）；坏件可选 quarantine 7d | 已有 |
| `bg/<id>/` | 无索引引用且年龄>24h（`store.ts:193,300-329`） | `session_start`（receiving 时） | 24h 保持；**若 `meta.json` 显示进程仍活（pid+procStart 匹配）则保留并标记**；无人认领 24h 删 | `bg-dir-pruned` 审计（现无审计，建议加） |
| `bg/<pid>.json` | pid 死 | `session_start`（`store.ts:269-294`） | 同左；即时 | `bg-index-pruned`（已有） |
| `waiting/<pid>.json` | pid 死/pid 不匹配/procStart 不匹配/坏 JSON | **无**（`pruneWaiting` 未调用） | 死/坏封套即删（`waiting.mjs:398-424` 已实现）+ 过期条目剪枝；**T2+T3 调 `pruneWaiting`** | `waiting-pruned` 审计（建议把 removedFiles/removedEntries 落 `audit({kind:"waiting-prune",...})`） |
| `waiting/by-session/<sid>.json` | 坏 JSON/sessionId 不符/空/条目全过期 | 无 | 同 `waiting.mjs:427-461`；有 pending 引用的 ref 不删（交叉核对 `pending/<sid>/*.json`） | 同上 |
| `next/*.json` | TTL 24h / 已消费 / stale-done | handoff-watch（外部） | 保持 24h；裸 off 清自己 marker 已有（`marker.ts:153-158`，须确认 `switch.ts` 调用路径）；过期由 watcher 删并审计 | 已有 `skip expired` 审计；建议统一 `next-pruned` |
| `takeover/*.claim` | 完成/失败后保留；冷却仅看 30min mtime（`:313-321`） | **无** | 成功/失败后保留 **7d** 再删（审计 `takeover-claim-pruned`）；in-flight（对应 marker 存在且未过期）不删 | 需 handoff-watch 改（Q3） |
| `takeover/audit.log` | 无 | **无轮转** | 2MiB 轮转（复用 `rotateLogUnique` 或 `appendAuditLine`）+ 7d 保留 | 需 handoff-watch 改（Q3） |
| `takeover/allow.json` | 配置，不删 | 人工 | 保留；`.bak-*` 移出/清理（Q7） | 人工/归档 |
| `boot-consumed/**` | 认领即历史 | **无** | 保留 **30d**（或按 cwd 保留最近 N 份） | `boot-consumed-pruned` 审计；先归档 |
| `boot-done/*.json` | 幂等已用 | **无** | 保留 **7d**（幂等窗口远短于 7d） | 审计；含 text 可先脱敏/归档 |
| `audit.log.<pid>` | 轮转历史 | 仅轮转时清 >7d（`kit/log.mjs:83-102`） | 保留 7d；**在每次 append 也触发 prune 或纳入 T3** | 已有；补 T3 |
| `quarantine/**` | 隔离件 | 新增 | 保留 **7d** | `quarantine-pruned` 审计 |
| `agent-handoff/briefs`（相邻根） | 归档历史 | 无（168 文件/1.5M） | 30d 或总量上限（Q5） | 审计；不在 auto 根内，P2 边界议题 |
| `config.json/.bak`、`heartbeat/`、`next.archived-*` | 无 owner | 无 | 归档后清（Q7） | 人工批准 |

---

## 7. 迁移与兼容

### 7.1 阶段化（详见 PLAN §4）
- **P1 原地**：加版本字段、`bg/<id>/meta.json`、`quarantine/`、`pruneWaiting` 调用、doctor、owner 登记。**零路径移动、零契约变化**。
- **P2 原地**：全局 GC、外部 takeover 轮转/TTL、归档根（boot/handoff briefs）保留期。仍零路径移动。
- **P3 可选**：布局 v2（§3.2）+ hub 契约 v4（§10）。仅当 Q1/Q6 获批。

### 7.2 兼容规则
- **旧读兼容**：所有新字段 optional；旧读方（含未升级 pi-auto-*、外部 handoff-watch）忽略未知字段。`timers/bg` 的 v1 读兼容按现计划「读完即退休」（`timer/store.ts:163-171`、`bg/store.ts:149-160`）不改。
- **未知版本保护**：见 §4；`waiting.mjs:120,141` 的 `Number(disk.contractVersion) || 3` 需改为「缺失=3，显式未知=拒绝+审计」（阴控：v99 fixture）。
- **迁移幂等**：若 P3 迁移，`meta/layout.json` 记录 `layoutVersion/migratedAt/steps[]`；每步幂等（存在目标跳过）；双读顺序「新路径优先→旧路径回退」；双写期一版；回滚=改 `layoutVersion` 读旧路径。`PI_AUTO_AGENT_STATE` 指向临时目录可演练全部迁移。
- **不删未知/不动 in-flight**：GC/迁移遇到未知版本、无法解析、in-flight claim、活会话文件一律 skip 并计数（doctor/gc 输出 `skipped` 明细）。

---

## 8. 观测与 self-check

### 8.1 只读 `auto-state doctor`（P1 新增，建议核心在 `pi-auto-core` 纯只读导出）
输出（JSON + 人读）字段：
- `root`、`generatedAt`、`layoutVersion`（meta 若有）
- `classes[]`：`class, files, bytes, oldestAgeMs, newestAgeMs, versions:{v1:n,...}, badJson, zeroByte, deadIdentity, orphan, gcCandidates, quarantined`
- `audit`: `{size, lines, badLines, nulBytes, rotated:[{name,size,ageDays}]}`
- `writers`: 登记表对拍结果（`unregisteredWriters`、`missingFromG2`）
- `problems[]`（带 `code`：`zero-byte-session`、`orphan-bg-dir-no-index`、`dead-waiting-envelope`、`stale-claims`、`unrotated-takeover-log`、`legacy-config`、`unknown-version`…）
- `exit`：默认 0（只读报告）；`--strict` 有 `problems` 非 0 → 1；`--selftest` 用隔离 fixture 执行正/阴控并返回 0/1。

### 8.2 Self-check 不变量（每条都有正/阴控 fixture）
1. **可解析性**：`state/auto` 下所有 `.json`/`.jsonl` 要么解析成功，要么被 doctor 计入 `badJson`/`badLines`（不得静默跳过）。阴控：零字节文件必须以 `zero-byte-session` 命中；NUL 审计行必须以 `nulBytes>0` 命中。
2. **版本可辨认**：无未知版本被当已知读。阴控：contractVersion 99 必须 `unknown-version` 且读侧不返回条目（修后）；修前 fixture 证明会被误读（§11.4）。
3. **身份**：`deadIdentity` 只由 pid 不在或 procStart 不匹配决定；活 pid+正确 procStart 绝不计入死。阴控：`session-1.json`（pid 1 活+procStart=10）保留；`session-777001.json`（死）删。
4. **孤儿/引用一致**：`bg` 目录无索引 ∈ `orphan`；有索引引用不计；`waiting/by-session` 非空而 `mailbox/pending` 对应目录缺失需列出交叉不一致（info 级）。阴控：未到期 waiting 条目的 ref 必须对应 pending 文件或报告 `waiting-without-source`。
5. **无待清理残留**：`gc --dry-run` 在「刚 GC 过」的 fixture 上候选=0（幂等）。阴控：活/有效样本上 `--dry-run` 也候选=0（不误报）。
6. **写方登记完整**：`STATE_ROOTS["state/auto"]` ∪ `externalWriters` 覆盖实际写盘路径（doctor 扫源码/已知表）。阴控：临时去掉 handoff-watch 登记 → doctor 报 `unregisteredWriters`。
7. **审计不丢关键事件**：`gc`/`quarantine`/`prune` 每次动作有对应 `kind`；doctor 能统计近 24h 各 kind 计数。

### 8.3 观测事件（`[建议]` 词表，additive）
`state-quarantined`、`gc-develop`（`gc-dryrun` 不必落盘）、`gc-apply`、`waiting-prune`、`session-quarantined`、`bg-dir-pruned`、`boot-consumed-pruned`、`boot-done-pruned`、`claim-pruned`、`state-version-unknown`、`doctor-problems`（可选）。字段统一：`{kind, class, path(相对autoRoot), reason, ageMs, bytes, dryRun?}`；不写敏感正文。

### 8.4 与 hub 观测边界
hub 只经 contract 看 live 行（`auto-status.mjs:372-390`）：`parked/inactive/nextWakeAt/waiting/expectWakeCount`（Q10 冻结，不暴露 `ref`/`deadline`）。GC/doctor 指标留在插件侧（audit/CLI 输出）；若要进 hub health/行字段，属于 `AUTO_API_VERSION=4` additive 新裁定（Q6），不顺手改。

---

## 9. 失败降级（fail-open 读 / fail-safe 写与 GC）

| 场景 | 现状 | 框架建议（P1+） |
|---|---|---|
| 坏 JSON / 零字节 | 读侧 fail-open（`readJson`→null）；session prune 跳过（`state.mjs:52-53`）；timer salvage→`.bad`（`store.ts:87-99`）；waiting 读丢弃条目（`waiting.mjs:79-95`） | 读仍 fail-open；doctor 显式报 `badJson/zeroByte`；写入/GC 将坏件 move `quarantine/` + 审计；quarantine 7d 后删 |
| 未知版本 | 现无校验（`waiting.mjs:120,141` 会把 v99 当 v3） | 读当 absent + `state-version-unknown` 审计；写/GC 不删不覆写 |
| 写失败（权限/磁盘满） | `writeJsonAtomic` 返回 false/静默（`atomic.mjs:26-36`）；调用方不阻断会话 | 保持不阻断；doctor 据 `updatedAt` 陈旧/写失败审计（可选 `state-write-failed`）发现；GC 遇写失败跳过该件 |
| 审计失败 | `audit()` 吞错（`paths.mjs:98-100`） | 保持；doctor 统计 `audit` size/mtime 异常；GC 结果同时写 stdout JSON 供外部采集 |
| GC 删除失败/权限 | 各 prune 静默 catch | 返回 stats（现有 pruneWaiting 有 stats；pruneDeadSessionStates 仅 removed）→ 统一 `{removed, failed[], skipped[]}`；失败不重试破坏现场，doctor 下次再报 |
| 并发写（by-session RMW） | 无锁，可能丢更新（§5.3 推断） | Q8 拍前：doctor 检测 refs 异常；拍后：锁或单写方；任何情况下读侧 `validExpectWake`/`mergeEntries` 仍合并不抛 |
| 活进程被误判死（pid 复用） | 已用 `procStart` 防（`waiting.mjs:60-65`、`state.mjs:54`、`bg` 杀前核对 `index.ts:58-80`） | GC 沿用同一判据，并强制「无法取 `/proc` 时保守不删」；阴控：活 pid+错 procStart 才删，活 pid+对 procStart 必留 |
| 外部组件缺失（handoff-watch/taskboard CLI） | 各自 fail-open/静默（如 `boot-done` no-gateway 释放认领） | 框架不引入对它们的同步依赖；GC 只处理文件，doctor 只读 |
| `audit.log` 轮转竞态/坏行 | 唯一名防覆盖；NUL 坏行样例 1 条（`[推断]` 写异常，未证实） | doctor 报 `badLines/nulBytes`；GC/轮转不改写历史坏行（留存证据）；后续评估 fsync/按写方分片（Q9） |

---

## 10. 与 hub contract 的关系

- **唯一读出口**：hub 经 `pi-auto-unattended/contract`（实现 `pi-auto-core/contract.mjs`，`pi-hub-server/src/auto-status.mjs:19,372-390`）；`AUTO_API_VERSION = CONTRACT_VERSION = 3`（`contract.mjs:36`）。hub **不直读** `state/auto`（grep `pi-hub-server/src` 无 `state/auto` 路径构造）。
- **v3 语义冻结**：`describeSession({pid,sessionId,cwd})` 要求 `pid>0` + 状态文件身份通过（`contract.mjs:185-190`；`problem: no-pid/no-state/session-mismatch/cwd-mismatch`）；`parked = keepAlive || pendingTimers>0 || pendingBg>0 || waiting`；`waiting` 由 `readWaitingEntriesForSession` 合并 + `validExpectWake` 剪过期（`:220-250`）；hub 行/session_live/health 只用 `waiting:boolean` + `expectWakeCount:number`，**不暴露 `ref`/`deadline`**（wake 协议 Q10）。
- **框架的内政 vs 契约**：本框架的版本字段、quarantine、GC、doctor、takeover 归档**全是插件内部面**，P1/P2 不改 `AUTO_API_VERSION`、不改 `describeSession` 输出、不改 reaper 判据（hub 侧 `keepAlive=true` 优先等 H1/D1 属 wake 协议自身）。
- **离线 waiting 盲区（已知）**：hub 只对 live pid 调 `describeSession`，`pid:null` 直接 `no-pid`（`contract.mjs:185`）→ 看不到 `waiting/by-session`（wake 协议 A3/Q5 已记）。若框架要让 hub 观测离线等待/GC 健康，走 **additive v4**（`describeSession({pid:null,sessionId})` 只读 by-session；输出不暴露 ref/deadline；不参与 reaper）——**待拍 Q6**，本轮不做。
- **GC 与唤醒真源**：m2 wake-offline 以 `waiting/by-session` + mailbox pending 为候选（`wake-offline` 读侧已剪过期）。GC 必须与读侧同口径（`validExpectWake` + `WAITING_GRACE_MS=30min`），**绝不删未过期 waiting / 未 daemon 的 pending**；`pruneWaiting` 实现已保证（`waiting.mjs:427-461`），但需交叉核对 pending 后再接生产调用。
- **`takeover/allow.json` 是另一条跨包契约**（`pi-source-gate/index.mjs:27,68-70` 是解析/路径唯一 owner；`pi-peer-agent`/`pi-taskboard` 经它读；handoff-watch 写）：保持 `version:1` 形状与 fail-closed 语义，框架只登记写方/清理备份，不改文档形态。
- **hub 自身状态**（`sessions-inactive.json`、`listen.json`、`boot-state.json` 等）不在 `state/auto`，本框架不触碰；唤醒/回收语义协调见 `.pi/plans/wake-mechanism-r1/HUB-WAKE-AGREEMENT.md`。

---

## 11. 测试与阴控（framework 判据 / 坏样本视角）

### 11.1 测试面（P1 建议新增/扩展）
- `pi-auto-core/test/state-gc.test.mjs`（或拆 `state-audit.test.mjs`）：隔离 `PI_AUTO_AGENT_STATE` 临时根；覆盖 §8.2 不变量、quarantine、版本拒绝、identity、幂等、dry-run 零写。
- 各包既有测试继续守边界：`pi-auto/test/pi-auto.test.mjs:1156-1179`（坏 JSON 保留口径改为 quarantine 时同步改测试期望）、`:1181+`（audit 轮转唯一名）；`pi-auto-core/test/core.test.mjs:85-119,121-155+`；`waiting-dual-track.test.mjs:222-274`（pruneWaiting 正控）；`pi-auto-timer/test/timer.test.mjs:144-218`（坏件备份/去重/死坏件清理）；`pi-auto-bg/test/bg.test.mjs:415-454`（v1/v2 索引钉住目录 / 无人认领删）。
- 新 CLI `auto-state doctor --selftest` / `gc --selftest`：内置好/坏夹具（仿 `scripts/check-night-ops.mjs --selftest` 模式）。

### 11.2 正控 / 阴控矩阵（设计验收判据）

| # | 判据 | 正控（应 PASS/应保留） | 阴控（坏样本，必须被识别/拒绝，否则红） |
|---|---|---|---|
| 1 | 死会话回收 | 死 pid 的 `session-<pid>.json` 被删（`state.mjs:37-63`） | 活 pid+procStart 匹配的会话被删 ⇒ 红；零字节坏件被静默当「没有」而不报告 ⇒ 红 |
| 2 | 坏件隔离 | 零字节/坏 JSON 移入 `quarantine/` 且写 `state-quarantined` 审计；读仍 fail-open | 坏件直接 rm（证据消失）或永不处理（永积）⇒ 红；quarantine 未到期被删 ⇒ 红 |
| 3 | 版本辨认 | 缺失版本按 legacy 读；已知版本按语义读 | `contractVersion:99` 被当 v3 读出 entries ⇒ 红（当前实测即红，见 §11.4）；未知版本文件被删/覆写 ⇒ 红 |
| 4 | identity 防 pid 复用 | 活 pid+错误 procStart 视为死（可删）；死 pid 可删 | 活 pid+正确 procStart 被删 ⇒ 红；无 `/proc` 信息时按死删 ⇒ 红（应保守） |
| 5 | waiting GC 不伤唤醒 | 过期/空/坏 by-session 删；死 pid 信封删；**有效未到期条目保留** | 未到期 waiting 被删 ⇒ 红；有 `mailbox/pending` 引用的 waiting 被删 ⇒ 红；`pruneWaiting` 仍未接生产调用 ⇒ 死信封永留（现况红） |
| 6 | bg 目录安全 | 无索引且 >24h 目录删并审计；有索引引用保留 | 仍活进程对应目录被删（若有 `meta` 证明活）⇒ 红；<24h 目录被删 ⇒ 红 |
| 7 | 外部 takeover 有界 | claims 超保留期删并审计；audit.log 超 2MiB 轮转 | claim 在 marker in-flight 时被删 ⇒ 红；audit.log 无轮转/无界增长（现况红） |
| 8 | 写方登记 | G2 + doctor 写方集合覆盖实际写盘路径 | 未登记写方（mailbox/taskboard/handoff-watch）被自检漏掉 ⇒ 红（现况红） |
| 9 | GC 幂等/只读默认 | `--dry-run` 零写；`--apply` 二次 0 删除 | dry-run 有写/删 ⇒ 红；重复 apply 重复删（或误删）⇒ 红 |
| 10 | 审计健壮 | 正常行可解析；轮转唯一名不覆盖 | NUL/坏行未被 doctor 报出（现况漏报）⇒ 红；审计写失败把会话带崩 ⇒ 红 |

### 11.3 测试接线
- 单包：`npm test`/`node --test` 各包；`pi-auto-core` 新增用例纳入 `tests/contracts/contract-check.mjs`（导出面变化需登记）。
- 仓门：`tools/boundary-gates.mjs g2`（写方登记）、`tools/verify.sh`（若 doctor 常设，见 Q10）、本计划后续 `gate.sh`（新增 P1/P2 leg，仿 `.pi/plans/closeout-20261220/legs/*.sh` 的 `ck` 风格：文件存在/关键词/测试 rc/dry-run 基线）。
- 隔离：所有测试用 `PI_AUTO_AGENT_STATE=<tmpdir>`（现有测试即如此，如 `pi-auto-core/test/core.test.mjs:86-89`、`waiting-dual-track.test.mjs:223-227`）；**禁止测试触碰生产 `~/.pi/agent/state`**。

### 11.4 本轮已跑的只读正/阴控（不写生产；fixture 在临时目录）

命令：`node /tmp/m5-fixture-test4.mjs`（临时根 `mktemp` 于 `/home/xuqianhui/.cache/pi-tmp/m5-state4-*`；只读复制生产坏样本 + 合成夹具；调 `pi-auto-core/index.mjs` 的 `pruneDeadSessionStates`、`pruneWaiting`、`describeSession`、`readWaitingEntriesForSession`）。结果（采样 2026-12-20 16:22–16:23 +08:00）：

- **正控（机制按设计工作）**：
  - `pruneDeadSessionStates` → `{"removed":1}`：合成死 pid `session-777001.json` 被删；活 pid1+正确 `procStart(1)=10` 的 `session-1.json` 保留；`describeSession({pid:777001})` 返回 `found:false, problem:"no-state"`（fail-open）。
  - `pruneWaiting(root,{now})` → `{"removedFiles":5,"prunedEntries":1}`：删死 pid 信封 `777999.json`、活 pid 但 procStart 错误的 `777998.json`（pid 复用防线）、过期的 `by-session/s-expired.json`、空的 `s-empty.json`、坏 JSON `s-bad.json`；保留活信封 `<selfPid>.json` 的未到期条目 `keep` 与 `by-session/s-future.json`（未到期）。
- **阴控（坏样本暴露缺口，当前应为「红/待修」）**：
  - 复制的 **0 字节 `session-327257.json` 保留在原处**（`pruneDeadSessionStates` 跳过不可解析件）：框架判据 #1/#2 的阴控命中；`describeSession` 对零字节 pid 只给 `problem:"no-state"`，与「无状态」不可区分。
  - 合成 `by-session/s-v99.json`（`contractVersion:99`）被 `readWaitingEntriesForSession` **原样读出** `entries:[{source:"mailbox",ref:"v99",...}]` → 版本未校验（`waiting.mjs:120,141`），判据 #3 阴控命中。
  - 生产 `waiting/1272361.json`（pid 死、entries 空）在未接 `pruneWaiting` 前永留（`grep pruneWaiting` 生产调用=0）→ 判据 #5 现况红。
  - 生产 `takeover` 79 claims（最老 237.8h）/942KB 无轮转、`audit.log` NUL 坏行 1 条（768B @ offset 72687）、写方登记缺 3 方 → 判据 #7/#8/#10 现况红。

---

## 12. 复算命令（只读；采样值随时间变）

```bash
# 1) state/auto 体量与计数（时刻 2026-12-20 16:23 +08:00）
cd ~/.pi/agent/state/auto
ls -la
for d in bg boot-consumed boot-done heartbeat next next.archived-20261219 takeover timers waiting; do
  printf "%-24s %s files=%s\n" "$d" "$(du -sh "$d"|cut -f1)" "$(find "$d" -type f|wc -l)"; done
echo "audit.log bytes=$(stat -c%s audit.log) lines=$(wc -l < audit.log) rotated=$(ls audit.log.* 2>/dev/null|wc -l)"
echo "session_files=$(ls session-*.json|wc -l) zero_byte=$(find . -maxdepth 1 -name 'session-*.json' -size 0|wc -l)"
echo "takeover_claims=$(ls takeover/*.claim|wc -l) takeover_audit=$(stat -c%s takeover/audit.log)"
echo "bg_dirs=$(find bg -mindepth 1 -maxdepth 1 -type d|wc -l) bg_index=$(find bg -maxdepth 1 -name '*.json'|wc -l)"
find . -maxdepth 2 -type f -printf '%m\n' | sort | uniq -c

# 2) 坏样本/孤儿识别（只读）
python3 - <<'PY'
import json,glob,os
bad=[]
for f in glob.glob('session-*.json')+glob.glob('waiting/*.json')+glob.glob('waiting/by-session/*.json')+glob.glob('takeover/*.json')+glob.glob('takeover/*.claim')+glob.glob('boot-done/*.json'):
    try: json.load(open(f))
    except Exception as e: bad.append((f,os.path.getsize(f),str(e)[:40]))
print('bad_json',bad)
data=open('audit.log','rb').read()
print('nul_bytes', data.count(b'\x00'), 'first_offset', data.find(b'\x00'))
PY

# 3) 代码锚点（读）
cd /home/xuqianhui/pi-plugins
nl -ba pi-auto-core/src/state.mjs | sed -n '37,63p'
nl -ba pi-auto-core/src/waiting.mjs | sed -n '110,145p;197,220p;473,492p'
nl -ba pi-auto-core/contract.mjs | sed -n '31,38p;166,200p'
nl -ba docs/ownership.md | sed -n '66,69p;85,86p'
node tools/boundary-gates.mjs g2 | tail -1
grep -rn "pruneWaiting" --include='*.mjs' --include='*.ts' . | grep -v node_modules | grep -v /test/
grep -n "append_audit\|recent_attempts\|write_claim\|drop_claim\|cooldown_active" ~/.pi/agent/bin/handoff-watch | head
```
