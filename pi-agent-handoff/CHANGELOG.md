# Changelog

## 0.20.0 — 2027-01-01

- `session_handoff` 把空白模型字段视为省略。非空模型明确拒收且未派发时，同轮可用 `brief:"@retry"` 单次纠错，无需重写简报。
- 本地 Hub/TUI 接班会话可用 `handoff_read({})` 核对回执后直接读取简报；保留单跳路径。修正工具与技能中的任务板快照说明。

## 0.19.0 — 2026-12-31

- 采用 Auto Core 1.x 与 Hub sessions 接口；交接审计降为历史上下文，批内单遍读取。

- 新增 `readHandoffRoute`，按工作区、订阅时间和连续换手记录为完成通知解析接手会话，成环时不返回收件人。
- 只读契约新增 `readHandoffDeparture`，按原会话、工作区和时间窗核对成功交出动作。Hub 审计同时记录 `relation`，避免把 fork、spawn 或 relay 当成交接。

- `pi-agent-handoff/contract`（API v1，向后兼容新增历史标记与批内入口）：交接审计明确只读为**历史轨迹**，不再表达当前认领；`readHandoffContext` 返回带 `at`、`event`、`source`/`fromSessionId`/`via` 的历史上下文，结构上固定 `kind:"handoff-history"`、`historical:true`、`active:false`、`activeClaim:false`、`claimStatus:"historical"`，不推断完成或持有工作。
- 新增 `readHandoffContexts`（批内返回 `Map`）、`annotateHandoffContexts`（列表批注 `handoffContext`）与 `isActiveHandoffClaim`/`filterActiveHandoffClaims`：每份审计文件只完整读取一次，单遍扫描多个会话；超界 brief、坏 JSON、轮转缺失、读失败仍 fail-open 为空上下文，不泄漏路径。
- 旧导出 `readHandoffClaim` 保留字段形状兼容，但明确标注 `historical:true`/`active:false`/`activeClaim:false`/`claimStatus:"historical"`，不得再被消费方当成排除会话的依据；当前有效认领只来自任务板契约（与 ARCH-03 不同概念）。
- 新增 `test/contract-context.test.mjs`（30 天历史目标、40 会话大日志单次读取、恶意 brief/坏行/轮转缺失、新旧字段与最新记录优先、无 sessionId 空上下文）。

## 0.18.0 — 2026-12-30（只读契约出口 `pi-agent-handoff/contract`；Hub 交接避免自锁）

- Hub 交接工具路径改用 `stopOld:false`，kickoff 投递后本地 `ctx.abort()`，避免请求 Hub 中止等待自身 idle 造成死锁；审计与回执分开记录投递目标和旧会话停止结果（含中止错误），并且只记一次 `agent_settled`。省略 `model` 时 Hub 会话继承当前模型，无法应用时显式报告回退；普通 `/v1/sessions` 不再回填 `parentId`；投递失败不再停止旧会话。
- 新增纯 Node 只读出口 `pi-agent-handoff/contract`：`readHandoffClaim({sessionId}, {env})` 从
  `<agentDir>/state/agent-handoff/audit.log`（含轮转）匹配成功 `dispatch.toSessionId` / `swapped.replacementSessionId`，
  返回 `{source:"handoff", title, goal, briefFile, sessionId, at, event}`；无 goal 时只读 `<state>/briefs/` 子树内 brief 首行，
  越界路径/拒收记录/坏数据/缺文件一律 fail-open `null`。契约常量 `HANDOFF_CONTRACT_API_VERSION = 1`。
- `package.json` 新增 exports `./contract`；新增 `test/contract.test.mjs`。


## 0.17.1 — 2026-12-30

- 简报的下一批检查点类型与 `pi-auto-core/next-marker` 对齐；仍可展示含缺失字段、旧状态值或字符串化检查点的旧快照。

## 0.17.0 — 2026-12-29

- 对明确未派发的 brief 或模型参数错误，首次拒绝返回 `retryAfterCorrection`。已创建会话时传输重试只重投同一条提示，不重复建会话；投递失败保留目标会话信息。
- 后台任务切换提示指向已含超时支持的 `pi-subagents` 0.91.0+。

## 0.16.0 — 2026-12-28

- `session_handoff` 新增可选 `model: "provider/model-id"`，仅为接手会话选模型，不修改默认模型。
- 本地 TUI 在新会话启动时选中目标模型；Hub 通过通用会话 API 创建并确认模型。未确认时不自动发送 kickoff，旧 Hub 不带模型的交接行为不变。

## 0.15.3 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.15.2 — 2026-12-27（当前 hub 窄令牌通用面主路径确认 + legacy 标注清理）

- 当前 hub（0.87.0+，窄令牌可调 `GET/POST /v1/sessions`、prompt/abort/lease）主路径保持通用会话面：探活 `GET /v1/sessions?limit=1`，交棒 `POST /v1/sessions` → `POST /v1/sessions/:id/prompt` →（stopOld）`POST /v1/sessions/:from/abort`，不依赖已删除的 `/v1/handoff`。
- 仅旧 hub（通用端点 404/405，或旧版窄令牌只放行古早 handoff 路由而 403）才回退 legacy `GET/POST /v1/handoff`；主端点 403 且 legacy 404/405 时回主端点错误（`session_token_forbidden` 等），不把已删除端点说成当前可用面；注释/README/SKILL/工具文案同步。
- 测试：provider 接线与 Q8 退避用例改走当前 hub 通用面 + 窄令牌（断言零 `/v1/handoff`）；新增 403+legacy 404 错误归因用例；`hub-live` 改为通用面探活 + `cwd_missing` 负向映射；legacy 提交/关系用例显式标旧 hub；用例 160→161（+6 skip 不变）。

## 0.15.1 — 2026-12-26（brief 落盘/指针原语迁 pi-plugin-kit，与 peer-agent 统一）

- `src/brief.ts` 的 `saveBrief` / `pointerBody` / `kickoffFor` 改为委托 `pi-plugin-kit@0.6.18` 的
  `saveKickoffBrief` / `kickoffPointerBody` / `kickoffBodyFor`；对外导出名与行为（pointer/full、写失败退回全文）不变。
- 指针正文措辞统一为「本次任务的背景、已定方案、待办、坑与验收写在这里」（去掉「上一个会话」限定，兼容 peer spawn）。
- `pi-plugin-kit` 依赖下限抬到 `^0.6.18`；用例 160（+6 skip）不变。

## 0.15.0 — 2026-12-26（T9：hub provider 走通用 sessions API + 血缘只读 + 旧 `/v1/handoff` 回退）

- 主传输改为通用 API：`hubCapability` 优先 `GET /v1/sessions?limit=1`（元数据缺失回退冻结默认 40/32768）；
  `hubSubmit` 走 `POST /v1/sessions` → `POST /v1/sessions/:id/prompt`（stopOld 时 `POST /v1/sessions/:from/abort`），
  插件侧拼与 hub 旧 handoff 同形的 kickoff 文本（`【pi:handoff:kickoff】 # goal` + 来源/cwd）。
- 兼容回退：通用端点 403（窄令牌）/404/405 ⇒ 回退旧 `GET/POST /v1/handoff`，旧错误词表/retryable/retryAfterMs 不变。
- 新增 `hubReadLineage`：只读 `GET /v1/sessions/:id` 的 `parentId`/`handedOffTo`/`lineage` 交接血缘；
  `handoffs.json` 仍视为 hub 自有状态（插件不写）。
- 测试：新增通用新路径正控（capability/create/prompt/abort/血缘只读）与显式旧 hub 回退；既有用例保留。
  用例 157（+6 skip）不变（新增 3 例，计入总数 159 / +6 skip）。

## 0.14.7 — 2026-12-24（keepAlive 回落仅限 pi-auto 未装）

- `clearKeepAliveOnRefusal` 直写共享状态文件只在 `getAutoControl() === undefined`（pi-auto 未装）时回落；控制面在场却返回 false 或抛错时按失败处理（返回 false，不碰状态文件），避免被权威内存快照整份覆写掩盖故障；新增 keepalive refusal 回归用例。

## 0.14.6 — 2026-12-24（pointerBody 删冗长规划说教）

- `pointerBody` 只保留「交接进度文件」标签与落盘路径，删除「这是资料，不是任务清单……再决定做哪一条。文件里「卡人的项」不要重试。」整段；测试、README、SKILL 同步。
- 用例数不变（155：149 pass + 6 skip）。

## 0.14.5 — 2026-12-23（删旧 #3383 fork 的 policy 兼容分支）

- `extensions/pi-subagents-support.ts` 删除只服务 #3383 第一版 fork 的 `policy` 兼容分支（`POLICY_KEY_PATTERN`/`honoursPolicyKey`）；保留只读探测与支持/已支持未配置告警主体。
- 同步 `support.test.mjs` 夹具与 contract-check C11（换成旧 fork 形状锁死 policy 不是答案）；用例 155（149 pass + 6 skip）未变。

## 0.14.4 — 2026-12-23（交棒 brief 只保留上一会话事实 + 来源指针）

- `renewBrief` / `mechanicalBrief` 不再自动抄 git log/工作树/指针清单/任务板快照；`compose` 只附加显式 acceptance 与上一个会话 jsonl/session 来源指针（`originSection`），`closingSection` 不再接入。
- 用例同步；用例 155（149 pass + 6 skip）未变。

## 0.14.3 — 2026-12-21（human 字段契约收紧 + skill/README 同步）

- `session_handoff` 的 `human` 描述与 `skills/agent-handoff/SKILL.md`/README：仅收已实证且物理/权限上必须人做的阻塞项（写清证据与具体动作）；禁写单次探测失败推测（如设备没插/需上电，应写 todo/next 标待核实）；不改变 brief/next marker 形状。
- 既有注册用例补描述断言；用例 155（149 pass + 6 skip）未变。

## 0.14.2 — 2026-12-21（R5：拆分 provider submit/重试/错误清理 helper）

- `src/provider.ts` 531→367 行，闭包只留 pending 定时器/hub 探活缓存/capability/compose 装配；`submitHandoff()` 编排、`postHubWithRetry()` 有限退避重试、`clearKeepAliveOnRefusal()` 错误清理抽到 `src/provider-submit.ts`。
- 导出面与 `Symbol.for("pi.handoff.provider")` 不变；无行为变化；用例 155（149 pass + 6 skip）未变。

## 0.14.1 — 2026-12-20（P-5：跟随 pi-auto-core 0.4.0；版本漂移修复）

- 依赖 `pi-auto-core` 由 `^0.3.0` 抬到 `^0.4.0`（全部消费方统一，消除 0.2.0/0.3.0 混装；无代码/行为变化）。
- 版本 `0.14.0 → 0.14.1`：patch 抬版以携带 `^0.4.0` 依赖（旧版已发布包仍挂旧依赖）；发布由父会话收口（npm 仍 `0.14.0`，待父会话发布）。

## 0.14.0 — 2026-12-20（Q2 relation=handoff + Q8 失败重试与清 keepAlive）

- `providers/hub.ts`：POST /v1/handoff 增 `relation:"handoff"`；错误响应体解析 additive `retryable` / `retryAfterMs`（顶层或 error 信封内），结果带 `status` / `retryAfterMs`。
- `provider.ts` Q8：429/5xx/hub-unreachable 有限退避（最多 3 次重试，尊重 `retryAfterMs`，可注入 sleep）；400/409/门禁/结构性拒收即时清 keepAlive，429/5xx 重试耗尽后也清（经 pi-auto 控制面，缺失回落 `pi-auto-core#clearKeepAliveState`），审计记 `retryable`/`retryAfterMs`/`attempts`/`clearedKeepAlive`；纯入参校验错不清。
- 新增依赖 `pi-auto-core ^0.3.0`；用例 153 → 154（+6 skip：Q8 409 即时/429 退避成功/5xx 耗尽清 keepAlive + relation/retryAfterMs 解析）。

## 0.13.14 — 2026-12-19（brief 收尾段去重 + 检查点摘要 + human 并入 + 验收识别 + pointer 先读 + P2 收紧）

- `closingSection`：next marker 全文只在任务板快照出现一次，未收尾项改为指针；marker/active 任务带 `checkpoints`（及 `progress`/`progress_note`/`attempt`/`needs`/`last_error`）时显示紧凑摘要（unverified/doing/pending 优先，最多 4 行，含 id/title/status/evidence 指针，超出写「另有 N 项」）。
- `acceptance` 假阴消除：参数为空但 brief 正文已有验收段（`## 验收` / `验收（` / `acceptance` 标题）时不再输出「未显式给出 acceptance」；无验收段时提示保留。
- 手写 brief + `human`：并入 `## 卡人的项（不要再试，等用户）`（正文已有该节则不重复）；审计新增可选 `humanProvided: true`，其它字段语义不变。
- 脏工作区 >10 行时显式写「另有 N 项未列出」，并注明可能含历史遗留、先用 git log/status 核实。
- `pointerBody` 与 `session_handoff` description 改为「先读该文件，再规划」（去掉「规划完、动手前」/「plan first, read it」旧措辞）；README/SKILL 同步。
- P2 收尾：`hasAcceptanceSection` 收紧为标题/行首验收段（行文「验收（…）」与 `## 缺 acceptance` 不再误抑制提示）；`mergeHumanSection` 已有节时新 human 以（补充）追加不再丢；`progress===0` 无备注不再输出「进度 0%」；package skill description 166→59 字符。

## 0.13.13 — 2026-12-19（剥离预注入提示字段 + brief digest 走 kit）

- `session_handoff` 工具注册对象删除 `promptSnippet` / `promptGuidelines`（预注入提示字段已剥离）；`description` / `parameters` / 执行行为不变；工具注册用例改为断言两字段不存在；README 与 `agent-handoff` SKILL 中指向该字段的说法同步。
- `src/brief.ts` 的摘要改走 kit `sha256Hex`（去 `node:crypto` 本地实现；无行为变化）；用例 140 未变。

## 0.13.12 — 2026-12-19（扩展入口拆 extensions/parts 子模块）

- `extensions/pi-agent-handoff.ts`（470 行）只留路径常量/运行时创建/`export default` 装配；工具面/命令面/事件面/运行时拆到 `extensions/parts/{tools,commands,events,runtime}.ts`；注册顺序、行为与导出不变。
- 依赖入口源码文本的用例与契约 C14/C15 同步读取 entry+parts（判据不放宽；parts 不可读显式失败）；用例 140（+6 skip）未变。

## 0.13.11 — 2026-12-19（注释与旧路径引用清理）

- 清理 `extensions/pi-agent-handoff.ts` / `src/providers/hub.ts` 的臃肿注释与旧路径引用；无代码/行为变化；用例 140（+6 人工 skip）未变。

## 0.13.10 — 2026-12-19（发布面补 docs）

- `files` 补 `"docs"`（README 引用 `docs/demo.png`，此前 tarball 缺图）；无代码/行为变化；用例 140（+6 skip）未变。

## 0.13.9 — 2026-12-19（clampGoal 与 waitTimeoutMs 迁 kit）

- `clampGoal` 委托 kit `clampText`（上限 200 保留）、`waitTimeoutMs` 调 kit `parseEnvPositiveMs`（默认值保留）；kit 下限 ^0.6.9；用例 140 未变（6 既有人工 skip）。

## 0.13.8 — 2026-12-18（capability-converge3 lane H + 依赖改 caret 范围）

- capability-converge3 lane H：hub HTTP 改走 `pi-hub-client#hubFetchJson`（无超时/401/非 JSON/重试语义保持；2 处边界加固：成功态 `null` JSON 体 → `hub-bad-response`、错误体空 `code` → `http-<status>`）。
- 内部依赖改 caret 范围（`pi-hub-client ^0.1.4` / `pi-plugin-kit ^0.6.7` / `pi-session-inject ^0.1.0`；仅内部 API 不兼容变更时抬下限，不再精确 pin）；用例 139→140（+6 skip）。

## 0.13.7 — 2026-12-18（描述/README 刷新）

- kit pin 0.6.7 / hub-client pin 0.1.3（无代码/行为变化）；用例 139（+6 skip）未变。

## 0.13.6 — 2026-12-18（capability-converge3 收口）

- repin kit 0.6.6 / hub-client 0.1.2（清 expandHome cast，无行为变化）；用例 139（+6 skip）未变。

## 0.13.5 — 2026-12-18（repin）

- 依赖 pin 同步：`pi-plugin-kit` 0.6.3→0.6.5、`pi-hub-client` 0.1.0→0.1.1（无代码/行为变化）。
- 用例 139（+6 skip，未变）。

## 0.13.4 — 2026-12-18

- hub 端点解析（config dir / host 归一 / 端点与 token / 鉴权头 / 本机判定）迁 L1 `pi-hub-client` 0.1.0（HTTP 层与失败语义留原包；新增依赖 `pi-hub-client`）。
- 已知行为边界：`hubConfigDir` 统一读传入 `env.HOME`（旧实现只用 `os.homedir()`；正常进程等价，自定义 env 时属已记录变化）。
- 用例 139（+6 skip，未变）。

## 0.13.3 — 2026-12-18（注入入口迁移 + kit 0.6.3 repin）

- 消息注入改走 `pi-session-inject`：`/handoff-new` 派发用 `injectCommand(pi, "/handoff-new", { deliverAs: "followUp" })`，replacement kickoff 用 `injectUserMessage(replacementCtx, kickoff, { deliverAs: "steer" })`（thenable 与 `.catch` 行为保持）；新增依赖 `pi-session-inject` 0.1.0。
- 审计追加改走 `pi-plugin-kit` 的 `appendAuditLine`（对外的 `appendHandoffAudit` 签名与 JSONL 字段不变）；`pi-plugin-kit` pin 0.6.1 → 0.6.3。
- 用例 139（+6 skip，未变）。

## 0.13.2 — 2026-12-18（补发 0.13.1 之后的 acceptance 衔接改动）

- 补发提交 6b6a635 已落盘的改动（此前未 bump 版本导致 npm 同版本 tarball 与本地内容漂移）：`session_handoff` 新增 `acceptance` 字段、brief 合成追加 taskboard 快照/未收尾项、provider 校验与失败文案、README/SKILL 同步；行为以该提交为准，用例 139（+6 skip）。

## 0.13.1 — 2026-12-16（prompt 与 skill 衔接：收工前别裸停、三出口对齐）

- `session_handoff` 的 description / `promptSnippet` / `promptGuidelines` 与 `agent-handoff` SKILL 对齐：
  「这一批做完、项目还有非人工待办且要立刻继续」也是交棒触发条件（`{done, todo, human}`），
  不再说成「只有上下文到线/工作分散才交棒」；把 `session_handoff` / `auto_switch off+next` / 裸 `off`
  三出口的选择写成同一张表（brief-compose 的「口径」同步）。
- 失败文案不再误称 hub / pi-web 会话「没有 handoff 通道」：hub 代管 rpc 会话经 `GET/POST /v1/handoff`
  的 provider 通道可用；仅当 TUI 与 hub provider 都不可用时才落「写 brief 到项目 + off」。README 同步。
- 行为零变化；用例 136（+6 skip，未变）。

## 0.13.0 — 2026-12-16（包根具名导出收窄，破坏性）

- 包根只留插件 `default`（对外只有 `globalThis` handoff provider 符号）；去掉 `readConfig/saveBrief/isBootSession/
  notifySwitchBridge/buildKickoff/switchBridgeHint`（含 type `HandoffConfig`）——实现仍在 src，测试改内部导入。
- 同时保留上一版 `session_handoff` 文案分工澄清；用例 136（+6 skip，未变）。

## 0.12.1 — 2026-12-16

- `session_handoff` 的 `promptSnippet`/`promptGuidelines` 明确分工：仅在上下文近满/剩余工作分散需要干净上下文时换新会话；
  仅收工但项目还有下一批 → 用 `auto_switch({action:"off", next, todo, human})`（不换会话）。不再把泛化的
  「Finishing a batch while non-human work remains」说成 session_handoff。
- `brief-compose` 的「口径」不再引导已废弃的 `auto_switch({action:"handoff"})`，改为 off+next / session_handoff / off 三分支。
- 用例 136（+6 skip，未变）。

## 0.12.0 — 2026-12-14

**发布面收窄 + 版本常量统一（不兼容：`pi-agent-handoff/handoff-api` 出口移除）**

- **`./handoff-api` 从 `package.json` 的 `exports` 摘掉**（`src/handoff-api.ts` 文件保留，`src/provider.ts` 仍按
  相对路径 import）：全仓 + 三个外部仓（hub 套件与安卓侧）`grep` 零 import 命中。
  外部调用方的正式面是进程内 provider 符号 + 下面这个版本常量；README「Programmatic API」同步改写。
- 新增导出常量 `HANDOFF_API_VERSION = 1`（`src/provider.ts`）：注册处（`createHandoffProvider()`）与
  `lookupHandoffProvider()` 都指它，不再写内联 `version: 1`。命名统一为 `<面>_API_VERSION`。
- 消费方（`pi-auto`）对不认识的版本不再静默当成「没装」：报 `version-mismatch:<got>:<want>`。

## 0.11.0 — 2026-12-14

**简洁模式：新会话拿到的是「交接进度文件在这里」，不是一整篇待办清单**

- 新增 `agent-handoff.json` 的 `kickoffMode`：`pointer`（默认）| `full`。
  - `pointer`：brief 全文照旧落盘（`<agentDir>/state/agent-handoff/briefs/`），kickoff 只发
    「文件绝对路径 + 这是资料不是任务清单 + 先按自己判断规划（子代理/lane/核实前提/批次）、动手前读一遍」。
    brief 正文一个字都不抄进 kickoff（`test/kickoff-pointer.test.mjs` 的阴性判据）。
  - `full`：0.10.x 的行为（brief 全文当第一条消息），保留作逃生门。
- 动机：brief 写得越具体，新会话越容易把交接当成任务清单直接开工，跳过「要不要派子代理 / 分几条 lane /
  先核实哪些前提」——而这正是换一个干净上下文的全部意义。只加 prompt 约束改不了这个习惯，所以把
  「读不读、什么时候读」的时机交还给新会话。
- 判定只在一处（`src/brief.ts` 的 `kickoffFor`）：`pointer` 只在文件**真的在盘上**时成立，归档写失败 ⇒
  退回全文（发一个读不到的指针比啰嗦糟得多）。hub 路径同理：端点不在本机时（`PI_HUB_URL` 指向别的机器）
  那个路径对它没用 ⇒ 全文；本机端点则把同一段指针正文当 `brief` 发给 hub（契约不变，不再加字段），
  hub 自己的 `【pi:handoff:kickoff】 # <goal>` 前缀让目标在 web UI 里仍然可见。
- 审计新增 `kickoffMode` / `kickoffBytes` / `briefFile`（`dispatch` 与 `swapped` 两行都写）：
  「这次交接有多少内容被挡在规划之外」是可量的数，不是说法。
- 手敲 `/handoff-new <text>` 也走同一份口径：没有 pending 时现场落盘再给指针。
- tool 的 `description` / `promptGuidelines` 同步：brief 该写多细就写多细（它不再一次性注入）。
- 归档文件名改**内容寻址**（`<sha256(brief)[0:12]>-<sid8>.md`，原来带时间戳）：指针把路径写进 kickoff，
  名字不稳定就等于给同一份 brief 换了正文 —— hub 的幂等键 `(from, sha256(brief))` 再也命不中，
  「网络重试 = 多开一个会话」。内容寻址让同一份 brief ⇒ 同一个文件 ⇒ 同一段指针文本，幂等恢复，
  归档本身也变成幂等的；时刻仍在文件头与审计行里。
- 用例 127 → 136（+9：指针/全文/落盘失败退回/本机端点/hub 指针/手敲路径/内容寻址）。

## 0.10.4 — 2026-12-13

- 发布本版把 0.10.3 之后「未发布」的重构带上 npm：hub 客户端收进 `src/providers/`
  （`src/hub-provider.ts` → `src/providers/hub.ts`，包内唯一读 hub HTTP 契约的地方），`src/brief.ts` 随附；
  同时带上 kickoff 尾巴精简（`buildKickoff()` 固定开销 ≤110 字符）。用例 124 → 126。
- 依赖 `pi-plugin-kit` 0.6.1。

### hub 客户端收进 `src/providers/`（随本版发布）

- `src/hub-provider.ts` → `src/providers/hub.ts`（纯移动 + 注释写明分工）：本文件是包内**唯一**读 hub HTTP
  契约的地方（endpoint 解析 / 窄令牌 / 错误码映射），`src/provider.ts` 只留「用哪个来源」的选择逻辑。
  hub 契约变更（或换 transport）的影响面从 3 个文件收到 1 个。不拆成独立包：拆出去主包仍必须依赖它。
- 用例数不变（126）；`test/hub-provider.test.mjs`、`test/hub-live.test.mjs`、`test/harness.mjs` 的 import 路径同改。

### kickoff 尾巴精简（随本版发布）

- `buildKickoff()` 的固定尾巴从 500 字符英文说明压到 ~75 字符中文：只讲**这个新会话新遇到的事实**
  （后台计时器/后台命令随本进程存活、前台命令与子代理绑定已结束），brief 怎么写/收工口径归 `AGENTS.md`。
- 新增判据 `test/kickoff-budget.test.mjs`（2 条）：固定开销 ≤110 字符 + 阴性对照（旧英文尾巴必超预算）。
- 用例 124 → 126。

## 0.10.3 — 2026-12-12

- **settle 派发权改为显式仲裁**：`agent_settled` 里派 `/handoff-new` 之前调 `pi-plugin-kit.claimSettleDispatch(event, "handoff")`。
  被 pi-reload-queue（或任何后来的派发者）抢到本周期时**不发、也不清 pending**，落一条 `deferred` 审计
  （`reason: settle-claimed:<winner>`），下一个 settle 周期重试。以前两个命令撞进同一条 deferred 队列时，
  谁先谁后只由扩展注册顺序决定、无测试。
- 依赖 `pi-plugin-kit` 0.5.0 → 0.6.0（仲裁原语）。用例 123 → 124（同周期被抢先 ⇒ 不派发且下周期重试）。

## 0.10.2 — 2026-12-11

- 扩展入口的 `AGENT_DIR` 只走 `agentDirFromEnv()`：原来在它前面又 `process.env.PI_CODING_AGENT_DIR?.trim()` 一次，
  于是 `PI_CODING_AGENT_DIR="~"` 在入口是字面量目录、在 `agentDirFromEnv()` 是家目录（同一次启动两个答案）。
  行为只在 `"~"` / 带空白时变化；用例 122+1skip → 123（+1 静态：入口不得再读该 env）。

## 0.10.1 — 2026-12-11

- `agentDirFromEnv()` 的 `~` 展开与 `<home>/.pi/agent` 默认目录改走 `pi-plugin-kit`（`expandHome` / `agentDir`），
  消掉本文件与 pi-auto 的第二份手抄；行为不变（`PI_CODING_AGENT_DIR="~"` 仍指家目录本身）。
  `pi-plugin-kit` 0.4.0 → 0.5.0；用例 122 不变（断言加进既有 `agentDirFromEnv` 用例）。

## 0.10.0 — 2026-12-11

**交接入口唯一 + `session_handoff` 收机械 brief**

- `session_handoff({brief?, goal?, done?, todo?, human?})`：`brief` 优先；否则 `done/todo/human` 走 `provider.submit(kind:"renew")`
  生成机械 brief（与 pi-auto 旧 `auto_switch({action:"handoff"})` 同一份生成器）；两者都空 ⇒ `isError`（`no-brief`）。
- 审计新增 `briefSource: written|renew|mechanical`，`via` 与 `kind` 解耦（tool 入口恒 `via:"tool"`）。
- 背景：交接曾有两个入口（`session_handoff` 与 pi-auto 的 `auto_switch handoff`），brief 口径不同。
  2026-12-11 起**唯一推荐入口 = `session_handoff`**；pi-auto 的 `auto_switch` 只留 `on|off|status`，
  旧 `action:"handoff"` 作为 deprecated alias 保留一个发布周期（审计 `handoff-deprecated-alias`）。
- 用例 117 → 122（+1 条 live hub 联调用例按环境 skip；新增 5 条：renew 路径、只给 done、brief 优先、全空 isError、briefSource 审计）。

## 0.9.2 — 2026-12-10

**Fixed：换手成功被报成 `Handoff aborted`（`newSession` 的 90 s 上界踩到自己人）**

- 现场（y700-elden，2026-12-10T09:10Z）：`/handoff-new` 5 s 就换了会话（新会话 `session_start` +
  `swapped` 审计都在），90 s 后却又收到 `Handoff aborted: newSession did not return within 90000 ms`，
  并把 `last-handoff.json` 回滚到旧值（去抖时钟 + 同会话窗口失效，同一份 brief 可能再交一次）。
- 根因：`withSession` 里 `await replacementCtx.sendUserMessage(kickoff)`。它走
  `prompt()` → `_startRun()`，**要等新会话把 kickoff 这一轮跑完**才 resolve；而 `ctx.newSession()`
  又必须 await 整个 `withSession`（宿主 `finishSessionReplacement()`）。第一轮超过 90 s 的交接
  于是被判成「超时」，接着 `rollback()` 把一次成功改写成失败。
- 修法两层：
  1. kickoff **不再 await**（`void … .catch()`）：投递是同步入队，失败只在新会话里报一条 error，
     不阻塞换会话事务（kickoff 本来就不该等着自己跑完）。
  2. 兜底判据：`newSession` 到达上界但 `withSession` 已经跑过 ⇒ 换手**确实发生了**，只记
     `swapped{lateConfirm:true}`，不回滚、不 notify（不把成功说成失败）。
- 用例 +2（117）：`kickoff 那一轮永不返回 ⇒ 不拖住换手`、`withSession 跑过但 newSession 不返回
  ⇒ swapped(lateConfirm)，不回滚不报错`；两条都做了阴性控制（改回 `await` / 去掉兜底判据即红）。

## 0.9.1 — 2026-12-10

**Added：`audit.log` 写 `goal`（与 hub 的 `links[<id>].goal` 对账）**

- `dispatch` / `refuse` / `swapped` 三条出口都带 `goal`：`trim()` 后 **≤200 字符**（`clampGoal()`，
  常量 `AUDIT_GOAL_MAX_CHARS`），空串/非字符串不写。hub 侧在 `handoffs.json` 的
  `links[<id>].goal` 落同一个值、会话行给 `lineage.goal` ⇒ 混合链（hub 拉起 → TUI 再交接）
  客户端两边都能取到「这次交接想干什么」。
- 两条通道都覆盖：hub POST 路径（含拒收）与 TUI pending 路径。
- 用例 +1（115，其中 1 条 live 按环境 SKIP）：截断口径单点 + tool 通道真实落盘 + hub 通道的
  `dispatch.goal` 与 `POST body.goal` 同一个值。

## 0.9.0 — 2026-12-10

**消息来源标签（notify tag）：`【pi:<source>】` / `【pi:<source>:<kind>】`**

插件注入的消息（唤醒/提醒/投递/交接 kickoff/通道入站）一律以该标签开头，用来**机械区分**
「用户自己敲的话」（无标签）与「哪个插件、因哪件事注入的话」。语法与判据在 `pi-plugin-kit`
（`notifyTag` / `parseNotifyTag` / `tagMessage` / `NOTIFY_TAG_RE`）；`kind:"in"` 是约定：
带标签但内容是人的话（微信等通道转进来的用户输入）。

- 交接 kickoff（新会话的第一条消息）以 `【pi:handoff:kickoff】` 开头；标签只在投递面，
  不写进 brief 归档文件。

## 0.8.1 — 2026-12-10

**Fixed：真 hub 的错误码映射从未生效（假绿）**

- `hubSubmit` 只读扁平 `{code,message}`，而真 hub 统一回嵌套信封 `{error:{message,code}}`
  （`pi-hub/src/server.mjs` 的错误出口）⇒ `old_busy`/`brief_too_short`/`from_not_found` 等**全部退化成
  `http-4xx`**，调用方拿不到精确 reason（`retryable` 也判不出来）。现在两种信封都认（扁平只为早期契约保留）。
- 假服务器夹具的错误体改成真 hub 的形状，并补一条扁平兼容用例——原来夹具与真机同错，一套用例全绿。
- 新增 `test/hub-live.test.mjs`：对**真 hub** 钉「端点存在 + 窄令牌够用 + 负向错误词表映射」，
  只在 `PI_HUB_LIVE=1` 时跑（默认诚实 SKIP；不做成功交接——那会 spawn 新会话并 abort 旧会话）。
  阴性控制：去掉本修复 ⇒ `brief-too-short` 实测变 `http-400`，用例必红。

## 0.8.0 — 2026-12-10

**Added：hub provider（`GET/POST /v1/handoff`）**

- `src/hub-provider.ts`：pi-hub 交接服务的客户端（契约 hub-handoff-r1，字段名冻结）。
  - 端点：`PI_HUB_URL` > `~/.config/pi-hub/listen.json`（`0.0.0.0` 按 127.0.0.1）> 回环默认端口；
    token：窄令牌 `PI_HUB_TOKEN`（hub spawn 时注入）> `~/.config/pi-hub/token`；都没有 ⇒ 401 走明确失败。
  - `hubCapability`：200 且 `available:true` ⇒ 可用；404（老 hub / 未 tag）/401/坏 JSON/连不上 ⇒ **没有能力**
    （调用方退回 `not-tui` 的明确失败，绝不假装成功）。
  - `hubSubmit`：`POST {from,cwd,brief,goal,kind,stopOld:true}`；201/200(dedupe) ⇒ `{id,parentId,briefHash,stoppedOld}`；
    错误码映射到本包词表（`brief-too-short`/`brief-too-large`/`old-busy`/`prompt-rejected`/`same-session`…），
    `old_busy`/5xx 标记 `retryable`。
- **provider 接上 hub**：`capability`/`submit` 允许 async。`PI_HUB=1` 且非 TUI 时：
  `capability` 问 hub 并把能力翻转成 `{available:true, provider:"hub", mode:"rpc"}`（探活结果缓存 60 s）；
  `submit` 先按本包纯函数层校验 brief（同一份上下限/去抖/同会话窗），再发 POST —— 原子路径没有 pending，
  旧会话由 hub abort（`stopOld:true`）落 idle。审计写 `provider:"hub"` + `toSessionId`/`parentId`/`briefHash`/`dedupe`。
- TUI 会话不受影响（有自己的 `ctx.newSession()` 路径，hub 探活直接跳过）。
- 新增 `test/hub-provider.test.mjs`（5 条：端点解析、探活四种失败、提交成功/幂等/错误码映射、
  provider 接线的能力翻转与 POST 审计、端点不存在时仍报 `not-tui` 且不发 POST）。

**实测（hub v0.23.0 / v0.23.1）**

- v0.23.0 隔离实例（`--port 6799`）：无令牌 401、带令牌 200，字段与契约逐字一致；
- v0.23.1 起 hub 在 listen 成功后把 `PI_HUB_URL` 注入**每个** spawn 的子进程（`server.mjs` 的
  `setHubBaseUrl(childBaseUrl())` → `liveSessionEnv`）。隔离实例（`--port 6796`）实测子进程 env：
  `PI_HUB=1`、`PI_HUB_TOKEN=<窄令牌>`、`PI_HUB_URL=http://<loopback>:<port>`。
  ⇒ 正常路径走 `PI_HUB_URL` 直接命中；`listen.json` 兜底只为 ≤v0.23.0 保留。

## 0.7.0 — 2026-12-10

**Added / Changed（P2：交接实现在本包闭环，pi-auto 只剩「何时」）**

- **进程内服务 `src/provider.ts`**：`globalThis[Symbol.for("pi.handoff.provider")]` 上的
  `{version:1, capability(ctx), submit(ctx, input)}`。
  - `submit` 接受 `kind:"tool"|"renew"|"auto"`：`renew`/`auto` 由本包**合成** brief
    （`src/brief-compose.ts`，从 pi-auto 搬来）、归档、去掉抖时钟、置 pending；`agent_settled` 时派发
    `/handoff-new`，换手成败仍由命令通道落 `dispatch`/`refuse`/`swapped`。
  - pending 悬挂兜底（`PI_AGENT_HANDOFF_PENDING_MS`，默认 60 s）与 `pending-lost` / `new-turn` /
    `pending-replaced` / `session-shutdown` 审计在 provider 内；覆盖旧 pending 不再静默。
  - 结构性拒收（`not-tui` / `child-process`）也归档 brief（事后可人工接手）。
  - 子进程（子 agent / async runner）不注册 provider。
- **brief 合成搬入**（`src/brief-compose.ts`）：`repoFacts` / `renewBrief` / `mechanicalBrief`。
  理由：写 brief 的人必须同时是验 brief、存 brief 的人。
- `src/handoff-api.ts` 的判据拆成「结构门」（不带 `retryAt`）与「时间窗」（带 `retryAt`），
  `submit` 的顺序固定为 brief 三门 → 结构门 → 本轮预算 → 时间窗。
- 入口改调 provider（tool / 命令 / 归档 / 审计不再各写一份门）；`recordToolDispatch` 由 provider 统一落。
- 新增 `test/provider.test.mjs`（8 条：注册/子进程不注册、capability、renew/auto 提交与归档、
  pending 生命周期与兜底、覆盖可查、shutdown 摘除）。

**兼容**：`session_handoff` / `/handoff-new` 的外部行为不变；`pi-auto` 3.0.0 起不再自己派发命令。

## 0.6.0 — 2026-12-10

**Added（P1，只加不改：入口仍走原路径）**

- **程序化交接接口 `pi-agent-handoff/handoff-api`**（`src/handoff-api.ts`，纯函数、无副作用）：
  - `capability(facts)` ⇒ 这个会话现在能不能交棒。结构性不可用（`child-process` / `not-tui`）**不带** `retryAt`
    （换模式才解决），时间窗（`debounce` / `same-session`）带 `retryAt`；可用时给
    `{minBriefChars, maxBriefBytes, debounceRemainingMs}`。
  - `submit(facts, {brief})` ⇒ 只判「收不收」：`no-brief` / `brief-too-short` / `brief-too-large` /
    `child-process` / `not-tui` / `used-this-run` / `debounce` / `same-session`，`reason` 与 `audit.log`
    的 `refuse.reason` **同名**，跨包读审计不用翻译。
  - 目的：调用方（当前是 pi-auto）不必再用「命令表里有没有 `/handoff-new`」猜能力、也不必自己复制
    一份门槛。能力判定属于实现方——rpc 会话里「命令在、换不了手」正是 2026-12-10 早上空转的根因。
  - 边界：归档、写 `last-handoff.json`、审计、`ctx.newSession()` 仍留在入口（要宿主 ctx 与磁盘副作用）。
- 新增 `test/handoff-api.test.mjs`（9 条：结构门/时间窗/brief 三门顺序/reason 词表/入口词表漂移闸）。

## 0.5.1 — 2026-12-10

**Fixed**

- **非 TUI 拒收不再丢 brief、不再静默**：`session_handoff` 在 `ctx.mode !== "tui"`（hub / pi-web 的
  `--mode rpc` 会话）时以前只回一句 `session_handoff needs an interactive session` —— 不归档 brief、
  不落审计，事后 `audit.log` 里只有命令面的 `refuse reason=not-tui`，模型写的那份 brief 直接丢了
  （2026-12-10 早上，某下游 Flutter 项目的安卓打包任务上实测）。现在先把 brief 归档进 `<agentDir>/state/agent-handoff/briefs/`，
  落一条 `via:"tool"` 的 `refuse reason=not-tui`（带 `briefBytes`），再在错误文本里给出归档路径与
  非 TUI 会话的收口路径（把 brief 写进项目的计划目录 + `auto_switch off`，由 TUI 会话接手）。
- 配套 `pi-auto` 2.2.3：两处派发点（显式交棒 / 到线自动交接）在非 TUI 模式下**不再派发**，
  所以这里现在是最后一道兜底，而不是主路径。

**用例**：rpc 模式下 brief 归档 1 份、审计 1 条（`refuse`/`not-tui`/`via:"tool"`）、错误文本含 `mode=rpc` 与归档路径。

## 0.5.0 — 2026-12-09

**Changed**

- **`isBootSession()` 认 `PI_HUB_BOOT=1`**（`src/config.ts` 的 `BOOT_ENV`）：hub 开机拉起子进程时设的唯一 boot 标记。
  它是开关位，**只认字面量 `"1"`**；另外四个历史名（`PI_AUTO_SESSION_ID` / `PI_BOOT_SESSION_ID` / `PI_RUN_DIR` /
  `PI_GUARD_DIR`）按「非空即真」保留为读侧兼容（无生产者）。原注释指向一个不存在的仓内符号（`pi-auto/src/contract/paths.ts:isBootSession`），
  连同「注释里写别包路径」这个坏习惯一起删掉，改成陈述本包判据。用例：五个名字逐个命中 + `PI_HUB_BOOT=0/yes` 不算标记。

## 0.4.3 — 2026-12-09

- README 的 CI 徽章改指公开源码快照（原来的徽章指向并不存在的独立仓）。
- `switchBridgeHint()` 的「pi-subagents 太旧」分支文案不再写出本机检出路径，只给「pin 一份 7db673d4 或更新的检出」与 `npm install --omit=dev`（行为不变）。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（此前指向私有开发仓，npm 页面上的链接对读者是 404）。
- 依赖 pin：`pi-plugin-kit` 0.2.1。

## 0.4.2 — 2026-12-09

### 可观测性

- **三条派发路径各一条 `dispatch` 审计**（审计 A3-P2-2）：`audit.log` 的 `via` 从 `command | tool` 扩成
  `command | tool | auto` —— 工具 `session_handoff` 记下 brief 那一刻落 `via:"tool"`，`agent_settled` 里
  `pi.sendUserMessage("/handoff-new")` 的那次派发在命令面以 `via:"auto"`（`replay:true`）落账，打字/pi-auto
  派发的命令仍是 `via:"command"`。起因：briefs 里有 3 次交接而 `audit.log` 无对应行，两侧日志无法对账。
- **交棒确认写侧**（审计 A3-P1-1 / P2-2，第 7 轮决策 7 冻结的跨包协议）：`<agentDir>/state/agent-handoff/last-handoff.json`
  的记录形状改为 `{fromPid, fromSessionId, cwd, at}`（`sessionId` → `fromSessionId`，与 `pi-auto` 读侧逐字一致；
  原子写、覆盖式、只留最后一次）。`/handoff-new` 派发时写下它，**新会话 `session_start` 读到「同 cwd +
  `fromPid` 是本进程 + `fromSessionId` 是另一个会话」⇒ 记 `swapped`（带 `fromPid`/`fromSessionId`）并删文件** ——
  同一进程换手 pid 不变，`fromSessionId` 是唯一认得出「真换了会话」的信号。读侧分工（两侧各写各的审计、不抢同一份
  记录）：**别的进程**留下的记录归 `pi-auto`（它写 `renew-handoff-done`）；`fromSessionId` 缺省（回滚写 `null`）
  与 cwd 不同的记录都不消费（后者是别的项目的去抖基线）。`pi-subagents` 提示改看内存基线（`clock`），否则
  记录被消费后「刚被交棒出来的会话」反倒不提示了。新增用例 9 条（`consume` 四型 + 三条派发路径 + 换手回读
  `swapped` + cwd 不一致）。

### 打包

- **`peerDependencies["@earendil-works/pi-coding-agent"]` `>=1.0.0` → `>=1.8.0`**（审计 A2-F22 / 第 7 轮决策 9）：
  `1.0.0` 是顺手写的下限，没有任何一台机器按它验过；按本轮裁定与 `context-meter` / `pi-reload-queue` / `web-search`
  统一抬到**本机实测版本** 1.8.0。代码不变。

## 0.4.1 — 2026-12-09

- `dependencies["pi-plugin-kit"]` 0.1.0 → **0.2.0**（本机同批发布）：kit 0.2.0 新增 `mergeBatch()`，精确 pin 旧版会在同一 install 里并存两份 kit；本包只用到旧叶子函数，行为不变。

## 0.4.0 — 2026-12-09

### 修复

- **`inChildProcess()` 的 env 名单补齐为与 pi-auto 一致（6 个）**（审计 P2-5 耦合）：补
  `PI_SUBAGENT_PARENT_SESSION`、`PI_ASYNC_NATIVE_RUNNER`，与 `pi-auto/src/kit/paths.ts` 的同名函数逐字一致
  （`gate.sh` 做两处名单的文本对拍）。**这是有意的行为修正**：pi-subagents 的 async runner 与带父会话标记的
  子进程里，以前仍会注册 `session_handoff` / `/handoff-new`，等于把「子 agent 也能换掉父会话」这种做不到的
  操作摆给模型；现在这两类进程里什么都不注册。补用例 1 条（两个新标记各断言注册面为空 + 普通会话照常注册）。

- **`/handoff-new` 也要过 `minBriefChars`**（审计 P2-6）：长度校验抽成 `extensions/pi-agent-handoff.ts` 里的
  单一函数 `assertBriefLength(brief, config)`，工具 `session_handoff` 与 `/handoff-new` 命令通道都调它
  （同一句话、同一门槛）。此前只有工具路径查长度，手敲 `/handoff-new fix it` 能直接换手，把一次「没有 brief
  的交接」留给新会话。命令通道现在**明确拒收**（`notify(error)` + 审计 `refuse`/`reason:"brief-too-short"`），
  不静默通过。补用例 1 条（两条路径的拒收文案逐字相同 + 审计落盘）。

- **`/handoff-new` 的两处等待加上界**（审计 P1-3）：`ctx.waitForIdle()` 与 `ctx.newSession()` 各自包一层
  `withTimeout`（新 `src/wait.ts`，`PI_AGENT_HANDOFF_WAIT_MS` 默认 **90 000 ms**；空串/非法/≤0 回落默认值——
  `Number("") === 0`，不先 trim 就会把「没配」读成「0 ms 超时」）。起因：`newSession` 先过
  `session_before_switch`，pi-subagents 的换会话守卫在有后台子代理时弹一个**自身无超时**的 TUI select；
  没配 `sessionSwitch.promptTimeoutMs` 的机器（npm 0.90.0 不认这个键）上那次 select 没人答 ⇒ 两条 await
  永不返回 ⇒ 整条派发链挂住。超时按「可重试的取消」收口：先 `rollback()` 再 `refuse("timeout")`（审计带
  label 与毫秒，只有一条 error notify），**正常 return 不 throw**。成功/取消/异常路径语义未变，
  工具 `session_handoff` 与 pi-subagents 探测未动。新增 `test/wait-timeout.test.mjs`（3 例：
  `waitForIdle` 上界 + 回滚可重试 / `newSession` 上界 + 裸命令重放 / 上界解析默认 90 000）。

### 可观测性

- **`/handoff-new` 的每条出口都落盘审计**（`<agentDir>/state/agent-handoff/audit.log`，JSONL）：`dispatch` / `refuse`
  （`no-brief` / `brief-too-large` / `debounce` / `same-session` / `not-tui` / `switch-cancelled` / `timeout` / `error`）/ `swapped`
  （带新 sessionId），字段固定且有 `via`（`command` | `tool`）与 `replay`。起因是 2026-12-08/09 两次
  「agent 调 `auto_switch handoff`、pi-auto 也记了 `renew-handoff`，但会话根本没换手」——当时所有拒收/取消路径
  只 `ctx.ui.notify` 一句（TUI 滚掉即无），pi 的扩展命令错误也只走 UI 监听器，事后无法归因。
  新增 `test/audit-log.test.mjs`（4 条：成功 / 取消 / 非 TUI / 审计目录不可写时不挡交接）。

### 行为变化

- **pi-subagents 换会话提示改成「先说清状态，再给片段」**（2026-12-08 审计 D3）：`pi-subagents-support.ts`
  先读 `settings.json` 的 `packages`，探测**真正会被加载的那份** pi-subagents（原来只看 `npm:pi-subagents`，
  源检出会被误判「不支持」），并按上游真实键（`promptTimeoutMs` / `timeoutAnswer`）推导「实际会用的答案」；
  `switchBridgeHint()` 三段文案：已生效则静默 / 支持但没配则给可粘贴片段 / 不支持则给 7db673d4+ 源检出方案。
  仍不写别人的安装、不写 env。
- **修：`policy` 不再被当成已生效的答案**（复核 P1）。上游 7db673d4 的 `validateSessionSwitchConfig` 只认
  `promptTimeoutMs` / `timeoutAnswer`，多一个键就抛错；本机 config 还带 `modelResponseAliases` /
  `checkpointBeforeDeadlineMs`（`FAIL_CLOSED_CONFIG_KEYS`）⇒ 照旧 README 写 `policy` 会让 pi-subagents
  **整份配置失效**、无人值守换会话回到无限等。现在只有「已装源真的解引用 `sessionSwitch.policy`」时
  `policy` 才算答案，否则必须 `promptTimeoutMs` 是正整数且 `timeoutAnswer ∈ {take,leave,stay}`；
  README/SKILL 的示例片段只给这两个键，并写明 `policy` 不是上游键。
- **换 `settings.packages`（或换 pi-subagents 版本）后必须重启 pi**：`/reload` 只是重跑已知扩展，
  已加载包的模块图不变，旧副本（及其缺的 `sessionSwitch` 校验）会一直用到进程退出。
- 开发侧（不是代码）：`settings.packages` 可暂时钉一份含 #3383 的 pi-subagents 检出，
  `<agentDir>/extensions/subagent/config.json` 加 `sessionSwitch{timeoutAnswer:"take", promptTimeoutMs:5000}`
  —— 上游发版后切回 `npm:pi-subagents`。

### 内部

- pi-subagents 换会话建议文案（`switchBridgeHint` / `notifySwitchBridge`）搬到 `src/switch-bridge.ts`，
  入口回到「装配 + 命令正文」（369 行，第 6 轮审计门的 `<380` 判据重新绿）；`switchBridgeHint` 仍从入口
  re-export，行为与「一进程一条提示」的语义不变。
- **入口拆开（审计 §2.4）**：555 行的 `extensions/pi-agent-handoff.ts` → 374 行只装配 + `src/config.ts`（读配置/
  环境口径）+ `src/last-handoff.ts`（去抖与同会话窗口状态机 + 原子写 + 回滚）+ `src/brief.ts`（32 KiB 上限 /
  kickoff / 落盘）。导出面 `Object.keys` 与拆分前逐项相同，tool/command/事件的判据与文案未动。
- 交接时间戳落盘从 `fs.writeFileSync` 换成 `writeJsonAtomic`（tmp+rename）：写不进去不再毁旧记录，
  回滚把 `at` 与 `sessionId` 一起还原。
- 测试 60 → 70：新增 `test/last-handoff.test.mjs`（10 例：原子写/回滚/窗口/坏记录）与
  `test/switch-regression.test.mjs`（活跃 async run + 会抛错的 `ui.select` 桩 ⇒ 只在 guard 的
  deadline 后按 take 继续，不挂在 TUI）。

- 内部：工具函数（agent 目录 / JSON 原子写 / 日志轮转 / `/proc` starttime 等）改由 `pi-plugin-kit` 提供（行为不变）。
- **修复：`sendUserMessage` 必须带 `deliverAs`（2026-12-07 实踩）** —— pi 在 streaming 时收到不带
  `streamingBehavior` 的消息会抛 `Agent is already processing...`。交接在 `agent_before_settle`/工具收尾
  这类 streaming 窗口里派发，此前不带 `deliverAs` 的那次调用会直接失败（交接静默不发生）。现在派发
  `/handoff-new` 用 `{ deliverAs: "followUp", expandPromptTemplates: true }`（等本轮收尾再换会话），
  替换会话里的 kickoff 用 `{ deliverAs: "steer" }`。linter：仓级 gate 的 S9 机检所有扩展 `sendUserMessage(` 都带 `deliverAs`。

- **Breaking (removed the bundled `pi-subagents` patcher):** `bin/pi-agent-handoff-patch` is gone, together
  with its `bin`/`files` entries and the `validate` step that ran it. The package no longer edits another
  package's installed bundle and no longer writes `PI_SUBAGENTS_SWITCH_*` — a package that declared only
  `engines.node` should never have implied a Python patcher, and an install/upgrade silently undid it.
  Upstream nicobailon/pi-subagents#3383 (`sessionSwitch`, merged 2026-11-27) is the supported path;
  `pi-subagents >=` the release that carries it is now the documented requirement. `policy` was in the PR's
  first revision and did **not** merge — see the Unreleased "复核 P1" bullet.
- New `extensions/pi-subagents-support.ts`: read-only capability probe (`detectSubagentsSupport()`),
  no pi dependency, unit-testable. Locates the installed `pi-subagents` (Node resolution, then
  `<agentDir>/npm/node_modules/pi-subagents`), reads its version, and scans `src/extension/config.ts`
  (or the shipped `bundle/*.js`) for the `sessionSwitch` key — never confused with `sessionSwitchGuard`.
  Install facts are cached per package root; the switch answer is read fresh from pi-subagents' own
  config (`<agentDir>/extensions/subagent/config.json`). Nothing is written, ever.
- `session_start` now *advises* instead of blocking: when the session is unattended (`PI_AUTO_HANDOFF=auto`
  or a pi-auto boot session) or a handoff already happened in this project, exactly one notification is
  shown per process and appended to `state/agent-handoff/pi-subagents-bridge.log` — "install predates
  #3383, do not hand off unattended with background subagents" or "supported, but the switch is still
  unanswered, paste this snippet". The old hard precondition (`handoffAutoReadiness`) is gone: blocking a handoff
  on a file this package does not own was the same coupling as patching it.
- `agent-handoff.json` `switchPolicy` is deprecated (hint only): it no longer feeds any environment or any
  other package, it only sets the suggested value in that snippet, so old files are not silently ignored.
  `switchPromptTimeoutMs` / `switchTimeoutAnswer` likewise.
- Package metadata: `exports`, `repository` (`pi-plugins` + `directory: pi-agent-handoff`), `homepage`,
  `bugs` point at the monorepo.
- Tests: 52 cases. The probe has its own fixtures (not installed / predates #3383 / supports it /
  bundle-only / configured policy / cache / read-only snapshot) and the extension tests assert the three
  notification states, one-per-process, and that a handoff writes no switch env and leaves the installed
  package byte-identical. `npm pack --dry-run` no longer contains a patcher.
- Fix (no second handoff from the same session): the 15 s debounce only caught the *immediate* ping-pong.
  Twenty minutes into the same session a re-dispatch (model retry, pi-auto renew) still swapped the
  session again, which cannot fix anything — it replaces the session that already holds the brief.
  `last-handoff.json` records `sessionId`, so both channels now refuse when that record is this cwd's,
  carries the **current** `sessionId`, and is younger than `SAME_SESSION_WINDOW_MS` (30 min, override
  `PI_AGENT_HANDOFF_SAME_SESSION_MS`): “本会话已经交接过（sessionId 相同），换会话不解决任何问题；确实要
  再交一次就 /reload 或开新会话”. A record from another session (the replacement session, pi-auto renew
  after a swap, another project) is unaffected, and the tool's own dispatch of `/handoff-new` (`replay`)
  is exempt — that dispatch *is* the recorded handoff. The cancel/failure rollback now restores
  `sessionId` together with `at`, otherwise the rollback itself would mark this session as “just handed
  off” and block the retry it just promised.
- Tests: +6 cases for that window (same-session now / now-60s refused on both channels, different
  `sessionId` allowed, 40-minute-old record allowed, `replay` allowed, rollback keeps the old
  `sessionId`).

## 0.3.0 — 2026-12-06

- Fix (unattended gate covers pi-auto's own path): the `pi-subagents` patch precondition was keyed only on
  `PI_AUTO_HANDOFF=auto`, but `auto_switch handoff` swaps an unattended session without setting it. New
  exported `isBootSession()` (same boot markers as `pi-auto/src/contract/paths.ts`: `PI_AUTO_SESSION_ID`,
  `PI_BOOT_SESSION_ID`, `PI_RUN_DIR`, `PI_GUARD_DIR`) widens the gate to `inAutoMode() || isBootSession()`
  for the tool, the `/handoff-new` command and the `session_start` warning, so an unpatched boot session
  refuses with the reason instead of hanging on the guard's TUI select.
- Fix (the command channel gets the tool's gates): `/handoff-new` now enforces `MAX_BRIEF_BYTES` (32 KiB,
  tells the caller to write the long part to a file and reference its path) and the 15 s debounce. Two
  dispatchers (the model plus pi-auto) used to swap the session twice in a row; the dispatch that replays
  the tool's recorded attempt still goes through, since its clock was stamped by that same attempt.
- `LOOP_HINT` corrected: disk-backed timers and background commands (`pi-auto` `auto_timer` / `auto_bg`)
  live in the process under the same pid and keep waking the replacement session; only foreground commands
  and subagent bindings end with the previous session.
- Fix (the 15 s debounce survives a session swap): the clock was module state only, and a swap reloads the
  extension instance, so a freshly created session could hand off again immediately (ping-pong). The moment a
  handoff really starts is now persisted to `<agentDir>/state/agent-handoff/last-handoff.json`
  (`{at, fromPid, sessionId}`; a failed write never blocks a handoff), `session_start` reads it back as the
  initial `lastHandoffAt`, and both the tool and `/handoff-new` compare against the newer of the in-memory and
  on-disk value. A cancelled or failing swap rolls the file back too, so the documented immediate retry still
  works.
- Fix (the debounce is per project, not per agentDir): `last-handoff.json` now records `cwd` too
  (`{at, fromPid, sessionId, cwd}`) and both channels only honour a record whose `cwd` equals the current
  session's `cwd` (a record without `cwd` still counts globally). One `agentDir` serves every project, so the
  first handoff in project B used to be refused for 15 s by project A's record. A different project's record
  is left in the file; the rollback path writes/deletes only this project's record.
- Tests: a pre-written `cwd=/tmp/proj-A` record stamped now lets a `/tmp/proj-B` session through on both
  channels, still refuses `/tmp/proj-A`, and a same-cwd `now-16s` record is out of the window (both channels).
- Tests: boot-marked session refuses on both channels with `PI_AUTO_HANDOFF` unset, the `session_start`
  warning uses the boot criterion, the command channel rejects an oversized brief, and two `/handoff-new`
  dispatches (or a typed one while the tool's attempt is pending) swap exactly once.

## 0.2.1 — 2026-12-06

- Fix (a vetoed swap is retryable): when `ctx.newSession()` returns `{cancelled:true}` or throws, the command
  now restores the pending brief, this run's one-handoff budget and the 15 s debounce clock before it notifies,
  so the brief the tool already recorded can be replayed at once (`/handoff-new`, or `session_handoff` again).
  Before, the brief only sat under `state/agent-handoff/briefs/`, `usedThisRun` stayed `true` and every retry
  was answered with "a handoff already happened in this run" (or "less than 15s since the last handoff") — an
  unattended run stalls silently with the work lost. The debounce baseline is the timestamp the tool stamped
  when the brief was recorded, not the swap time, so a successful swap keeps the usual one-per-run budget and
  the 15 s window; the error path rolls back and re-throws instead of swallowing.
- Tests: cancelled-switch retry through the tool and through a bare `/handoff-new`, the throwing branch, and the
  negative controls (a successful swap still refuses a second handoff and still enforces the 15 s debounce).

## 0.2.0 — 2026-12-05

- Fix (loud failure): `PI_AUTO_HANDOFF=auto` (unattended) now treats "the `pi-subagents` patch is in
  place" as a hard precondition instead of a session-start warning. New exported
  `handoffAutoReadiness(patchState)` (`absent`/`unpatched` → `{ok:false, reason}`, `patched` → `{ok:true}`)
  drives both entry points: the `session_handoff` tool returns `isError` with the reason (and leaves the
  one-handoff-per-run budget untouched, so the caller can fall back to `remind`), and `/handoff-new`
  notifies the reason and never swaps the session.
- `npm run validate` now runs `bin/pi-agent-handoff-patch --check || [ $? -eq 2 ]`: rc=1 (installed but
  unpatched) fails the gate, rc=2 (pi-subagents not installed) is allowed.
- `pi-agent-handoff-patch --revert` records the bundle file set at patch time and verifies it after
  restoring; a chunk left over from another version exits 4 with the file names to remove.

## 0.1.1

- Fix (bridge): `pi-agent-handoff-patch` no longer turns a dismissed `pi-subagents` prompt into an answer.
  `ui.select` resolves `undefined` for Escape/ctrl+c *and* for its countdown, so an expiry is now only
  honoured when the configured deadline actually passed (250 ms slack); a dismissal before it cancels the
  switch, as the unpatched build does. The built-in RPC one-minute bound keeps cancelling too — only an
  operator-set `switchPromptTimeoutMs` answers. Same fix as nicobailon/pi-subagents#3383 review finding.
- Adds patcher tests: applies to the guard's bundle layout, idempotent, `--check` fails when unpatched,
  `--revert` restores byte-identical content, and a changed upstream layout reports `anchor-mismatch`
  instead of writing a half patch.

## 0.1.0

- Initial release: `session_handoff` tool plus `/handoff-new` command. The agent writes a
  self-contained brief, the run ends, a `/new`-equivalent session starts with `parentSession` lineage,
  and the brief is sent there as its first message so work continues unattended.
- `agent-handoff` skill for discovery and brief-writing guidance.
- `pi-agent-handoff-patch`: idempotent bridge that teaches the installed `pi-subagents` session-switch
  guard to honor `PI_SUBAGENTS_SWITCH_*`, so an unattended handoff no longer blocks on its TUI select
  (`--check` / `--revert` supported; backups under `state/agent-handoff/pi-subagents-backup/`).
- Config file `agent-handoff.json` (`switchPolicy`, `switchPromptTimeoutMs`, `switchTimeoutAnswer`,
  `minBriefChars`), mirrored into the environment on load and on every `session_start`.
- Upstream proposal for the same knob: nicobailon/pi-subagents#3382 (issue) and #3383 (PR, config
  `sessionSwitch.policy` / `promptTimeoutMs` / `timeoutAnswer`). The bundled patcher stays until that
  lands, then `sessionSwitch.policy: "take"` replaces it.
- Guards: TUI-only, one handoff per run, 15 s debounce, brief 40 chars – 32 KiB, subagent children
  excluded, and a session-start warning when the `pi-subagents` patch is missing.
