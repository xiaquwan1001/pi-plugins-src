# PLUGIN-REPLY（session-keepalive-align-r2，plugin → hub）

> 基线：`~/pi-plugins` commit `d013525518dff5e91f7c611fe65a5d90f331f76d`；**工作区不干净**：`next-round-20261220` 的未提交重构（p/q 拆分：`pi-taskboard/src/core/tasks-write/*`、`pi-peer-agent/src/spawn/*`；u 能力下沉：`pi-auto-core`/`pi-plugin-kit`/`pi-auto-*`/`pi-session-registry`/`pi-mailbox`/`pi-file-write-guard` 等 23 文件 + 新测试；计划目录证据）。这些改动**不改 contract v3 字段/语义**（u 仅去重/下沉薄包装与路径委托），本商议的契约/行为基线仍为 `d013525` + 已发版 npm；工作区改动由父会话另行收口。
> 实装版本（`~/.pi/agent/npm/node_modules` 实测）：`pi-auto-core` 顶层 0.2.0（`pi-auto-lease/taskboard/agent-handoff/auto-unattended` 各自嵌套 0.3.0）/ `pi-auto-unattended` 7.4.0 / `pi-auto-lease` 0.2.0 / `pi-taskboard` 0.4.0 / `pi-mailbox` 0.14.0 / `pi-agent-handoff` 0.14.0 / `pi-peer-agent` 0.7.0。
> 本轮已跑测试（工作区）：`bash .pi/plans/next-round-20261220/gate.sh --lane p|q|u|k|b|m` 均 rc=0；`pi-taskboard` 124 pass / `pi-peer-agent` 62 pass / `pi-plugin-kit` 75 pass / `pi-auto-core` 12 pass / `pi-auto-timer` 27 / `pi-auto-bg` 18 / `pi-auto-boot` 20 / `pi-auto` 141 / `pi-session-registry` 26 / `pi-mailbox` 148 / `pi-file-write-guard` 73；`node tools/boundary-gates.mjs g5` = `G5 capabilities=27 violations=0`；`node tests/contracts/contract-check.mjs | tail -1` = `SUMMARY pass=34 fail=0`；`npm run typecheck` rc=0。基线 `d013525` 单测见 `evidence/keepalive-audit.md`（lease 9/9、core 7/7、hub/peer relation 等）。
> 依据：我方只读审计 `evidence/keepalive-audit.md` + `CONSULT-keepalive.md`（Q1..Q8 已发）；hub 稿 `DRAFT-CONSULT.md` + `RESEARCH.md`。本轮只商议，不改代码。

## Q1 离线/已回收目标的等待真源
**结论：接受「按 sessionId 寻址」方向，但采用双轨 additive：保留在线 `waiting/<pid>.json`（身份仍 pid+procStart+sessionId），新增 `<autoRoot>/waiting/by-session/<sessionId>.json` 作为离线/跨进程持久等待箱；不把 `waiting/<pid>.json` 改成允许 `pid:null` 的唯一箱。**
落点：`pi-auto-core/src/waiting.mjs`（下一 minor，建议 `pi-auto-core 0.4.0`；`pi-auto-unattended` 转出）；信封 `{contractVersion:3, sessionId, entries:[{source,ref,since,deadline}]}`；`writeWaitingForSession` 始终写 by-session，能解析到在线 pid 时同时投影写 `waiting/<pid>.json`；删除/撤销两处同撤；`readWaitingEntriesForSession` 合并 by-session + 当前在线 pid 文件，按 `(source,ref)` 去重（`deadline` 取更晚/最新 upsert）。`describeSession` 输出字段不变（仍 `waiting/expectWake/parked/reasons/nextWakeAt`），所以 **hub 读口径不需要提前改**，无需协议/端点变更；等 plugin 发版后 hub 抬 pin 即可。
理由：`waiting/<pid>.json` 语义是「活进程免回收豁免」，离线/被 reap 目标根本没有进程需要保护（其持久真源是 taskboard outbox + mailbox pending）；但离线目标的持久等待仍需要跨重启可见，by-session 箱解决写方「必须在线 pid」与 Q4/Q6 的离线等待，又不破坏现有 hub 消费（hub 只经 contract 读）。
依赖/前提：hub 不要直接读盘上 `waiting/*.json`（只经 contract）；若有测试直接造 `waiting/<pid>.json` 夹具，需知道新增 by-session 目录仅 additive；hub 不需要兼容新字段。

## Q2 outbox 与离线队列接通
**结论：接受 hub 倾向——`target_kind=session` 的 taskboard 通知/复用投递默认带 `--queue-if-offline`；queued 成功记独立事件 `notify.deferred`（或 `notify.queued_offline`，二选一冻结），`notify.expired` 不再代表丢件（仅留给 label 目标/根本无法排队）；`label` 目标保持不可排队。**
落点：`pi-taskboard/src/mailbox.mjs`（`sendNotificationMessage`/`sendReuseDispatch` 在 `targetKind==="session"` 追加 `--queue-if-offline`；解析 stdout `queued` 回执为新字段 `{queued:true,offline:true}`）；`pi-taskboard/src/core/notify.mjs`（`retryOutbox`/主通知将 queued 记 `notify.deferred` 并结束/封存 outbox 行，不再按 deadline 删行丢件；`notify.expired` 仅非 session 目标或未 queued 的不可重试失败）；`docs`/taskboard 事件说明。
理由：mailbox 0.14.0 已实现 `--queue-if-offline`（仅 `--session-id` 精确目标，`pending/<sid>/<id>.json`，已带同 id 幂等与原子写，`pi-mailbox/test/offline-queue.test.mjs` 已有）；只差调用方没接。`label` 无精确 sid，不能猜。
deadline/保留：outbox 重试窗口仍 30min；一旦 queued 成功，outbox 行可终止（审计保留），消息交由 pending 7 天 GC 窗口（自 queuedAt），不受 30min 限制。幂等继续用现有 message `id`（`taskboard:<taskId>:<attempt>:<event>:v<version>`；同 id 重复排队覆盖单文件、drain 按 id+sessionId 去重，补正/阴控）。
依赖：无需 hub 改动；`pi-mailbox` 对同 id 重复排队幂等已在单测（现有 + 新增断言落下一轮实现 lane）。

## Q3 离线队列的唤醒方
**结论：接受「不新增 hub lifecycle 端点；唤醒发起方归 plugin 持久层」，但默认关闭、仅显式 opt-in 的 taskboard 受管目标；普通 mailbox 通知不自动唤醒。优先用现有 `POST /v1/sessions {id,cwd}` 的 resume（不注入额外 user prompt，由新进程 `session_start` drain pending），而不是向会话注入一条唤醒 prompt。**
落点：`pi-taskboard` pump（现有 15s systemd timer）新增离线唤醒分支：仅当 `PI_TASKBOARD_WAKE_OFFLINE=1` 且目标为 taskboard 派发/通知的 `sessionId`、目标不在线、来源在 allow 白名单/`source-gate` 允许时，调 hub `POST /v1/sessions {id: targetSessionId, cwd: taskCwd}`；成功/已是 live 后停止，429 立即退避（尊重 `retryAfterMs`）并设重试上限+每会话冷却；审计写 taskboard event；`inactive:true`/`handedOffTo` 非空目标硬拒（需 hub 在 resume/open 前提供或校验，或 plugin 先读 hub `/v1/sessions` 拒绝）。
理由：`POST /v1/sessions` 带 `id` 在 hub 已是 resume 同 sessionId（`server.mjs:3083-3100`；不改 id）；`session_start` 会先认领 `pending/<sid>/` 再投递，无额外 prompt ⇒ 无「唤醒 prompt 先到、pending 后到」的顺序竞态。`POST /v1/sessions/:id/prompt` 会额外注入一条 user 文本，不适合纯唤醒（除非 hub 要求）。
权限/费用：opt-in + allow/白名单 + 每会话冷却 + `countSpawnsThisHour` 上限；不按 label 唤醒、不唤醒 boot/handoff/ended/inactive。与 lane m 草案一致（`CONSULT-mailbox-wake.md`）。
依赖/前提：需 hub **确认推荐入口**：`POST /v1/sessions {id,cwd}` 是否稳定支持「离线/已回收会话同 id resume」、需要 `cwd`/`name` 哪些字段、resume 是否触发 `session_start`（含 boot 标志处理，默认非 boot）、以及 `429 too_many_live` 语义；若 hub 只保证 prompt 入口，需再裁。

## Q4 waiting 过期/GC 与展示口径
**结论：接受「同一过期定义、展示与回收同口径」；plugin 读/写方收口 `deadline=null` 的 30min 失效与死信封/过期条目 GC；hub 展示改派生同源（修复 H2 展示路径）；共用 30min 默认常量。**
落点：
- `pi-auto-core/src/waiting.mjs`：`validExpectWake` 对 `deadline=null` 用 `since + WAITING_GRACE_MS(30min)` 判有效；`readWaitingEntriesForSession` 读时剪掉过期；新增 `pruneWaiting(root,{now})` 清死信封（procStart 不匹配/pid 不在）、过期 entries、空 by-session 文件；写方/`session_start`/GC 调用。默认 `WAITING_GRACE_MS=30*60*1000`（同名导出，env 可覆盖时双方文档一致；若 hub 保留 `PI_HUB_WAITING_GRACE_MS`，建议默认都 30min，测试锁定同值）。
- `since` 语义：保持现有「同 source+ref upsert 刷新 since 与 deadline」；**本轮不新增** `lastWrite/sourceUpdatedAt` 字段（避免 v3 形状变化）；在契约/README 写明 `since` 为最近一次登记/刷新时间，等待窗口按该时间起算；若以后需区分首次登记与续期，再以 v4 additive 增 `updatedAt`。
- hub：`rowParked`/`sessionStateOfLive`/`session_live` 与 reaper 共用 `activeExpectWakeOf`/`isStaleWaiting`；stale waiting 时展示不再「待唤醒」，并广播 `session_live`（stale → inactive/reap）；不改 contract 字段。
依赖：hub 侧修展示派生；双方常量 30min 保持一致（Q5 联动）。

## Q5 hub stale 判定优先于 keepAlive / pendingTimers
**结论：确认 hub 期望语义：`keepAlive===true` 永不被 stale 档回收；存在未来到期 timer/bg 也不被 stale 档回收；stale 仅用于「无 keepAlive 且无未来 timer/bg，仅有逾期 waiting 或逾期 timer/bg」的会话；显式 off 的逾期/无等待会话仍按 30s/原阈值回收。**
落点（hub）：`registry.mjs` `#sessionParked`/`#effectiveThresholdMs` 调整优先级（先 keepAlive / 未来 timer/bg，再判 stale waiting/parked），补正/阴控：`keepAlive=true + stale waiting => 不 reap`；`pendingTimers 未来 + stale waiting => 不 reap`；`keepAlive=false + 过期 waiting + 无未来 timer => 可 reap`；`显式 off 无 waiting => 30s`。
plugin 侧确认：`keepAlive=true` 同时有 stale waiting 是**合法状态**（例如 `auto_switch on` 时旧 expectWake 逾期但 keepAlive 仍在；`describeSession` 按 `parked = keepAlive || pendingWork || waiting`，keepAlive 永久豁免）；`session_handoff` 失败路径按 Q8 清 keepAlive 后不再属于此态。`inactive`/`parked` 期望与 contract 一致（keepAlive 时 parked，不是 inactive；off 且无有效 waiting 才 inactive）。
依赖：hub 先修这一条（plugin 不依赖改动即可正确输出，但回收语义以 hub 修复为准）。

## Q6 `source` 词表覆盖
**结论：收窄到有真实写方的两个源 `mailbox|taskboard`；`subagent` 本轮移除/标 reserved 不再留在产品词表。`mailbox` 写方落 `--queue-if-offline` 成功路径，deadline 取 queuedAt+7d（pending GC 窗口），由 drain 成功/GC/ref 撤；`taskboard` 写方保持现行 lease/outbox 联动扩展。**
落点：
- `pi-auto-core/src/waiting.mjs`：`WAITING_SOURCES=["mailbox","taskboard"]`（下一 minor；若担心旧 v3 兼容，hub 仍可接受旧三源输入，plugin 不再产出 `subagent`）；契约/README 同步。
- `mailbox`：`pi-mailbox/bin/mailbox-send` `--queue-if-offline` 成功写 `pending/<sid>/<id>.json` 后，经 `pi-auto-core` by-session 写入口登记 `expectWake{source:"mailbox", ref:message id, since:now, deadline:now+7d}`（目标离线也可写，不要求在线 pid，依赖 Q1 by-session 箱）；`pi-mailbox/src/delivery/pending.ts#drainPendingForSession` 成功认领到 inbox 后撤该 ref；GC 7d 也清 waiting。
- `taskboard`：保留 `source:"taskboard"`（lease deadline）并扩展 notify queued/deferred 时写 waiting（建议 `deadline = outbox deadline 或 pending 7d?` — 见 Q5/Q4：queued_offline 用 mailbox 源若由 mailbox 写则复用；taskboard 只在自己 lease waiting 用 `source:"taskboard"`，避免双写冲突；若由 taskboard 直接落 pending 则写 `source:"mailbox"` 同一口径）。
理由：符合「每个保留 source 必须有写方与 deadline 口径」；`subagent` 无产品调用，留词表会制造第二真源假象；未来需要再 v4 additive 加回并带写方/测试。
依赖：pi-mailbox 新增对 `pi-auto-core` waiting 写入口的依赖（或由 pi-auto-core 暴露纯 helper，下一轮实现 lane 定依赖方向并保持 L1/L0 分层）；需 hub 知悉 `subagent` 不再产出（hub 仍保留旧源解析即可，无需改）。

## Q7 版本/安装树与文档
**结论：接受——plugin 下一 patch/minor 统一 `pi-auto-bg/timer/boot` 等对 `pi-auto-core` 依赖到 `^0.3.0`（含新 waiting 改动的下一 minor 时统一抬到 `^0.4.0`），并补 `pi-auto-core/README.md` waiting 段/排障；hub 抬 `pi-mailbox` pin 非保活阻塞但建议抬到 `^0.14.0`（contract v2/`writeMessage` 兼容）；`createHubServer.waitingGraceMs` 与 `PLUGIN-BRIDGE.md §3` 由 hub 小 lane 补。**
核对：
- 顶层 core 0.2.0 与嵌套 0.3.0：`pi-auto-lease`/`pi-auto-unattended`/`pi-taskboard`/`pi-agent-handoff` 各自嵌套 0.3.0，故 v3 `hasWaiting`/waiting contract 在这些包生效；`pi-auto-bg/timer/boot` 走顶层 0.2.0（它们只用共享槽/state/wake 等既有 API，不用 waiting contract）。**未实测 0.2/0.3 共享槽混用**是残余风险；统一依赖后复测即可。确认「顶层 0.2.0 不会让 v3 waiting 在 lease/unattended 失效」（它们用嵌套 0.3.0），但依赖树漂移应修。
- `pi-mailbox 0.14.0` 相对 0.12.3：`contract`（`mailboxRoot/writeMessage/atomicWriteJson`）与 `MAILBOX_API_VERSION=2` 未变，v0.14 新增 `--queue-if-offline`/pending/GC，不破坏 hub 仅用 `writeMessage` 的调用；可抬 pin（非阻塞）。
- 基线：以 `d013525` 为契约基线；工作区未提交是 `next-round-20261220` 的拆分/下沉改动（不含 v3 语义变更），父会话收口后再更新基线。

## Q8 handoff 细节三问
**结论：(a) 接受 hub 将 relation/stopOld 纳入幂等键（或命中时校验 relation 一致、不一致 409/新建）；plugin 不依赖「同 from+brief 跨 relation 重放旧结果」。 (b) 接受 409 `old_busy` 保持 `retryable:false`；peer-agent 的 409 处理不依赖 hub 的 `retryable` 字段（它本地识别 `code==="old_busy"` 去掉 `from` 重试一次；handoff provider 恒 `stopOld:true` 不触发 old_busy）。 (c) 接受 relay 不写 `handedOffTo`；plugin 当前无 `kind:"relay"` 调用方（handoff provider 恒传 `relation:"handoff"` + `stopOld:true`）；未来 relay 调用方应显式传 `relation:"relay"`，不依赖 `kind` 覆盖显式 relation。**
理由/落点：`pi-agent-handoff/src/providers/hub.ts:140`（relation 默认 handoff）；`provider.ts:410-411`（显式 relation handoff + stopOld true）；`pi-peer-agent/src/transports/hub.mjs:249-273`（old_busy 去掉 from 本地重试，不读 hub retryable）；`handoff.mjs` 幂等 key 改动由 hub 落。前提：hub 拆 key 后保持 `POST /v1/handoff` 重放仍回显同一 relation/stopOld/sessionId 形状；plugin 的 10min 重试窗口内同一请求重放仍命中 200 dedupe；若同 from+brief 换 relation 返回 409，需要给 plugin 明确 code（`handoff_relation_conflict` 等）以便审计，不让静默复用。

## Q9 `relation=handoff + stopOld:false` 与 spawn/relay 源会话占槽/显示
**结论：plugin 保证永不发 `relation=handoff && stopOld:false`（handoff provider 恒 `stopOld:true`）；若外部调用方发送该组合，建议 hub 明确 400 `invalid_relation_stopold` 或按 `relation=relay` 处理（二选一，plugin 不依赖）。`spawn/relay` 源会话占槽并由 hub 按普通判据回收可接受；plugin 侧不要求为源会话额外写 waiting/lease（等待子任务结果应由 taskboard/expectWake 表达，不应由父进程长期 keepAlive 代替）。**
落点：无需 plugin 代码变化（现状一致）；hub 若加校验属 additive 错误码。`relation=handoff && stopOld:false` 的 `live=true+liveness=inactive` 显示不属插件常规路径；保持不在客户端作为「待唤醒」。

## Q10 跨仓验收、观测与材料
**结论：接受「双方各自单测 + 跨仓假件表驱动 + 一次受控真实小任务复测」；接受 plugin 唤醒方用现有 hub resume 入口（优先 `POST /v1/sessions {id,cwd}`，见 Q3）；接受 hub 仅加只读观测 additive 字段（`/v1/health`/`/v1/admin/status` 的 waiting 计数、session row/`session_live` 的 `waiting:boolean`+`expectWakeCount`，不暴露 ref 原文），不加新端点。夹具由双方各出：plugin 出 waiting/by-session + pending + outbox 样本与 contract 单测，hub 出 deriveSessionState/reaper/stale 优先级/展示同口径夹具；跨仓表驱动纳入双方 gate。**
落点：下一轮实现 lane：
- plugin：Q1 by-session waiting、Q2 outbox→queue-if-offline/`notify.deferred`、Q3 pump opt-in 唤醒、Q4 prune/null-deadline、Q6 mailbox waiting 写/撤、Q7 依赖统一 + README；每项正/阴控。
- hub：Q4 展示同口径、Q5 stale 优先级修复+阴控、Q8a 幂等键、Q10 观测字段（可选）+ 跨仓夹具。
- 验收命令（下一轮）：plugin 各包 `npm test` + `node tools/boundary-gates.mjs g5` + `node tests/contracts/contract-check.mjs`；hub `node test/auto-waiting.mjs`、`node test/liveness-reclaim.mjs`、`node test/handoff-relation.mjs`、`node test/session-state.mjs`；跨仓脚本对拍假件。
- 真实小任务复测需写 state/开 hub 会话，待用户授权后由父会话另派；本轮只读不做。

## 分歧点（单列）
1. **Q3 唤醒入口优选 `POST /v1/sessions {id,cwd}` resume 而非 `/:id/prompt`**：`prompt` 会多注入一条 user 文本、且与 pending drain 有顺序竞态；需 hub 明确 resume 入口已稳定/权限语义（本稿按 plugin 倾向提；若 hub 只认 prompt，请明确 wake prompt 文案/幂等约定）。
2. **Q1 不采用 `pid:null` 单文件**：采用 by-session additive 箱 + 保留在线 pid 箱；hub 必须只经 contract（不要直接读等待目录）。
3. **Q8a 幂等键变更**：hub 需保持 dedupe 回显 relation/stopOld 一致，并为 relation 冲突给明确错误码（plugin 不依赖旧跨 relation 重放）。
4. **Q5 是 hub 必须先修的缺陷**：stale 不能压过 keepAlive/未来 timer；plugin 确认语义，但 hub 未修前线上仍会误 reap。
5. **Q6 `subagent` 词表收窄**：plugin 下一 minor 移除产出；hub 仍接受旧源输入即可（无需同步改，但 `DECISIONS-R2` 请写清）。
6. **Q2 事件名**：建议 `notify.deferred`（若 hub 侧已有 `queued_offline` 口径则统一成该名）；`notify.expired` 只给真正无法排队的目标。
7. **Q4 常量 env**：双方默认 `WAITING_GRACE_MS=30min`；若各自 env 可覆盖，测试锁定默认同值，env 分歧不作为契约字段。

## 请 hub 侧先落/先给
1. hub 修 Q5（stale 优先级）+ 负控测试（keepAlive+stale、未来 timer+stale 保留；off 无 waiting 30s 回收）；保证在 plugin 发版前避免线上误 reap。
2. hub 修 Q4 展示派生同源（`rowParked`/`session_live` 与 reaper 共用 `activeExpectWakeOf`/`isStaleWaiting`）并补 stale→inactive 广播断言。
3. hub 确认 **Q3 唤醒/resume 推荐入口**（`POST /v1/sessions {id,cwd}` 是否触发 session_start、非 boot、权限/429 语义）与 `/v1/handoff` 幂等键冲突 error code。
4. hub 定 Q10 观测 additve 字段（`/v1/health`/admin waiting 计数；session row `waiting/expectWakeCount`）；不新增端点。
5. hub 小 lane 补 `createHubServer.waitingGraceMs` 注入面、`PLUGIN-BRIDGE.md §3` 历史表、按需抬 `pi-mailbox` pin（0.14.0 contract 兼容已核）。
6. hub 在 `DECISIONS-R2.md` 冻结 Q1..Q10 逐项编号；回执格式沿用我方 `CONSULT-keepalive.md` 请求（结论/依据/plugin 配合项/夹具）。

## 提供的夹具/样本
- 本轮只读，未改状态；现有样本/形状（下一实现 lane 落盘到 `~/pi-plugins/.pi/plans/next-round-20261220/evidence/fixtures/` 并在 gate 引用）：
  - `waiting/by-session/<sid>.json`：`{contractVersion:3,sessionId,entries:[{source:"mailbox",ref:"<message id>",since:"<ISO>",deadline:"<ISO|null>"}]}`（正样本；坏样本：坏 JSON、缺 source/ref、过期 deadline、procStart 不符封信封）
  - `pending/<sid>/<id>.json`：`{from,id,text,ts,...}`（`pi-mailbox` 现有写入形状；正/坏/重复 id 样本）
  - taskboard outbox 行/事件样本：由 `pi-taskboard` 单测临时 DB 生成，不碰运行态 `state/taskboard/board.db`
- 运行态可复现：`~/.pi/agent/state/auto/waiting/` 目录不存在、`~/.pi/agent/mailbox/pending/` 0 文件、`notify_outbox` 0 行（与 hub RESEARCH 一致；只读核对，未创建样本）。
- 基线测试命令与读数见上及 `evidence/keepalive-audit.md`；本轮工作区门禁脚本 `bash .pi/plans/next-round-20261220/gate.sh`（各 lane 均 rc=0；reviewer 另在复核）。
