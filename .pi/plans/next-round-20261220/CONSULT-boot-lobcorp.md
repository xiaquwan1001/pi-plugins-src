# CONSULT：lobcorp 规划任务会话停止后如何自动拉起新规划会话（plugin ↔ hub 两侧商议稿）

> lane b（只读产出，2026-12-20）｜对应审计证据：`.pi/plans/next-round-20261220/evidence/boot-lobcorp-audit.md`
> 口径：用户「注意 lobcorp 用现在的自动化插件每当规划任务的会话停止，没有其他方式拉起负责规划任务的新会话，这个也要在 plugin 和 hub 两侧商议」。
> 本文同时给 **plugin（pi-plugins/pi-taskboard + pi-auto-boot 侧）** 与 **hub（pi-hub-server 侧）** 的职责、方案选项、验收判据与待拍问题 Q1–Q8。

## 0. 一句话现状（实证见 evidence §2）

lobcorp 的「规划任务会话」（每轮父会话/`parallelism-planner` peer，当前 live 样本 `d82cd76a` 首条消息=`规划任务并派发`，手动经 hub `POST /v1/sessions`+`/prompt` 创建）**不在任何自动拉起表里**：
- `~/.config/pi-hub/boot-sessions.json:17-24` 的 `every:"*/30 * * * *"` 保活条目 `enabled:false`（全部 7 条都 false）；
- `boot-list.txt:2` 只有每日一次 `@at 09:00`（今日已命中→之后恒 `ran_recently`）；
- `taskboard-pump.timer` 15s 只派 `state='todo'` 任务，lobcorp 板 `ready=0`、且板上没有「规划」任务类型；
- `pi-handoff-watch` 只认 pi-auto 在 `session_shutdown` 写的 marker，会话被 stop/kill/reap 不留 marker；
- hub 自 0.63.2（boot-slim-b4）起已删 boot 调度（当前 0.69.0），只留 `POST /v1/sessions {boot:true}` + `GET /v1/sessions?live=1` + `/v1/handoff`；
- 关键判据缺口：boot 的 live 判据是 **cwd 粒度**（`pi-taskboard/src/boot/decide.mjs:81`），既无「角色/规划会话是否 live」维度，也**没有 stop 事件**。

## 1. 问题定义与二义（先请 Q1 拍板）

「负责规划任务的新会话」在 lobcorp 现口径下有两类候选，两者目前**都无自动拉起**：
- **(a) 每轮父会话（规划并派发）**：由它写 `.pi/plans/r<N>/PLAN.md`、建板任务、收口；现行由人开（`d82cd76a`）。
- **(b) 常驻并行度规划 peer**：`.pi/state/parallelism-peer.json:2 role=parallelism-planner`、`:9 howToWake=「每轮开工先查 session 是否活着；不活则 spawn_peer_session 重拉」`——它的重拉依赖「还有别的活会话」来执行 `spawn_peer_session`，规划会话自身停止时无主体执行（`USER.md:29-30`）。

建议本商议按 **(a) 为主、(b) 同机制复用** 设计：机制做成「按角色哨兵补位」，不把 lobcorp 具体流程硬编码进插件/hub。

## 2. 两侧职责边界（建议，待 Q2/Q3 确认）

| 层 | 现状 owner（证据） | 建议负责 | 明确不做 |
|---|---|---|---|
| **plugin 侧** · pi-taskboard `boot` | boot 判定/状态/名单/拉起重试归 pi-taskboard（`docs/ownership.md:97`；`pi-taskboard/src/boot/{run,decide,schedule,config,ledger}.mjs`） | ① 决定「该不该拉起一个新规划会话」的判据与去重（含角色维度/停止后延迟/配额/冷却）；② 首轮角色 brief 的入口约定（项目 `.pi/boot/INBOX.md` 或条目 `name`/role 文案）；③ 状态账本（`boot-state.json`）与 journal 可观测 | 不直接 spawn 进程（只走 hub `POST /v1/sessions`）；不解析项目台账文法；不改 hub 协议 |
| **plugin 侧** · pi-auto-boot | `.pi/boot/{INBOX.md,pointers}` 首轮注入（`pi-auto-boot/src/units/boot/index.ts:79/85`） | 继续只做「boot 位触发 + 读项目自述投首轮」；规划角色简报由项目 `.pi/boot/INBOX.md` 或新条目文案承载（若 Q5 选 INBOX 方案） | 不判断是否该拉起；不 spawn |
| **plugin 侧** · pump / handoff-watch | `pi-taskboard/src/pump.mjs:154`；`~/.pi/agent/bin/handoff-watch` | （可选）pump 新增「规划类任务/角色」或把规划会话纳为可复用/可派发目标需单独评估；handoff-watch 维持 marker-only 边界（不扩成 stop 监视器，除非 Q4 另裁） | 不把「cwd 有活会话」当规划会话存在的证明 |
| **hub 侧** · pi-hub-server | 会话生命周期唯一 owner：`POST /v1/sessions`（`src/server.mjs:3078-3125`，`boot:true` 透传 `:3092-3095`）、`GET /v1/sessions?live=1`（`:2882`）、`POST /v1/handoff`（`:3135`）、idle reap（`src/config.mjs:47`）、idempotency `clientRequestId`（`:3117`/`session-create-idem.mjs`）、`maxLive`（`~/.config/pi-hub/settings.json:2`=30） | 提供**可判定的会话事实**与**原子准入**：live 行已含 `cwd/name/firstUserText/pid/liveness/inactive`（实测 C10）；如需 Q3 的角色元数据/停止事件/`onlyIfNoRole` 原子守卫，由 hub 定义并出契约 | 不承担调度/白名单/配额判定（boot 调度已归 plugin，B4 后不再回收）；不维护 `boot-sessions.json`；不主动拉起 |
| **项目侧**（lobcorp） | `.pi/boot/pointers`、`.pi/state/parallelism-peer.json`、`.pi/prompts/round.md`、USER.md | 提供稳定的「规划会话身份标记」（name 或 `.pi/state/...` 哨兵）与角色 brief 入口 | 不靠人手每次开规划会话 |

## 3. plugin 侧方案选项（按改动从小到大）

### 方案 P0（零代码，纯配置，最小改动）
- 把 `boot-sessions.json:17-24` 的 lobcorp `every:"*/30 * * * *"` 条目改 `enabled:true`（并在 lobcorp `.pi/boot/` 补 `INBOX.md` 或改 `pointers` 首行写明「你是规划任务会话，先读 PLAN 最末 §N 并规划派发」），或另加一条同 cwd 的 every 条目 `name:"lobcorp 规划任务"`。
- 也可同时把 `boot-list.txt` 的 `@at` 改为周期性（但名单只支持单一 `at`，每日一次，不能做「停止后补位」）。
- **优点**：今天就能生效，不动任何源码/协议。
- **风险/边界（必须如实告知）**：
  1. **cwd 粒度**：lobcorp 仍有 live worker 时 `decide.mjs:81` 会 `skip live` ⇒ 规划会话死了也不会补；反之有 live 规划会话时 worker 是否被挡与该条目无关（pump 走 peer-agent，不经 boot）。
  2. **配额**：全局 `kickoffsPerDay:5`（`boot-sessions.json:4`）会被该 cwd 的拉起计数消耗；every 30min 但一天最多 5 次。
  3. **通用首轮**：不写 INBOX 时只是 `pointers` 的「开工三步」，可能拉起普通轮次会话而非规划会话。
  4. **`coveredBy`**：常驻 schedule 项 enabled 后，名单项同 cwd 会被标 `coveredBy:"permanent"` 不再独立触发（`config.mjs:175-190`）——需确认 09:00 名单语义是否仍要保留（建议保留常驻项、把规划 brief 写进项目 pointers/INBOX，避免双重语义）。
- **适用**：只要「无 live 会话时每 30 分钟补一个 lobcorp 会话」即可接受（近似保活），不要求严格角色语义。

### 方案 P1（小改 pi-taskboard boot 判定：角色感知，推荐作为正式方案）
- 在 boot 条目模型加入最小角色判据（不改 hub 协议），二选一/组合：
  - `role` 或 `sessionName` + 判定：查 `GET /v1/sessions?live=1` 的 `name`/`firstUserText`（live 行已含，C10 实测 `firstUserText:"规划任务并派发"`）或项目哨兵文件（如 `.pi/state/parallelism-peer.json` 的 sessionId 是否在 live 集合），仅当**该角色无 live** 时才 open；同时保留 cwd live 结果用于报告但不阻塞角色补位（`decide.mjs:81` 增 `roleMatch` 分支，或按条目 `scope:"role"` 放宽 cwd-live 判据）。
  - 拉起条目支持 `name`（已有 `run.mjs:389`）+ 角色 brief：优先复用 pi-auto-boot 现有单通道（项目 `.pi/boot/INBOX.md`，注意 24h 过期与一次性 CAS 边界）或条目级固定 `kickoff`（需评估是否违反 boot-inbox-converge「prompt deprecated」口径 → 建议仍走 INBOX/pointers，或新增专门的 `roleBrief` 字段并只由 pi-auto-boot 投）。
  - **停止后 N 分钟补位**而非每 30 分钟轮询：可结合「角色上次 live 观测时间」或 hub 若提供停止事件（见 H2）触发；至少在 `scheduleDecision` 上加冷却/最小间隔与每日上限，避免 reap(10min) 循环刷会话（对照 median-boot-forensics-r1 事故：`prompt_rejected` 不落账 → 每 tick 重拉；必须「拉起成功即落账/失败也要离开可重试饥饿态」）。
- **验收**：新增纯函数单测 + 注入 fake hub（`boot` 已有测试范式）：规划会话 live → `skip role_live`；规划会话停止而 worker live → `open`；无角色标记 → 退回旧 `live` 判据；负控：disabled/配额/冷却/重复 tick 幂等、不双开（`clientRequestId` 兜底）。
- **风险**：判据要避免「worker 名/首条文本误命中规划角色」；`.pi/boot/INBOX.md` 是一次性+24h 过期，长期规划角色说明更适合放 `pointers`（每行长驻）或专门的 role 简报入口（需 pi-auto-boot 配合或项目侧用 pointers 首条固定说明）。

### 方案 P2（较大改动，备选）
- 在 taskboard 板里增加「规划任务/角色任务」类型，让 pump 统一派发（把规划会话也当 worker 派）：可复用 pump 的 reservation/去重/配额/复用逻辑，但要把「常驻角色」与「一次性任务」区分，且易与板 ready=0 语义冲突，改动面大，**不建议本轮做**。
- 或扩展 `handoff-watch` 成为「stop 后接手」watcher：需要新事件源（hub 停止事件或进程存在检查），会改变其 frozen 契约（`handoff-watcher-20261210/PLAN.md`），**不建议**；优先用 boot 通道。

## 4. hub 侧能做什么 / 边界（选项 H0–H3）

- **H0（现状即可，零改动）**：hub 已经提供 plugin 侧方案 P1 所需全部原语：`POST /v1/sessions {cwd,name,model,boot:true}`（`src/server.mjs:3078-3125`；`name` 已支持 `:3107`；`boot` 回显 `:3114`）、`GET /v1/sessions?live=1`（`:2882`，行内含 `cwd/name/firstUserText/pid/status/liveness/inactive`，C10 实测）、`clientRequestId` 幂等（`:3117`，防并发双开）、`maxLive`（settings.json=30）。若 Q3 判「live 行的 name/firstUserText 足够做角色判据」，则 hub 侧**无需任何代码改动**。
- **H1（建议 hub 确认/补的最小语义）**：给 live 行或 `POST /v1/sessions` 增加「角色/标签」透传（如 `role:"planner"` 或 `meta`）并保证体现在 `GET /v1/sessions?live=1` 行里；或明确「`name` 作为角色标识」的稳定性契约（`name` 可被用户/会话改名 `POST /v1/sessions/:id/name`，不适合当唯一角色键 → 若选 name 需 hub/plugin 都接受其可变性）。另需 hub 明确「attach（桌面持有会话）时 `boot` 回 false、不 spawn」语义（`server.mjs:3094`）在规划补位场景下的期望（Q4）。
- **H2（原子准入/停止事件，可选）**：若希望避免「plugin 判完 live 与 POST 之间的竞态」，hub 可提供 `POST /v1/sessions` 的 `onlyIfNoLive:{cwd|role|name}` 原子守卫（在 hub 内同一锁下判定，已存在就 200 返回现有会话而不 spawn）；或提供 `session_stopped/session_reaped` 事件（SSE/日志）供外部 watcher 消费。**这会扩 hub 协议面，需 hub 侧评估契约/版本/测试成本**，本轮不阻塞 P1（P1 可用 `live=1` 查询 + `clientRequestId` + 冷却窗把竞态压到可接受）。
- **H3（不推荐）**：hub 重新承担 boot 调度/白名单（与 `boot-slim-b4` 方向相反）——明确不在讨论范围。

## 5. 推荐方案与最小改动

**推荐：阶段 1 用 P0 止血（配置层，可立刻做但需接受 cwd 粒度/配额/通用首轮三个边界）＋ 阶段 2 落地 P1（pi-taskboard boot 角色感知判据 + 项目侧角色 brief/哨兵）＋ hub 侧按 H1 确认字段语义（默认 H0 即可，不新增协议）。**
- 最小改动清单（plugin 侧）：
  1. `~/.config/pi-hub/boot-sessions.json`：lobcorp 保活条目 `enabled:true`，明确 `name`（角色可辨识），或新增一条角色化条目（注意 `coveredBy` 与 `limits.kickoffsPerDay`）。
  2. lobcorp `.pi/boot/pointers`（或 `INBOX.md`）补「规划任务会话」的稳定入口说明（不写当日任务，只写工作面指针/角色约定）。
  3. `pi-taskboard/src/boot/{config,decide,run,schedule}.mjs` + `test/boot*.test.mjs`：角色判据（role/哨兵/lastLive）+ 冷却/落账 + 阴性控制。
- hub 侧最小改动：默认 **0 代码**；若 Q1/Q3 选角色元数据方案，则 H1（字段透传 + live 行回显 + 测试）。

## 6. 验收判据（可机检建议）

1. **场景 A（规划缺失补位）**：lobcorp 无规划角色 live（可保留 worker live）→ 下一拍 tick（或 N 分钟内）`taskboard boot --tick schedule` journal 出现 `BOOT ok ... cwd=/home/xuqianhui/lobcorp-remake-rs`，新会话首条为规划角色 brief/`规划任务并派发` 等价物；`boot-state.json` 落账（`runs`/`days`）。
2. **场景 B（已有规划不重拉）**：规划角色 live 时同条目 `skip reason=role_live|live`，不产生第二个会话（`GET /v1/sessions?live=1` 计数不变）。
3. **场景 C（停止后补位，无 marker 路径）**：模拟会话 stop/kill/reap（不留 `state/auto/next/*.json`）→ 补位发生；验证不依赖 handoff-watch marker。
4. **场景 D（配额与幂等）**：达到 `kickoffsPerDay`/冷却时 `skip` 且 journal 有 reason；同一 tick 重放不双 spawn（`clientRequestId` 生效）；失败路径不进入每 tick 重试饥饿态（对照 median-boot-forensics-r1）。
5. **场景 E（负控）**：`enabled:false` / `boot-list` `ran_recently` / hub unreachable / `maxLive` 满 时行为与现有口径逐字一致；`--dry-run` 零写盘。
6. 文档：`docs/ownership.md`、`pi-taskboard/README.md`、`pi-hub-server/README.md`（若 H1）同步边界；不改 `expected-paths.txt` 外文件。

## 7. 待拍问题（plugin/hub 需拍板）

- **Q1（角色定义，先拍）**：「负责规划任务的会话」指 (a) 每轮父会话（规划并派发）、(b) 常驻 `parallelism-planner` peer、还是 (c) 两者都要？推荐 (a)+(b) 共用一套角色机制，先落 (a)。
- **Q2（调度归属）**：确认补位判定继续归 **plugin（pi-taskboard boot）**、hub 只提供会话事实/准入（延续 `docs/ownership.md:97` 与 boot-slim-b4），不把调度挪回 hub。推荐「是」。
- **Q3（角色判据的数据面）**：用 live 行的 `name`、`firstUserText`、还是项目哨兵文件（`parallelism-peer.json` 的 sessionId/pid 与 live 集合交集）判「规划会话存在」？若用 `name`，hub 是否保证不被改名破坏（`POST /v1/sessions/:id/name` 可改）？是否要 hub 增加 `role` 元数据透传（H1）？推荐：项目哨兵 + 可选 `role` 字段；不单靠可变 `name`。
- **Q4（attach/桌面持有与停止语义）**：hub 在 attach 时 `boot` 回 `false` 不 spawn（`server.mjs:3094`）；规划补位遇到 attach（人机同时开着）应 skip 还是照常返回现有会话？以及「用户主动 stop 规划会话」是否应触发补位（还是用户 stop 就是明确要停，需要抑制一段时间/开关）？推荐：可配 `suppressUntil`/人工 stop 后冷却，但默认仍补位（用户需求就是停止后能拉起）。
- **Q5（首轮角色正文走哪条通道）**：维持 boot-inbox-converge 的「单通道」——把规划角色说明放项目 `.pi/boot/pointers`（长期）还是 `.pi/boot/INBOX.md`（一次性、24h 过期、认领即 rename）？还是给 boot 条目加 `roleBrief` 字段（需要 pi-auto-boot/契约变更）？推荐：先放 `pointers` 稳定入口（避免 INBOX 过期/一次性语义与「每周都要拉起」冲突），必要时当轮写 INBOX。
- **Q6（配额与频率）**：lobcorp 补位的 `every`/冷却/`kickoffsPerDay` 取值（当前全局 5/天，every 30min 名义 48 次/天但实际受 live 抑制）；是否需要为角色补位条目单独限额（如 `limits.kickoffsPerDay:8`）？推荐：按 cwd 限额 ≤5–8/天并加「仅角色缺失时」判据，避免刷会话事故复现。
- **Q7（hub 是否要原子准入 `onlyIfNoLive`）**：当前 plugin 判 live + `POST` 之间存在竞态（两个 tick/其它会话同时补位）；`clientRequestId` 只能防同 key 重放，不能防「同角色不同 key」。是否需要 hub 增加原子守卫（H2）或接受用冷却窗 + 哨兵锁缓解？推荐：先用 plugin 侧哨兵锁/冷却（零协议变更），若出现双开再评估 H2。
- **Q8（审批/写面与发布）**：本轮只出商议稿不改配置/源码；实际落地需要谁授权修改 `~/.config/pi-hub/boot-sessions.json`（现由 plugin/用户维护）与 lobcorp `.pi/boot/*`；hub 若选 H1/H2 需排进 hub 发版窗口（当前生产 hub 未重启/版本待核）。推荐：Q1–Q7 拍板后，plugin 侧配置+代码另开批（附阴性控制），hub 侧按 H1/H2 决定是否单开 hub 计划。

## 8. 分歧点（当前已识别）

1. **P0 是否够用**：配置层开启 every 30min 能解决「没有通道」，但解决不了「worker live 时规划会话不补位」与「拉起的不是规划角色」（G2/G5）；若用户要求严格「规划任务会话」，必须走 P1。
2. **角色键选型**：`name` 可变 vs 哨兵文件/role 元数据稳定；plugin 与 hub 可能各有偏好（Q3）。
3. **是否给 hub 加事件/原子准入**：plugin 侧希望低耦合（不加协议），hub 侧可能担心把业务判据塞进 hub 破坏薄接口边界（Q2/Q7）。
4. **人工 stop 是否视为抑制信号**：用户口径「每当停止都要能拉起」与「主动 stop 应该停住」存在语义张力（Q4）。
