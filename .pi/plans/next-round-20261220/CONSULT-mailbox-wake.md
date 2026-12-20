# CONSULT：mailbox 通知是否允许唤醒沉睡会话（能力边界草案）

> 发起：`pi-plugins` lane m（2026-12-20，只读调研）｜对象：`pi-hub`（hub server）／plugin 各包
> 现状与 `file:line` 证据见同目录 `evidence/mailbox-wake-audit.md`。本稿只提议边界，不落代码。
> 关联已达成裁定：`pi-hub/.pi/plans/plugin-state-sync-r2/DECISIONS.md`（Q2/Q3/Q6/Q8）、`CONTRACT-v3.md`、
> `pi-hub/.pi/plans/hub-auto-liveness-r1/NEGOTIATION.md`。

## 0. 一句话结论（提议）

**默认不允许** mailbox 通知唤醒沉睡会话；**若要允许，只允许一条显式 opt-in、同工作区+发送方白名单、由 hub 拥有实际拉起权、
带幂等键/冷却/预算/审计的「同 sessionId 恢复」通道**；不得把「新建一个平级会话」当作「唤醒旧会话」，也不得唤醒
`inactive` 或已 `handedOffTo` 的会话。该结论作为**待拍草案**提交双方确认。

## 1. 现状事实（决定边界的三条硬事实）

1. 默认 `mailbox-send` 投给离线目标 = exit 3，不做任何拉起（`pi-mailbox/bin/mailbox-send:746-755`）；
   `--queue-if-offline` 仅写 `pending/<sessionId>/`（`:618-646`），读方只在**同 sessionId 进程启动后**消费
   （`pi-mailbox/index.ts:179-183,251-261`、`src/delivery/pending.ts:40-93`）——当前没有任何组件把该进程拉起（审计 §6 G1）。
2. 真正的「唤醒」动作在 hub：`requireLive → registry.open` 会以**同 id + 原 sessionFile** spawn 一个 pi 子进程
   （`pi-hub-server/src/server.mjs:1112-1135,3375-3415`；`registry.mjs:266-333`）；它受 `maxLive`/`too_many_live`（`:278-283`）、
   owner 指针（attach/spawn，`:306-333`）约束。`POST /v1/handoff` 是**新建**会话，不是唤醒旧会话（`handoff.mjs:207-211`）。
3. plugin 侧现有的「拉起」都是新建：`mailbox-send -C --spawn-if-missing`（`bin/mailbox-send:578-616`）与 taskboard pump
   （`pi-taskboard/src/pump.mjs:463-476`）→ `pi-peer-agent` → `POST /v1/handoff`；门禁是 `pi-source-gate` 的
   `allow.json`（无值守来源 `mailbox/auto/handoff`，`pi-source-gate/index.mjs:24,92-96`）+ 配额/深度（`policy.mjs:102-160`），
   配额默认 0（不限，`env.mjs:12-24`）。

## 2. 能力边界选项（分层，A→D 逐级放宽）

| 选项 | 内容 | 允许唤醒的状态 | 优点 | 主要风险 |
|---|---|---|---|---|
| **A. 禁止默认唤醒（现状固化）** | mailbox 永不拉起会话；离线只落 pending/exit 3；只有人/操作者经 hub 打开会话才恢复 | 在线（含 parked）；离线→只能等外部打开 | 边界最清晰、零新攻击面、零循环唤醒 | 被 reap 的等待回调会话仍收不到消息（G1 未解），除非人工/别的调度救援 |
| **B. 显式 opt-in 单次唤醒** | 新增显式开关（如 `mailbox-send --session-id X --wake-if-offline`），须同时满足：同工作区在 `allow.json` 白名单、发送方 `from` 在系统白名单、目标状态可唤醒；写 pending 后向 hub 发一次「恢复并投递」请求 | 仅「离线可重建」的同一 sessionId | 保留默认安静；把 Q3「必要时 hub prompt 打开同 sessionId」变成受控单道门 | 需要新幂等/预算/审计；若直接调 prompt 会触发 G4/429 |
| **C. 仅系统级持久收件** | mailbox 通知只入持久收件箱（`pending/` 或 taskboard `notify_outbox`）；只有**指定系统角色**（hub 启动器/boot、taskboard worker 池）被调度器按既定配额拉起并消费 | 系统角色自己拉起的会话；普通会话不因通知被唤醒 | 不新增唤醒面；复用 allow.json + boot 配额 | 普通会话仍不醒；语义上接近 A，只是把「系统级持久收件」写死 |
| **D. 允许 hub 唤醒但设限** | 把 hub 的 prompt/resume 明确为唯一唤醒面：只要带合法凭据就可对任意 revivable 会话 prompt 唤醒；notify/mailbox 仅触发 hub 侧带闸的唤醒 | 离线可重建 + 可能含 parked | 复用现成端点，工作量小 | 现状缺 `inactive`/`handedOffTo` 闸（G3）、窄令牌可跨会话 prompt（G4）、无幂等/预算；直接开放=噪声/循环/槽位风暴 |

## 3. 推荐方案（L2 混合：A 作默认 + B 作唯一 opt-in，D 的闸补硬）

**建议采用：默认 A；允许时走 B；hub 侧按 D 的要求补硬闸。** 具体边界：

1. **默认不允许（A）**：不加参数的任何 mailbox 通知（含 taskboard 通知/outbox 重试/微信/脚本）**不触发任何拉起**；
   对离线会话保持 exit 3（或落 pending，等恢复时投）。`--spawn-if-missing` 维持现状语义（在目标目录**新建平级会话**，
   不冒充「唤醒旧会话」），并收紧 `--spawn-allow` 绕过 `allow.json` 的使用（至少默认不允许，需显式运营开关）。
2. **唯一唤醒通道（B，opt-in 单次）**：
   - 入口只在 `mailbox-send`（以及 taskboard 可选的显式开关）：`--session-id <sid> --wake-if-offline`；
     只允许对**离线可重建**的同 sessionId 生效；与 `--pid/--to/--all` 互斥。
   - **前置闸（缺一不可）**：① 目标 cwd 在 `allow.json` 白名单（复用 `pi-source-gate`，不新造白名单）；
     ② `from` 在系统发送方白名单（建议初版：`taskboard`、`pi-peer-agent`、`hub`、`pi-hub`、`hub-boot` 等固定集合，配置化）；
     ③ 目标会话状态允许：`inactive !== true` 且无 `handedOffTo` 且 `revivable`（由 hub 权威判定，plugin 只照做）；
     ④ 该 `message id` 未在 wake 台账里命中。任一不满足 ⇒ 不拉起、原样保留 pending/exit 3 并带明确 reason。
   - **实际拉起权归 hub**：plugin 只写 pending（消息持久）+ 发一次唤醒请求；hub 负责 `registry.open`（同 id + sessionFile）、
     `maxLive`/429 处理、owner/attach 判定、以及启动后的 pending 投递确认。**不新增 plugin 直连 CLI 拉起路径**。
   - **幂等键**：`wake:<sessionId>:<message id>`（message id 复用现有 24h 台账）+ per-session wake 冷却（建议 5min）+
     per-workspace/小时唤醒预算（默认可先复用 taskboard/spawn 配额或独立 `PI_MAILBOX_WAKE_MAX_PER_HOUR`）。
     同一 id 重试/outbox 重发最多产生一次成功唤醒与一次投递。
   - **审计**：一行 JSONL（`wake.request` / `wake.denied` / `wake.spawned` / `wake.delivered` / `wake.expired`），字段含
     `id/sessionId/from/cwd/reason/budget/pid`；拒绝也要落账（否则无法排障）。
3. **明确红线（无论选哪项都不做）**：
   - 不唤醒 `inactive:true`（用户明确不活跃）与 `handedOffTo`（已交棒）会话；子代理 run 只读不唤醒；
   - 不把 `--spawn-if-missing`/handoff 新建的会话当作「旧会话已唤醒」；不向旧 sessionId 的 pending 之外再写第二份正文；
   - 不允许一次通知触发链式唤醒（A 唤醒后发出的通知不得再唤醒 B，见 §5 循环防护）；
   - 不因 mailbox 通知产生无限重试（outbox 30min 窗口内最多 ~9 次重试，必须被幂等/冷却吸收）。

## 4. plugin 侧 vs hub 侧职责

| 面 | plugin 侧（pi-plugins） | hub 侧（pi-hub） |
|---|---|---|
| 默认行为 | `mailbox-send` 默认保持 exit 3；pending 只在读方启动时消费；不主动拉起 | 不因邮箱文件变化自动拉起任何会话 |
| 唤醒入口 | 提供显式 opt-in 开关（建议 `--wake-if-offline`，仅 `--session-id`）；参数互斥/用法门（exit 2） | 提供**唯一**受控唤醒面：建议在现有 `/v1/sessions/:id/prompt` 之外增加内部/受控「恢复并投递」语义，或明确 prompt 只接收带 wake 头的专用请求；**禁止**把唤醒权散给任意脚本 |
| 状态判定 | 只读 presence 选在线目标；离线时不做「可重建」推断（不在 plugin 复制 hub 状态逻辑） | 权威判定 `revivable` / `inactive` / `handedOffTo` / `presence`（`session-state.mjs:40-125`）；拒绝 `inactive`/`handedOffTo`/子会话 |
| 权限闸 | 发送方 `from` 白名单、`allow.json` 工作区白名单（`pi-source-gate`）；移除/收紧 `--spawn-allow` 绕过 | 鉴权面：唤醒只接受 device/primary 或 operator，**禁止会话窄令牌跨会话唤醒**（现状窄令牌放行 prompt 且不限目标，见 G4）；校验与 allow.json 一致的工作区策略（或由 plugin 已在请求里签白名单结论并 hub 复核） |
| 幂等/防重 | message `id`（24h 台账，已有）；pending 分箱按 sessionId；请求携带 `wakeId` | 持久或带 TTL 的 wake 台账（`wakeId/sessionId/at/result`），拒绝重复唤醒；对同一 session 冷却窗口；重启后不重复拉起 |
| 预算/槽位 | `mailbox-send` 侧上报/遵守 `PI_MAILBOX_WAKE_*`；taskboard 复用既有 quota/outbox 退避 | `maxLive`/`too_many_live`(429) 是最后闸；撞顶返回可重试错误并尊重 `retryAfterMs`（`PROTOCOL.md:37`）；唤醒不得淘汰 parked（`registry.mjs:152-166`） |
| 审计/可观测 | 投递日志 `delivered.log`/`dropped.log`；wake 转发结果写 `wake.request` | `wake.audit` + `/v1/health` 暴露诊断（如 `wakeCount24h`/`lastWakeReason` 只增字段）；失败原因可查 |
| 投递与恢复 | 读方 `session_start`/tick 原子认领 pending；按 id 去重；`7 天 GC` 保留 | `registry.open` 保持同 id + 同 sessionFile（不 `/new`、不换 id）；启动完成后通知/等待读方消费（可用就绪回调或读方 ack 文件，需双方定契约） |
| 循环防护 | 发送方标记 `wake` 能力/跳数（如消息头/字段 `noWake`/`hop`）；对自身唤醒产生的回复默认不再触发唤醒 | 唤醒产生的会话若再发起唤醒请求，按 hop 上限/冷却拒绝；同一 `wakeId` 永不二次 spawn |

## 5. 风险清单

| 风险 | 证据/触发 | 建议护栏 |
|---|---|---|
| **429 / 槽位耗尽** | 本机 `PI_HUB_MAX_LIVE=5` 且 live=5（审计 §3）；`registry.open` 满则 429 `too_many_live`（`registry.mjs:278-283`）；默认 maxLive=0 不限（`config.mjs:53`） | 唤醒前先查 live/上限；429 尊重 `retryAfterMs:5000` 并退避；唤醒请求计入每小时预算；不得为腾位淘汰 parked |
| **循环唤醒** | 唤醒 A → A 回信通知 B → 唤醒 B → …；outbox 重试 15s/1min/5min（`notify.mjs:7-9`）放大 | wakeId hop 上限（建议 ≤2）、per-session 冷却、同消息幂等、默认 `noWake` 回复、发送方白名单 |
| **噪声** | 每次唤醒都会起一个模型回合；`--spawn-if-missing` 目前每次无匹配就建新会话 | 冷却窗口 + 仅同 sessionId 恢复 + 不重复投递（pending 原子 rename）；对 boot 会话按既有双通道过滤（`bin/mailbox-send:482-487`） |
| **安全 / 越权** | 会话窄令牌放行 prompt 且不校验目标（`session-token.mjs:16-21`）；同 uid 进程可写 mailbox 目录；`--spawn-allow` 绕过 allow.json（`source-gate:94`） | 禁止窄令牌唤醒；唤醒端点用 device/primary/operator；白名单复用 `allow.json`；审计留痕；工作区 realpath 精确匹配 |
| **违反用户显式偏好** | hub `requireLive` 未检查 `inactive`/`handedOffTo`（审计 G3；`sessions-inactive.json` 现网有大量标记） | hub 侧硬闸：`inactive:true`/`handedOffTo` 一律拒绝唤醒（可留 operator force 审计口，默认关） |
| **丢件 / 孤儿 pending** | `/new`/fork 换 sessionId（`pending.ts:46-50`）；7 天 GC（`:95-141`） | 唤醒只对同 id; 会话换实例时把旧 pending 标 stale 或迁移策略拍照；GC 前留日志/告警 |
| **数据重复** | 唤醒与 inbox 直投可能双投（`--spawn-if-missing` 明确不写 inbox，`contract-mailbox.md:373`） | 唤醒只写 pending 一份，恢复后由读方唯一消费；`delivered-ids` 24h 去重兜底 |
| **观测盲区** | 两套判活真源（presence vs auto contract） | hub 唤醒判定只认 hub 状态；plugin 只读在线名册选投递，不猜离线状态 |

## 6. 验收判据（建议冻结进契约/测试）

1. **阴性控制**：默认对离线 sessionId 执行 `mailbox-send` ⇒ exit 3、`pending/` 无变化、无任何 `registry.open`/handoff 发生。
2. **opt-in 正向**：`--wake-if-offline` + 白名单工作区 + 白名单 sender + 目标 revivable ⇒ pending 一份 + 一次唤醒 + 读方启动后恰好投递一次；回执可对账。
3. **闸门拒绝**：非白名单 workspace / 非白名单 sender / 目标 `inactive:true` / `handedOffTo` / 子会话 ⇒ 拒绝唤醒，reason 明确，零 spawn、零额外写盘。
4. **幂等**：同 `wake:<sid>:<msgId>` 重放/并发 N 次 ⇒ 最多一次 spawn、一次投递；outbox 退避重试不放大。
5. **预算/槽位**：达到每小时唤醒预算或 `maxLive` ⇒ 拒绝/排队（不静默丢弃），429 带 `retryAfterMs`；不淘汰 parked。
6. **循环防护**：A↔B 互发通知在 hop/冷却规则下最多唤醒 2 次；回复消息不触发新一轮唤醒。
7. **审计**：每次请求/拒绝/spawn/投递/过期都有字段完整的一行审计；`/v1/health` 只增诊断字段。
8. **回归**：`pi-mailbox` 现有 145 用例、`pi-taskboard`、`pi-peer-agent` 既有 spawn/offline-queue 用例全绿；`contract-check` 通过；`contractVersion` 不变或按契约升版有登记。

## 7. 待拍问题（Q1–Q12）

- **Q1（默认）**：是否确认「默认禁止 mailbox 唤醒」？（推荐：是）
- **Q2（定义）**：「沉睡会话」在边界里是否仅指 hub `presence=closed` 且 `revivable=true`？是否明确排除 `inactive:true` 与 `handedOffTo`？attach/外置 owner 怎么算？
- **Q3（语义）**：允许唤醒时目标是「同 sessionId 恢复（resume 原会话）」还是「新建平级会话」？（推荐：只允许同 sessionId 恢复；新建仍是独立 spawn-on-miss 语义）
- **Q4（发送方白名单）**：谁能触发唤醒？初版是否只限系统发送方（`taskboard`/`hub`/`pi-peer-agent`/`wechat` 等）？白名单真源放 `allow.json` 还是独立配置？
- **Q5（工作区闸）**：是否复用 `pi-source-gate` 的 `allow.json` 作为同工作区白名单？`--spawn-allow` 显式绕过是否收紧/移除？
- **Q6（偏好/交棒）**：唤醒是否硬拒 `inactive:true` 与 `handedOffTo`？是否需要 operator 显式 force（默认关）？
- **Q7（入口与鉴权）**：唤醒请求走新端点（如 `POST /v1/sessions/:id/wake-mailbox`）还是复用 `/prompt` 加专用头？是否明确禁止会话窄令牌唤醒任意会话？需要 hub 复核工作区策略吗？
- **Q8（幂等与台账）**：`wakeId = wake:<sessionId>:<messageId>` 是否够？hub 侧 wake 台账需持久化（重启不重复）还是带 TTL 内存即可？
- **Q9（预算/冷却）**：per-session 冷却时长、每小时唤醒上限、与 `maxLive`/`too_many_live` 的关系由谁配置？
- **Q10（循环防护）**：hop 上限/回复不唤醒/同消息去重放哪一侧？需要给消息契约加字段吗（会否动 `contractVersion`）？
- **Q11（pending 生命周期）**：读方 7 天 GC 与 `/new` 换 sessionId 的孤儿 pending 如何处置（迁移/标 stale/唤醒拒绝）？
- **Q12（与既有裁定）**：本边界与 `plugin-state-sync-r2` Q3（「必要时 hub prompt 打开同 sessionId」）、Q6（C1/C2）、Q8（429 退避）如何收编？是否要等 hub 在 `requireLive` 补 `inactive`/`handedOffTo` 闸后再开放 opt-in？

## 8. 与 hub 的下一步建议

1. 先请 hub 侧对 **Q1/Q3/Q6/Q7** 给裁定（这四条决定是否需要新端点与新闸）。
2. 若采纳 B+D：hub 先补「`inactive`/`handedOffTo` 拒绝 + 窄令牌不得跨会话唤醒」两条硬闸（不改现有成功路径），
   plugin 再加 opt-in 与白名单/幂等；两边用 `gate.sh` 级别的阴性控制验收（§6 1/3/4/5）。
3. 不采纳唤醒时，保留 A，并把离线 pending 的「无人拉起」现状作为已知限制写入契约，避免 Q3 的「必要时 hub prompt」被误读为已实现。
