# pi-taskboard 与本地脚本式调度 / 其他插件的重叠面核查

> 2026-12-17。范围：`/home/xuqianhui/pi-plugins/pi-taskboard`（0.1.0）与本机既有 systemd/脚本调度、`settings.packages` 内其它插件。
> 只做核查与迁移方案，未改运行态（未装 timer、未改 settings、未写 board）。

## 0. 实测现状（命令可复核）

| 项 | 读数 | 依据 |
|---|---|---|
| pi-taskboard 单测 | `20 pass / 0 fail`；typecheck 通过 | `npm test -w pi-taskboard`、`npm run typecheck -w pi-taskboard` |
| pump timer | **未安装**（`Unit taskboard-pump.timer could not be found`） | `systemctl --user status taskboard-pump.timer`；`~/.config/systemd/user/` 无 taskboard 单元 |
| 任务板 | **0 条任务**（`{"ok":true,"tasks":[]}`） | `taskboard list --all --json` |
| 无值守白名单 | `defaultEnabled:false`，开启工作区 **2 个**：`lobcorp-remake-rs`、`y700-elden` | `~/.pi/agent/state/auto/takeover/allow.json` |
| spawn ledger | 22 条历史记录；近 1h `0` 条（接近时 pump 配额不会触发） | `~/.pi/agent/state/session-spawn/spawns/*.json` |
| 本机 systemd user timers | **20 个**（其中调度类见 §1） | `systemctl --user list-timers --all` |
| 旧 orch 状态 | `state/orchestrator/` **不存在**（无需 `import-orch`） | `ls ~/.pi/agent/state/orchestrator` |
| pi-taskboard 安装面 | `settings.packages` 已装；注册表/ownership/ci-matrix 已加；`pi-orchestrator` 已摘包但仓内仍在 workspace/ci-matrix/ownership 保留 | `~/.pi/agent/settings.json:19`；`scripts/ci-matrix.json:17-18` |

---

## 1. 与「本地脚本式调度」的功能重叠面

### 1.1 直接重叠（同类「任务队列/派活/接手」，必须二选一或明确主从）

| 既有机制 | 触发/入口 | 既有语义 | 与 pi-taskboard 重叠点 | 判定与建议 |
|---|---|---|---|---|
| **pi-orchestrator**（已退役） | 旧插件 5 工具 + `pi-orch` CLI | agent 驱动 DAG 编排、预算派发、账本 | 任务队列、claim/fencing、资源/并发、pump 派发 | **已被 taskboard 直接替代**；本机无旧账本需迁。遗留：仓内 workspace/ci-matrix/ownership 仍保留它，ownership 仍把它写成 mailbox/spawn 的读者（文档漂移，见 §3）。 |
| **handoff-watch + `auto_switch off+next`** | `pi-handoff-watch.timer`（`OnUnitActiveSec=90s`）+ `~/.pi/agent/bin/handoff-watch --once` | 会话写 `state/auto/next/*.json` → watcher 认领 → `pi-peer-agent --source handoff` 拉新会话 | **派活路径完全重叠**：同用 `allow.json` 白名单 + `state/session-spawn` 账本 + peer-agent 拉会话；只是一个由「marker」驱动、一个由「DB ready 任务」驱动 | **主从分工**：taskboard 管「已入板的任务」；handoff-watch 管「会话收工后未入板的下一批意图」。同一项工作**不要双写**（既 `off+next` 又建 task）。两者并发无互斥，需靠约定 + 后续机检/检查 ready 任务。 |
| **pi-hub boot schedule** | `pi-hub-boot-schedule.timer`（每 5 分钟）+ `boot --tick schedule`；配置 `~/.config/pi-hub/boot-sessions.json` | 按 `at`/`every` + `limits.kickoffsPerDay`（本机配置 `kickoffsPerDay:5`）到点拉起带 prompt 的会话 | **定时拉起会话**与 pump「有空闲配额就拉起 worker」在「拉起」动作重叠；且**配额互不可见**（boot 的每日 5 次 vs taskboard 的 `PI_SPAWN_MAX_PER_HOUR` / board/global `max_parallel` / hub `MAX_LIVE=5`） | **短期并存、按时间 vs 按队列分工**；迁移定时 prompt 前需给 taskboard 补 `not_before`/周期触发，或由外部脚本到点 `taskboard create`。先统一配额读数，避免两边同时拉爆 hub。 |
| **y700-elden `scripts/host-queue.sh`** | `elden-host-queue.timer`（每 15 分钟）+ `~/.pi/host-queue/` | 项目内确定性只读巡检队列：`every_minutes` 节流 + digest + `ok_rc/attention_rc` 分类 | 都有「队列 + 周期触发 + 结果落盘」；但 host-queue 是**单项目脚本作业**，无 claim/租约/fencing/依赖/跨项目 | **互补优先**：保留 host-queue 做「周期 + 节流 + digest」触发层；需要 agent 处理的条目再由它 `taskboard create` 入板。若要迁移，先补 taskboard 的周期/节流语义。 |
| **项目定时脚本**（`limbus-auto/tools/daily-round.sh` 19:00、`y700-elden/scripts/ux-probe.sh`、`mailbox-cleanup` 等） | 各自 systemd timer | 纯脚本批处理/巡检/游戏日常 | 若用 `taskboard run` 包一层，可得到统一租约/审计/领取互斥；否则重叠仅「都在跑批」 | **按需迁移**：优先迁有并发冲突/需要跨会话可见性的脚本；纯定时外发作业不必进板。 |

### 1.2 互补不重叠（边界清楚，别硬绑定）

| 机制 | 管什么 | 与 taskboard 边界 |
|---|---|---|
| `host-budget`：`slots` / `build-slot` / `mem-slot` / `dev-lease` | 宿主机物理资源额度（CPU 核/内存/设备按次租约） | 板只做**任务并发上限 + 命名互斥锁**（`repo:write`/`port:8080` 等）；**不双写**硬件额度。风险是命名撞车：`--lock adb:P40Pro` ≠ `dev-lease` 租约，worker 仍必须走 `slots run --dev`。 |
| `pi-auto` 的 `auto_timer` / `auto_bg` | 会话内等待件（定时叫醒/等命令完成） | 与任务板队列不重叠；但存在**契约缺口**（见 §2）。 |
| `ci-watch`（30min 只读） | 多 GitLab pipeline 状态巡检 | 只读监控；可作为「CI 红 → `taskboard create`」的生产者，目前不重叠。 |
| `docs-health` / `repo-health` / `automation` | 文档/存量债/自动化清单体检 | 门禁巡检，不是任务调度。 |
| `pi-relay` save/inbox | 会话接力条保存与注入 | 持久化/注入，不派任务。 |
| `pi-wechat-gateway` / `pi-mailbox` | 消息通道/会话收件 | taskboard 目前**不写通知**（见 §2/§3），无重叠。 |
| `pi-subagents` | 同会话内子代理执行 | 板不派子代理，只派平级 peer；worker 自己可用子代理。 |

---

## 2. 与其他插件的配合现状与具体缺口

| 对象 | 已接上的部分 | 缺口 / 风险（附证据） | 优先级 |
|---|---|---|---|
| **pi-peer-agent** | pump 调 CLI `pi-peer-agent --source auto --kickoff-file ... --json`（`pi-taskboard/src/pump.mjs:222-238`）；失败三分支/超时保留 reservation 已测 | ① **小时配额读法漂移**：pump `spawnsThisHour()` 按文件 `mtime` 数目录下所有 `.json`（`pump.mjs:38-57`），peer-agent `countSpawnsThisHour()` 按记录 `at` 落在 1h 窗口且 `reused !== true`（`pi-peer-agent/src/state.mjs`）；两份口径无对拍。② **allow.json 独立解析**：pump 精确字符串比较 `entry.path !== cwd`（`pump.mjs:28-35`），peer-agent/handoff-watch 走 `realpath` 规范化；且环境变量名不同（`PI_TASKBOARD_ALLOW_FILE` vs `PI_SPAWN_ALLOW_FILE`）。③ pump **不查同 cwd 活 peer / hub `MAX_LIVE`**（DESIGN §6.2 写了，代码未实现），可能每 15s 撞 `too_many_peer` 反复回队。 | **P1**（开 timer 前必须对齐） |
| **pi-auto** | 工具每次调用前 `touchSessionLeases(sessionId)` 续本会话租约（`extensions/pi-taskboard.ts:103-110`）；pump 读 `state/auto/takeover/allow.json`；`auto_switch` 审计 | ① **CLI claim 丢会话身份**：pump 的 brief 教 worker 用 `taskboard claim --reserve ...`（CLI），而 peer-agent v1 **不注入子进程 env**（`pi-peer-agent/src/spawn-api.mjs:14`）；CLI 的 `sessionId` 只来自 `--session-id` / `PI_SESSION_ID`，拿不到则 lease `session_id=NULL`，之后即使 worker 用工具也不会被 `touchSessionLeases` 续租。② **hub 回收不识板租约**：pi-auto 判活契约 `pendingWork = keepAlive / pendingTimers / pendingBg`，不含 taskboard lease；worker 只持板租约时可能被 hub 判空闲回收。 | **P1** |
| **pi-agent-handoff** | 共用 allow.json 语义；pump 的 mission 与 `session_handoff` 都是「把活交给新会话」 | `session_handoff`（立即换会话）与 taskboard `create/claim` 无联动；`handoff-watch` 90s 与 pump 15s **两条派活路径并行**，同 cwd 可同时被拉起；同一工作若既建板任务又留 `off+next` 会双跑。 | **P1**（流程约定） |
| **pi-mailbox** | DESIGN 预留 `mailbox-send --session-id ... --pin --follow-up` 通知与复用空闲会话（DESIGN §6.4/§7） | **未实现**：代码无 `--notify-*`、无 mailbox 调用、无同 cwd 空闲会话复用分支；README 已注明「当前只走 pi-peer-agent spawn」。终态/blocked 无人通知，只能靠 `list/show` 现查。 | **P2** |
| **pi-hub** | pump 经 peer-agent → hub `/v1/handoff`；brief 含 taskId+attempt 使不同任务不撞 hub brief 去重 | ① hub `MAX_LIVE`（本机 5）与 boot `kickoffsPerDay` 不参与 pump 预检；② hub 的 session 列表/回收看不到 taskboard 状态根；③ 同 brief 重放去重会返回 dedupe:true，pump 会记 `spawned` 但无新会话，当前靠随机 reservation token 避免。 | **P2**（随 P1 配额统一） |
| **pi-subagents** | 无直接调用；worker 可自行派 subagent | taskboard 扩展在子代理进程 **不注册工具**（`inChildProcess() return`，`extensions/pi-taskboard.ts:42`），子代理只能走 CLI；符合工具面纪律，但文档/prompt 需写明。 | OK（提示） |
| **pi-plugin-kit** | 复用 `agentDir`/`pidAlive`/`procStart`/`sessionIdentity` | 口径一致，无第二套路径/进程判活。 | OK |
| **pi-orchestrator**（退役） | 已从 `settings.packages` 摘除 | 仓内 `package.json`/`tsconfig.json`/`scripts/ci-matrix.json` 仍编入它；`docs/ownership.md` 仍把 `state/orchestrator` 列为 8 个状态根之一、把 pi-orchestrator 写成 mailbox/spawn 读者，且**未登记 pi-taskboard 的独立配额读方对拍**（contract-check C31 现只对拍 orchestrator ↔ peer-agent）。 | **P1**（门禁/文档债） |
| **host-budget / slots** | 边界=不双写；DESIGN §2 明确 | 无单向适配器：板内 `max_parallel` 不读 `slots` 活跃会话数；`--lock` 与 `dev-lease` 同名易混。 | **P2** |

补充：`import-orch` 未实现（本机无旧账本，不阻塞）；`pump --once` 未传 `--reuse-live` / mailbox 通道。

---

## 3. 迁移路线（逐步脚本化 + 可度量检验）

原则：**每个工作区同一时刻只有一个主调度器**；先对齐接口再开自动派发；每次只迁一个工作流，旧路径关闭后再迁下一个。

### 阶段 0：开自动派发前的对齐（必须先做）

1. **统一只读口径**（避免第二份 drift）：
   - pump 的 spawn 配额改为与 peer-agent 同源/同式（按 ledger `at` + `reused!==true`），或直接调 `spawn-api` 导出；补一条 C31 式对拍机检 + 坏值必红阴性对照。
   - allow.json 解析与 peer-agent 同式（realpath、env 变量优先级）；把 pi-taskboard 登记为正式独立读方。
   - 预检补「同 cwd 活 peer ≤ `PI_SPAWN_MAX_PEERS_PER_CWD`」/ hub `MAX_LIVE`（至少读 hub settings/health 或交给 peer-agent 前先查一次）。
2. **修会话身份/心跳链路**：确认 hub 拉起会话是否带 `PI_SESSION_ID`；带则 brief 里写 `--session-id "$PI_SESSION_ID"`，不带则给 CLI 加可用的身份注入/让 brief 指导设置，保证 `touchSessionLeases` 能命中；纯 CLI 路径明示 `heartbeat` 或 `taskboard run`。
3. **补 pi-auto 判活联动**：最小改动是 taskboard 扩展在持有 lease 时置 keepAlive（或把板租约纳入判活契约的待办件），避免 hub 空闲回收停掉 worker。
4. **文档/门禁收口**：ownership 标注 pi-orchestrator 已退役（或保留只读却注明）、登记 taskboard 为 `state/session-spawn` 独立读方并纳入对拍；移除/标注 ci-matrix 中退役包（或说明保留只读原因）。
5. **装 timer 从观察开始**：装 `taskboard-pump.{service,timer}`，先用 `--dry-run` 或仅白名单 2 工作区 + 空板跑 24h，确认 `pump` 零副作用、无锁/权限问题。

### 阶段 1：单工作流试点（建议 y700-elden 或 lobcorp-remake-rs 二选一）

候选（低风险、可回滚）：
- 把 y700-elden `host-queue` 中「需要 agent 处理」的一类条目改成：host-queue 保持周期触发，命中时 `taskboard create`；worker 用 `taskboard run`/claim→done 闭环。
- 或把一次 `handoff-watch` marker 场景改成 taskboard 任务：`taskboard create --cwd <项目> --spec-file ...`，不再写 `auto_switch off+next`。
- 关闭该工作区旧路径（`handoff-watch --disable <path>` 或从 queue.json 去掉该 job），只保留 taskboard。

### 阶段 2：按清单逐项迁移

| 顺序 | 迁移对象 | 前置条件 | 做法 |
|---|---|---|---|
| 1 | y700-elden `host-queue` 里需 agent 的条目 | 阶段 0 + 试点通过 | 脚本作 producer：`taskboard create --key host-queue:<job>:<date>`；worker 完成回写 |
| 2 | 项目定时脚本（limbus daily-round / ux-probe 等） | 若只是纯脚本可不动；需并发/审计才迁 | 外层套 `taskboard run` 或到点 `create` |
| 3 | `auto_switch off+next` 的下一批交接 | 阶段 0.3/0.4；明确主从 | 有明确任务面的改 `taskboard create`；纯「续做意图」留在 handoff-watch |
| 4 | `pi-hub boot-sessions.json` 定时 prompt | taskboard 需补 `not_before`/周期，或保留外部定时器作 producer | 到点由脚本 `create`；或仍由 boot 定时拉会话，但会话首步从板 claim |
| 5 | CI 失败驱动 | 可选 | `ci-watch` 红时 create 一条任务；不自动修 |

### 阶段 3：退役重叠机制

- 迁移完的工作区：停用对应 `handoff-watch` 白名单 / 旧 boot-sessions 定时条 / host-queue job，并在规则/skill 中写「该工作区主调度器 = taskboard」。
- 仓内清理退役 orchestrator 的活跃引用（或明确冻结只读），避免新会话按旧文档去调 `pi-orch`。

### 成效度量（每阶段前后取同一窗口对比，命令可复核）

| 指标 | 取数方式 |
|---|---|
| 任务闭环率 | `board.db` tasks state 分布（done / failed / blocked / cancelled / stuck） |
| 领取延迟 | events `create`→`claim`（或 `pump.reserved`→`claim`）时间差 p50/p95 |
| 重复执行/双跑 | 同 cwd、同时间段 spawn ledger 条数 vs 板 `attempt`；`handoff-watch --dry --json` skip 原因；hub `dedupe` 命中 |
| 空转/超时 | `pump.spawn_unknown`、`reservation.expired`、`lease.reaped` 事件计数；`queue_reason` 分布（`cwd_not_allowed`/`budget:*`/`spawn:*`） |
| 配额撞墙 | spawn ledger 1h 计数 vs `PI_SPAWN_MAX_PER_HOUR`；hub `too_many_live` 次数 |
| 人工越权 | events 中 `force`/`cancel` 审计条数 |
| 资源冲突 | `resource_locks` 拒绝事件（claim exit 3 `lock-busy`）；`slots`/`dev-lease` 争用日志 |
| 老路径残留 | handoff-watch 接管次数、boot-sessions 触发次数是否随迁移下降 |

**验收判据（脚本化有效的定义）**：试点工作区连续 1 周满足 ① `pump` 零重复执行（同 task 同时段 ≤1 活跃 lease）；② ready→claim p95 ≤ 60s（timer 15s + 随机延迟内）；③ 无 TTL 外僵尸 reservation / lease；④ 失败均落 `failed|blocked` 且有 `queue_reason`，无静默丢失；⑤ 旧调度路径关闭后该工作流产出不掉、人工介入不增。

---

## 建议下一步

先做 **阶段 0 的 1/2/3**（都是小改动：配额与 allow 同源 + CLI 会话身份 + pi-auto 判活联动），并补对拍机检；然后装 timer 以空板/`--dry-run` 观察一天，再选 y700-elden 或 lobcorp-remake-rs 做第一个试点。


---

## 已修（2026-12-17 续做，22/22 用例）

- `pump.mjs`：spawn 小时配额改为与 `pi-peer-agent` 同口径（ledger `at ∈ [now-1h, now]` 且 `reused !== true`，坏文件跳过）；
  allow.json 解析改 strict fail-closed（version/defaultEnabled/workspaces 形状全校验）+ 路径优先级 `PI_SPAWN_ALLOW_FILE` >
  `PI_AUTO_AGENT_STATE/takeover/allow.json` > `<agentDir>/state/auto/takeover/allow.json`（保留 `PI_TASKBOARD_ALLOW_FILE` 测试覆盖）+ cwd realpath 比较。
- `core.mjs`：`claim --reserve` 在调用方未带 sessionId 时，用 `reservation.worker_session_id` 回填 `lease.session_id`，
  修复 pump 拉起的 CLI worker 后续调用 `taskboard` 工具时 `touchSessionLeases` 命中不了的问题。
- 新增 2 条 pump 测试（allow 解析/优先级/fail-closed/尾斜杠；ledger 配额窗口与 reused 排除）；测试 20→22。
- 工具 `taskboard` 补 `config` action（此前只有 CLI 能改 board `max_parallel/enabled`）。
- 仍未做：pump 预检同 cwd 活 peer / hub `MAX_LIVE`；mailbox 通知/复用空闲会话；ownership/CI 里退役 orchestrator 的活跃引用与独立读方对拍；
  pi-auto 判活契约纳入板租约（现依赖 `keepAlive`，worker 若 `off` 仍有被回收风险）。


## 续修（2026-12-17 第二批，28/28 用例）

- pump 瞬时/容量失败（`too_many_peer`/`too_many_live`/retryable）写 `queue_reason=spawn:<reason>@<epochMs>` 冷却 60s，冷却内零写盘/零 event；到期重派，手工 claim 不受影响（不再每 15s 刷失败事件）。
- CLI claim 默认 `lease.pid=NULL`（只按 TTL 回收，避免短命 CLI 退出 5s 后被 `pid-gone` 误回收）；显式 `--pid` 仍探活（非整数不回落 CLI pid）；`taskboard run` 显式绑定长驻包装 pid+procStart 并自心跳；`core.claimTask` 区分 `pid=null` 与未提供；CLI owner 在 pid=null 时回落 `"cli"` 以保 `created_by`/`cancel --owner`。
- pump 预检同 cwd 活 peer / hub MAX_LIVE 仍以 peer-agent 失败+60s 冷却兜底，未新增 mailbox presence 独立读方；mailbox 通知/复用空闲会话仍未做。
