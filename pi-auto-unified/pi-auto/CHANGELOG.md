# CHANGELOG

## 10.0.0 — 2027-01-02

- **不兼容变更**：[计时器与后台命令](README.md#等待件归谁按会话不按-pid)只调度带有效会话归属的 v2 索引。升级前请先在旧宿主完成或取消遗留任务；不再读取或迁移 v1 裸数组，不再为其写退休审计。Auto Core 的只读统计仍可能包含 v1。
- 收养和唤醒前复核宿主与来源，PID 复用时不向旧任务发信号；存活宿主的日志引用不明确时暂停目录回收。

- [Astra / Sol 交接提醒](docs/model-policy.md#结算与预算)适配上游 80 轮限制：第 72 轮或 210,000 tokens 预警，第 80 轮停止自动续轮。首轮说明明确按助手回复计，不按工具调用次数计。DeepSeek Flash 不变。

## 9.2.0 — 2026-12-31

- [模型通知策略](docs/model-policy.md#按模型通知) 新增精确匹配的 USTC DeepSeek Flash 档案：240 轮或 850k tokens 预警，256 轮停止自动续轮，最多 6 条续做草稿。Astra / Sol 和未匹配模型沿用原策略。
- Flash 在主会话开关打开时可按预算轻推空闲或网关错误，不抢等待件、队列和交接；切模型、输入、收工或导航会取消待响提醒。需配套 `pi-auto-core@^1.2.0`。

## 9.1.2 — 2026-12-31

- 首轮会话说明删去“直接处理原任务，无需先查用量”，到线提醒由自动交接机制负责。

## 9.1.1 — 2026-12-31

- 首轮会话说明明确标注“非用户请求”，不再提示启动时查询用量。`context_usage` 只在常驻规则中按需列出。注入时机和交接预警线不变。

## 9.1.0 — 2026-12-31

- 等待中或用量未知时，轮次预警改为提醒快速收尾、做不完交接。兼容上游 `100 assistant turns` 限额报错。
- 最终失败、取消和提供方拒绝后暂停完成回调；明确会话停用不可由成功输入解除。需配套 `pi-auto-core@^1.1.0` 和 `pi-mailbox@>=0.22.0`。
- 后台取消与超时发信号前核对进程身份，失败不谎报成功。结单后一天内可按归属查日志尾部。
- `auto_timer` 和 `/timer` 在 off 时都只保存；fork 和交棒只收养直接来源的私有等待件。

## 9.0.0 — 2026-12-31

- **升级**：只加载 Auto 一个扩展，删除单列的 Timer、BG、Boot、Lease 入口。配套 Core 1.x 与已迁移的 Mailbox、Taskboard、Handoff。
- 精简到线和短会话提醒，累计用量按需查询。

- 可单独启用 `PI_AUTO_REDACT_TOOL_URLS=1`。保护最终工具输出与历史发送副本，不改变嵌套工具的本地计算。需配套含 `urlUserinfo` 的 Core。
- 区分请求拒绝与会话停止；换叶提示未配对工具，提供只输出元数据的风险分叉检查。

## 8.3.0 — 2026-12-30

- 分离模型结算决策与宿主事件处理，和 Context Readout 共用调用统计。工具与命令共用开关执行流程；显式收工播报交给 Boot，退出时不再重复释放 Timer 和 BG。
- Auto 的本地守卫默认全部关闭。主入口和子代理都不因历史误报或提供方拒绝阻止后续输入、工具、请求、回退、分叉或压缩。不改写记录，不自动重放。保留计数、交接提醒、有界续做和嵌套审计隔离。
- 显式设置 `PI_AUTO_MODEL_GUARDS=1` 才启用旧检查；即使启用，纯导航也不再要求二次确认或因分支状态被取消。

## 8.2.0 — 2026-12-29

- 等待期预警只随自然工具跟进发送一次。交接工具明确返回可纠错字段、模型随后直接停止时，在预算内最多补一次纠错提醒，不重放工具。
- 顶层工具结果的嵌套审计仅用于本地计数与核查，不发送到模型；嵌套预检单次拒绝不影响安全同级调用。
- GPT 的 100 轮限制按助手响应估算，默认不再按工具数预警或停续轮。助手 92 轮或上下文 210,000 tokens 时通过自定义消息 `steer` 插队提醒交接，不重复请求续轮。等待件不吞自然工具跟进的轮次提示；识别上游真实 400，提示核对已完成项并开新会话。

- 精简受控会话的首轮 steer 和常驻系统提示。上游限制改为[按需查阅](docs/model-policy.md#上游要求原文)，本地计量、交接预警、媒体和凭据检查不变。

## 8.1.7 — 2026-12-29（非请求元数据不触发凭据阻断）

- 上下文与分支风险检查只检查会发给模型的内容：`custom_message` 的 `details`/`display`/`customType`、普通 `custom` 条目等插件/UI 元数据不再送入 `inspectContent`。修复 `subagent-wait-subscription` 的 UUID `details.token` 被当作高置信凭据，导致请求被中止、当前分支变成 `blocked`、随后 `/tree` 回滚与压缩被取消的问题。消息正文、工具参数与工具结果仍按原规则检查。
- 用例 220。

## 8.1.6 — 2026-12-29（交接后旧父能核查，本地流程只提示）

- `session_handoff` 提交成功后，原会话继续收到消息或重载不再锁工具。区分草稿、拒收、已提交和已核实换手；给出核查审计及转到接管会话的提示，不转发、不自动续轮或重派。`parentSession` 不是子任务恢复授权。
- 本地任务状态、交接时机、疑似重复派发、普通分支操作、切模型与压缩改为提示。凭据、模态、内容拒绝、取消、风险摘要与恢复确认、子任务必载和实际工具权限不放宽。首轮 steer 文案不变。
- 用例 219，含 Pi SDK 四种入口组合的成功提交、RPC 续聊、重载后工具执行，以及切换模型后不回落通用 loop 的回归。

## 8.1.5 — 2026-12-29（首轮提示）

- 更新受控会话的默认 steer 提示：“单会话有 100 次调用上限 和 250K 输入上下文上限，上游不允许会话压缩和读图”。仅改文案，注入条件、交接预警线和请求准入逻辑不变。

## 8.1.4 — 2026-12-29（交接拒收不再锁死普通工具）

- 修复 `session_handoff` 报错后连 `context_usage({})` 都被当成安全停工的问题。拒收暂停当轮自动续做、重交和派发；新 user 消息清除旧拒收和草稿限制，同一分支不再自动发交接草稿。提交成功仍停工。
- 工具拦截按请求类别、任务状态或交接状态说明原因，不回显原始错误。交接提示明确默认省略 `model`。
- 用例 216，包括拒收前后工具准入、切分支、重复派发、取消与安全停工，及 Pi SDK 四种入口组合的 RPC 和重载回归。

## 8.1.3 — 2026-12-29（预算准入交给网关，短会话按轮次提醒）

- 轮次不足提醒改为纯本地计数：有效助手 < 15 或工具调用 < 1 等最低线未达（且不只是缺 user 发言）时，`agent_before_settle` 追加 `pi-astra-guard:continue` 草稿；不再要求 `pi-astra-guard:task` 证据，也不再限制 `keepAlive=true`（手动会话同样提醒，`settle.ts` 交策略判断）；上次提醒后需有新的工具结果才再次提醒，上限仍为 `maxAutoContinue`。
- 提醒文案改为“手上的活做完了就看看 peer 状态，审计仓库，方便后续任务调度”；`model-policy.json` 的 guidelines 去掉“禁止凑轮数/完成后直接停止”等语义判断，任务是否结束交由模型自行判断。
- 本地助手、工具和上下文到线仅暂停自动续轮与额外提醒，不再拒绝 Hub / TUI 输入、拦截工具或中止请求。网关返回上下文或会话限额后不自动重放，也不锁定下一条消息。安全拦截保留。
- 提示、分支预览和系统规则改用 `pi-auto` 展示名；保留 `/astra-guard`、历史消息类型和子代理回执兼容。
- 用例 213（含短会话计数、到线后 RPC 提交、网关限额恢复与旧消息兼容）。

## 8.1.2 — 2026-12-29（steer 预算提醒按用户侧轮次节流；技能收窄）

- `steerOnUserInput` 仅在来自用户侧的整体输入（历史 user 消息扣除已知扩展注入，再加本轮）未达 `minUserTurns`（默认 2）时注入，避免每轮重复提醒。
- `skills/astra-quality/SKILL.md` 收窄为验收复核口径；`docs/model-policy.md` 同步当前策略字段与口径。用例 208。

## 8.1.1 — 2026-12-29

- 独立的 `pi-astra-guard` 包已删除（模型策略只是 `pi-auto-unattended` 的一部分，不再单独发包）；旧配置需从 packages 中移除它，策略与 `/astra-guard` 命令、子代理回执标识保留在 Auto 内。
- `steerOnUserInput` 只在来自用户侧的整体输入（历史 user 消息扣除已知扩展注入，再加本轮）未达到 `minUserTurns`（默认 2）时注入；达到后不再追加，避免每轮重复提醒。
- SDK 双入口加载用例从旧包迁入 `test/model-policy-sdk.test.mjs`（主入口 + `pi-auto-unattended/model-policy` 仅策略入口）；文档同步。

## 8.1.0 — 声明式模型策略（Pi ≥ 1.12）

- 主入口接收 [模型策略](docs/model-policy.md)，默认匹配 Astra / Sol；保留 `/astra-guard`、`astra-quality`、旧环境变量、子代理回执与历史草稿标识。可用 `PI_AUTO_MODEL_POLICY` 指定 JSON 覆盖。
- 受控模型在同一结算点按任务证据、进展和预算续做，不再叠加通用 loop、百分比交接和错误轻推。手动会话不开新轮；子进程只挂策略。
- 用户输入启动新一轮时，在 `before_agent_start` 用 `steerOnUserInput` 文本（默认提醒工具轮数与上下文长度）以 `deliverAs: "steer"` 注入一条用户消息；流式插话、自定义 run 与策略自己的注入不触发，空字符串关闭；注入来源记账改为 FIFO，不再把原始用户消息误记为注入。
- 升级时移除独立 `pi-astra-guard` ≤ 0.4.x；0.5.0 仅兼容旧加载路径。依赖 `pi-auto-core` ≥ 0.6.0、`pi-session-jsonl` 和 `pi-session-inject` ≥ 0.2.0。

## 8.0.1 — 2026-12-28（交接优先，独立开机启动器）

- 修复 TUI 中 `session_handoff` 已收下 brief 后，loop 继续旧会话、或到线自动交接覆盖手写 brief 的问题。交接由 `agent_settled` 派发；普通会话默认仍不续轮。
- [独立启动器与安装说明](https://github.com/xiaquwan1001/pi-plugins-src/releases/tag/pi-auto-unattended%408.0.1) 作为单独附件发布。systemd 用户服务按目录清单拉起 Pi，开机简报、loop 和 TUI 换手无需 Hub 先启动。安装或升级 npm 插件不会安装、启用服务。
- 依赖下限对齐通用 `PI_BOOT=1`：`pi-auto-boot >=0.3.0`、`pi-plugin-kit >=0.6.19`；兼容 `PI_HUB_BOOT=1`。清理旧 idle 说明和废弃参数提示。
- 离线回归：真实 Pi SDK 下开机简报 → 两次续轮 → 工具交接 → 新会话收工；隔离 tmux 验证目录、启动参数与防重。

## 8.0.0 — 2026-12-28（breaking：删除退役的 `pi-auto-unattended/contract` 出口）

- **BREAKING**：移除 `package.json` 的 `exports["./contract"]`，删除发布文件 `src/contract.mjs` / `src/contract.d.mts`。pi-hub 0.87.x 已退役对 `pi-auto-unattended/contract` 的加载；判活/回收派生只经 `pi-auto-core/contract`（`AUTO_API_VERSION=4`，纯 Node、可 require、fail-open 不变）。
- 保留 `src/contract.ts` 为**内部测试/仓内契约门面**（不再是对外发布 ABI；pi-auto 及 timer/bg/lease 测试继续 import 它）；头部注释同步。
- 用例调整：`contract-liveness.test.mjs` 直接对 `pi-auto-core/contract` 测纯 Node/require/fail-open/身份核对/等待件；`contract-exports.test.mjs` 改为 core 契约 ↔ 内部门面漂移机检 + 退役子路径负控；用例数 151 不变。
- `pi-auto/package.json` 版本 7.7.1 → 8.0.0（移除公开导出子路径属破坏性变更）。

## 7.7.1 — 2026-12-28（内部依赖改宽松范围 + hub 会话面注释对齐）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化。
- `src/units/session/handoff-bridge.ts` 注释与 README 的通道判据对齐当前 hub 通用会话面（`GET /v1/sessions`；legacy `/v1/handoff` 仅旧 hub 回退）；行为不变，用例数不变。

## 7.6.1 — 2026-12-26（宿主 peer 标 optional：hub 不再被自动拉入 pi-coding-agent）

- `peerDependenciesMeta["@earendil-works/pi-coding-agent"].optional = true`（与 pi-mailbox / pi-session-integrity 对齐）。
  宿主（pi）仍是 peer 匹配面，但纯 Node 依赖方（如 pi-hub-server 只消费 `./contract`）安装本包时不再自动装出整套 pi-coding-agent / LLM SDK。
- 依赖下限跟随 boot/lease 抬到 `pi-auto-boot ^0.1.3` / `pi-auto-lease ^0.2.3`（它们同样标 optional，避免解析到仍带非 optional peer 的旧版）；代码/契约 ABI/测试行为零变化，用例 151 不变。

## 7.6.0 — 2026-12-24（收编 boot / lease 薄入口为多 extension 功能包）

- `pi.extensions` 增 `./extensions/pi-auto-boot.ts`、`./extensions/pi-auto-lease.ts` 两个薄转出入口（实现仍在 pi-auto-boot/pi-auto-lease，唯一实现不复制）。
- 依赖新增 `pi-auto-boot ^0.1.2`、`pi-auto-lease ^0.2.2`；用户只配置 `pi-auto-unattended`，`pi list` 不再单列 boot/lease。
- 加载顺序：pi-auto 主入口在前，boot/lease 薄入口在后；共享 waker 最后 offer 归属由 boot 变为 bg（各 waker 等价，走共享槽）；用例 151 不变。
## 7.5.3 — 2026-12-24（P1-4 session_start 单一 owner / 单一入口）

- 初始化时 `claimSessionStartOwner({package:"pi-auto"})`，`session_shutdown` 按 token `releaseSessionStartOwner`；`session_start` 的等待件收养/prune/审计/reconcile/bg refresh 改由 `pi-auto-core#reconcileWaitingUnits({reason, policy, cwd: now.cwd})` 单一入口编排（审计 kind/字段/顺序与原内联版一致；差异：`timer-prune` 的 `cwd` 改取运行时状态 `now.cwd`，正常同 `ctx.cwd`、stale ctx 下更安全；`state-prune` 与 `rearmAfterStart` 仍由本包收尾）。
- `pi-auto-timer` / `pi-auto-bg` 见到 owner 直接返回，不再双跑；未装本包时它们仍调用同一入口兜底（独立 timer/bg 现在也会写 `wait-adopted` 汇总审计；timer+bg 同装无 owner 时按同一 event `once` 去重只编排一次）。
- 依赖 `pi-auto-core` 抬到 `^0.4.1`；新增 `test/session-start-owner.test.mjs` 5 例（同装 reload/fork 每项只调 1 次、判别旧双跑；独立 timer/bg 仍对齐；timer+bg 无 owner 同一次 session_start 只编排一次、新 event 再执行）；用例 146 → 151。

## 7.5.2 — 2026-12-23（网关 CLI 名改为 wechat-gateway）

- 干完播报 spawn 的 CLI 从 `pi-wechat-gateway` 改为 `wechat-gateway`（`PI_AUTO_WECHAT_CLI` 覆盖不变）；README/注释同步。用例 154 未变。

## 7.5.1 — 2026-12-22（交接线提醒收口条件改为「任务完成」）

- 交接提醒（`src/policy/handoff-policy.ts:handoffNudgeText`）后半段由「只剩人工门才 `auto_switch({action:"off"})`」改为「任务完成则 `auto_switch({action:"off"})`」；用例 154 不变（补文案断言）。

## 7.5.0 — 2026-12-21（网关断流轻推与原生 retry 对齐：判据补齐 + 总预算 + 取消 + 触发点）

- **错误判据双向对齐**（`src/policy/error-class.ts`）：补齐 pi-ai 1.10.0 `isRetryableAssistantError` 可重试而 pi-auto 曾归 `generic` 的形态（`provider finish_reason: error`、`provider stopped with: error|malformed_response`、`Returned an empty response`、`ResourceExhausted`、`provider ... temporarily unavailable`、`cut short after the reply had begun`、`websocket connection limit reached` 等）；保留 pi-auto 独有的断流形态（`TransferEncodingError`、`not enough data to satisfy`、`litellm.APIError`、`MidStreamFallbackError`、裸 `connection reset`、裸 `stream disconnected`）。`quota` 补 `subscription_sharing_workplace_individual_usage_limit_exceeded` / `"code":"1308"` / Google AI Ultra allowance。新增 `lastAssistantTurn` / `lastTurnError`（只看最后一条 assistant，与原生 `_willRetryAfterAgentEnd` 同口径），新 `test/error-nudge-guard.test.mjs` 用正/坏样本表与阴性对照锁住判别力。
- **整条错误链总预算**：新增 `PI_AUTO_ERROR_ATTEMPT_MAX`（默认 `8 = (1+3)×(1+1)`，0 = 不再排错误轻推），统计原生 retry 尝试 + 轻推开启新 run 的失败模型调用总数，避免轻推后原生 retry 重置造成顺序放大；用尽写 `nudge-exhausted reason=attempt-budget`。默认 `PI_AUTO_NUDGE_MAX=1`、gateway 首推 `3000ms` 不变。
- **边界清理与取消统一**：成功回合、人工输入（`input` 且 `source!=extension`）、`auto_switch off`、`handoff`/`loop` 继续、`session_tree`、`abort`、`session_start` 统一清错误链计数（`error-chain-reset`）；待响轻推在用户/外部新输入、off、handoff/loop 继续、session_tree、abort、session_start 统一作废（`nudge-cancelled`），`source=extension` 的自身唤醒投递不误伤。
- **触发点区分**：监听 `session_compact_failed` 记 `summary-failure`，压缩摘要断流在 settle 走 `nudge-skip reason=summary`，不再误推「网关断流重发上一步」；`session_compact` 成功后恢复模型回合触发点。分支摘要（`generateBranchSummary` 同走 `retryAssistantCall`）在 pi 1.10.0 没有扩展失败事件，留待 core 侧补观测面（本仓不改安装目录）。
- README 配置表与错误轻推章节同步；用例 144 → 154。

## 7.4.3 — 2026-12-21（human 字段契约收紧：仅收已实证人工门、禁写推测）

- `auto_switch` 的 `human` 参数描述与 README：只收已实证且物理/权限上必须人做的阻塞项（写清证据与具体动作）；禁写单次探测失败推测（如设备没插/需上电，应写 todo/next 并标待核实）；不改变 next marker 字段形状。
- 新增 N6b 描述断言用例；用例 143→144。

## 7.4.2 — 2026-12-21（R6：contract.d.mts 补齐 v3 waiting 导出声明 + 导出对拍机检；删历史设计稿）

- `src/contract.d.mts` 补 5 个 v3 waiting 运行时导出声明（`WAITING_GRACE_MS`/`pruneWaiting`/`readWaitingBySessionEnvelope`/`waitingBySessionDir`/`waitingBySessionPath`），与 `src/contract.ts` 对齐。
- 新增 `test/contract-exports.test.mjs`：解析两份源码 export 名对拍 + 阴性控制 + 发布 ABI 不扩大 policy 出口；用例 141→143。
- `docs/error-nudge-scope.md`（历史设计论证）移出仓库（不再随 tarball 发布）；无其它行为变化。

## 7.4.1 — 2026-12-20（P-5：跟随 pi-auto-core 0.4.0；版本漂移修复）

- 依赖 `pi-auto-core` 由 `^0.3.0` 抬到 `^0.4.0`（全部消费方统一，消除 0.2.0/0.3.0 混装；无代码/行为变化）。
- 版本 `7.4.0 → 7.4.1`：patch 抬版以携带 `^0.4.0` 依赖（旧版已发布包仍挂旧依赖）；发布由父会话收口（npm 仍 `7.4.0`，待父会话发布）。

## 7.4.0 — 2026-12-20（pi-auto-core 0.3.0：contract v3 转出 + 失败路径清 keepAlive 控制面）

- 依赖 `pi-auto-core ^0.3.0`；`pi-auto-unattended/contract` 转出 contract v3（`AUTO_API_VERSION=3`、`waiting`/`expectWake`、waiting 读写助手），v2 字段语义不变；`contract.d.mts` 同步。
- 注册 `pi-auto-core` 共享槽 auto control：`clearKeepAlive(ctx, note)` 走 runtime `setKeepAlive(false)`（更新缓存 + 写盘 + 审计），供 `pi-agent-handoff` 失败/拒收分支清 keepAlive；`session_shutdown` 摘除。
- 补 v3 waiting 跨包转出用例（本包 140 → 141）。

## 7.3.0 — 2026-12-19（开机简报拆出 pi-auto-boot）

- 开机简报（boot-brief）拆出为独立 L2 包 `pi-auto-boot@0.1.0`：`src/units/boot/index.ts` + `src/policy/boot-brief.ts` 全量迁到 `pi-auto-boot/src/units/boot/index.ts` + `src/policy/boot-brief.ts`（rename CAS 认领 / 24h 年龄闸 / 审计 kind 逐字保持）；`pi-auto/src/contract.ts` 移除 `assembleBootBrief` / `headLines` / `parseBootPointers` 转出；`extensions/pi-auto.ts` 移除 `createBootBriefUnit` 装配与 `session_start` 调用（开机简报由 `pi-auto-boot/extensions/pi-auto-boot.ts` 自己的 `session_start` handler 承担，共享 waker / `audit` / `bootConsumedRoot` 同一口径）。
- 保留：session / night / loop / settle / `boot-done`（干完播报仍在 `src/units/session/boot-done.ts`，行为不变）；依赖 `pi-auto-core ^0.2.0` / `pi-plugin-kit ^0.6.9` / `pi-session-inject ^0.1.0` 不变；`pi-auto-unattended/contract` ABI（`AUTO_API_VERSION=2`）不变。
- 用例：`test/boot-brief.test.mjs` 17 例迁到 `pi-auto-boot`；`test/inject-budget.test.mjs` 的 2 条 boot 简报预算 + `test/pi-auto.test.mjs` 标签契约表里的 `boot` 行迁到 `pi-auto-boot/test/boot-budget.test.mjs`；本包用例 159 → 140。
- 行为保持：`PI_HUB_BOOT` 非开启时零注入/零审计；子代理进程（`inChildProcess()`）不参与（`pi-auto-boot` 入口同口径早退）。

## 7.2.0 — 2026-12-19（等待件心跳拆出 + 共享槽多播）

- 等待件心跳（hub lease）拆出为独立 L2 包 `pi-auto-lease@0.1.0`：`src/units/lease/index.ts` 全量迁到 `pi-auto-lease/src/lease.ts`（严格门槛安全阀语义逐字保持）；本包移除 lease 装配（`createLeaseUnit` / `lease.refresh()` / `lease.dispose()`）；依赖范围 `pi-auto-core` 抬到 `^0.2.0`（其余依赖不变）。
- 等待件变化通知改走 `pi-auto-core@0.2.0` 共享槽多播：`addWaitingChangeListener(bump)` 刷底栏，`setKeepAlive` / `dropWaiting` / `dropWaitingJobs` / `reconcileWaiting` / `session_start` 统一调用 `notifyWaitingChange()`（`bump` / `paintStatus` 保留）；`pi-auto-lease` 同槽订阅续 lease。
- 用例：`test/lease-heartbeat.test.mjs` 8 例迁到 `pi-auto-lease`；本包用例 167 → 159。
- 行为保持：loop / 交接提醒 / 错误轻推 / 夜间 / 开机简报 / next marker / 底栏读数不变；`pi-auto-unattended/contract` ABI（`AUTO_API_VERSION=2`）不变。

## 7.1.1 — 2026-12-19（next marker v2 增量字段 + 裸 off 清本会话旧 marker）

- `NextMarker` 向后兼容增量：新增可选 `taskId?: string`、`attempt?: number`、`stage?: string`、`checkpoints?: Array<{id,title,status:"pending"|"doing"|"done"|"failed"|"unverified",evidence?,commit?,verifiedBy?,at?}>`；`writeNextMarker`/`WriteMarkerInput` 接受它们，**只在实际传入时写出**，不传时落盘 JSON 键集与旧 `version:1` 形状逐键一致（旧精确 keys 断言保留为阴性对照）。
- `auto_switch({action:"off", ...})` 工具 schema/execute 增加可选 `taskId`、`checkpoints`（数组，含 status enum）；description 简短说明。
- 裸 `off`（`next` 空）清同 cwd 旧 marker，但**仅当 `marker.sessionId === 当前 sessionId`**（别人的 marker 不动，阴性对照用例覆盖）；清时落 `next-marker-clear` 审计。修复 EVIDENCE §2.2 的 `off` 无 next 不清旧 marker。
- 用例新增 marker v2 落盘形状（旧调用 vs 带 checkpoints）、`taskId/checkpoints` 工具 schema、裸 off 清自己 marker 与异 sessionId 阴性对照。

## 7.1.0 — 2026-12-19（最小侵入 + 行为裁定：默认关 / idle 随 loop / 三档交接线 / 收工触发 handoff-watch）

- **idle 轻推只在 loop 开着时允许**：`loopEnabled(env)` 为 false（默认）时 `idleNudgeMs` 一律返回 0、`armIdle`/`fireIdle` 不排程不发送（即使显式设了 `PI_AUTO_IDLE_NUDGE`）；`PI_AUTO_LOOP=on` 时保留原 loop 续轮（`custom_message + continue:true`）与显式 idle 配置路径（不新增默认间隔）。
- **错误轻推默认值改回 `auto`**：仅 `auto_switch on`（keepAlive）会话推；`always` / `off` 与 `1/0/on/true/false` 兼容保留；`gateway`/`generic` 分类与不推 `aborted` 不变。
- **交接线改为三档 35% / 45% / 60%**：每个阈值只提醒一次（已发阈值集合持久化到 `AutoState.handoffFired`，同一会话掉回低点再升也不重复发；文案带当前阈值百分比）；`PI_AUTO_HANDOFF_AT` 设置时兼容为自定义单阈值；`handoffMode` 语义不变；`handoffThresholds`/契约导出同步。
- **事件驱动 handoff-watch 触发**：`session_shutdown` 时若存在 `next` marker，尽力 touch `<state>/takeover/trigger`（目录不存在则建，失败静默）；无 marker 的普通退出不触发，避免空跑噪音。
- `auto_switch` 工具注册对象删除 `promptSnippet` / `promptGuidelines`（预注入提示字段已剥离）；`description` / `parameters` / 执行行为不变；N6 用例改为断言两字段不存在。
- boot brief / boot-done 摘要与家目录改走 kit `sha256Hex`/`homeDir`（无行为变化）；kit 下限 ^0.6.11。
- 用例与文档同步（新增 idle gate / 错误默认 auto / 三档阈值 / trigger 用例）。

- **默认值反转（全部 opt-in）**：
  - `initialKeepAlive` / `PI_AUTO_DEFAULT_ON` 默认 **false**（原先未设即 true）；仅 `1`/`on`/`true`/`yes` 开，或用 `/auto on` / `auto_switch on`。
  - `PI_AUTO_LOOP` 默认 **off**（原先未设即 on）；仅显式 `1`/`on`/`true`/`yes` 开。
  - `PI_AUTO_NIGHT_REMIND` 默认 **关**（不再默认 23:30 武装）；仅显式 `HH:MM` 开。
  - `PI_ERROR_NUDGE` 保持 **auto**（仅 keepAlive 会话推；`always` / `off` 仍可显式设）。
  - `PI_AUTO_HANDOFF` 默认 **off**（原先 `remind`）；显式 `remind` / `manual` / `auto` 才提醒/交接。
- 新增 `nightReminderMinutes(env)` 纯函数（默认未设 ⇒ null）供回放/用例；`auto_switch` description 默认值同步。
- README / `docs/error-nudge-scope.md` 同步默认值与 opt-in 说明。
- 用例：pi-auto 158 → 159（新增夜间默认关用例；既有夹具显式设 `PI_AUTO_DEFAULT_ON`/`PI_ERROR_NUDGE`/`PI_AUTO_HANDOFF` 保留旧断言）。`pi-auto-core` 同步 `initialKeepAlive` 默认关断言。

## 7.0.1 — 2026-12-19（最简 loop 回归：settle 边界补续轮草稿 + continue:true）

- 最简 loop 回归（旧 loop 正形，**不是 nudge/wake 系统消息**）：`agent_before_settle` 在 `keepAlive` + `outcome=completed` + 未到交接线 + 无等待件时，返回 `{entries:[custom_message customType="pi-auto-continuation" display=true content=loopText(round)], continue:true}`，置 `phase:"continue"` 并落 `audit kind:"continue"`；不走 `rt.wake`/`sendUserMessage`/来源标签。`PI_AUTO_LOOP=off` 可关，loop 关时回落原 settle 路径。
- 纯策略 `src/policy/loop.ts`（`loopText(round)` / `loopEnabled(env)`）+ `units/session/settle.ts` 驱动；工具描述/README 同步。
- 参考旧 pi-auto 0.x `continuationText` + `continue:true`（`2d2af17^`）；不做倒计时/loop 工具/计数上限/独立状态机；等待件与交接线优先。
- 用例 150 → 158（新增 loop 正/负向 + 默认开/aborted + 草稿预算）。

## 7.0.0 — 2026-12-19（拆出 pi-auto-timer / pi-auto-bg 独立包，共享运行时迁 pi-auto-core）

- 破坏性：`auto_timer`/`auto_bg` 工具与 `/timer` 命令随包迁移到 `pi-auto-timer@0.1.0` / `pi-auto-bg@0.1.0`；`~/.pi/agent/settings.json` 的 `packages` 需新增 `../../pi-plugins/pi-auto-timer` 与 `../../pi-plugins/pi-auto-bg`（`pi-auto-core` 是 L1 库、不是扩展，不要加进 packages）。
- 共享运行时（状态根/审计、会话状态契约、唤醒合并、定时句柄、等待件归属策略、只读判活契约与跨扩展共享槽）提为 L1 `pi-auto-core@0.1.0`，新增依赖 `pi-auto-core ^0.1.0`；kit 下限统一 `^0.6.9`；`pi-auto` 只留 session/handoff/night/boot/lease/contract。
- `pi-auto-unattended/contract` ABI 保持（`AUTO_API_VERSION=2`，13 个导出名逐名不变）。
- 用例：旧套件 194 → 150；timer/bg 用例分别迁到 `pi-auto-timer`（27）与 `pi-auto-bg`（18）。

## 6.1.6 — 2026-12-19（cwdTag 哈希与 sessionIdOf 下沉 pi-plugin-kit）

- `cwdTag` 的 sha256 改用 kit `sha256Hex`（导出名保留）；bg/timer 的 `sessionIdOf` 改 import kit（调用点保留 `|| "unknown"` 兜底）；kit 依赖下限抬到 `^0.6.8`；用例 194 未变。

## 6.1.5 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 194 未变。

## 6.1.4 — 2026-12-18（描述/README 刷新）

- kit pin 0.6.7（无代码/行为变化）；用例 194 未变。

## 6.1.3 — 2026-12-18（capability-converge3 收口）

- writeJsonAtomic 纯透传改直接 re-export kit；kit pin 0.6.6；用例 194 未变。

## 6.1.2 — 2026-12-18（capability-converge2：contract 去本地副本）

- `src/contract.mjs`（契约出口 `pi-auto-unattended/contract`）的 `homeDir` / `agentDirOf` / `autoRoot` / `readJson` / `procStartOf` 去本地副本，委托 `pi-plugin-kit` 0.6.5（导出名/纯 Node 可用性/零副作用口径不变）。
- `pi-plugin-kit` pin 0.6.3 → 0.6.5。
- 用例 194（未变）。

## 6.1.1 — 2026-12-18（注入入口迁移 + kit 0.6.3 repin）

- 消息注入改走 `pi-session-inject` 的 `injectUserMessage(pi, text, { deliverAs })`（替换直接的 `pi.sendUserMessage` 调用；行为/文案/审计不变），新增依赖 `pi-session-inject` 0.1.0。
- `src/kit/{duration,schedule,paths}.ts` 的能力归属收敛到 `pi-plugin-kit`：相对时长解析 / 定时句柄 / 审计追加改走 kit 的薄转出（`parseAfter` / `every` / `cancel` / `unref` / `guard` / `appendAuditLine`），对外签名不变；`pi-plugin-kit` pin 0.6.1 → 0.6.3。
- 用例 194（未变）。

## 6.1.0 — 2026-12-18（降载：boot 指针化 / 交接单次提醒 / 错误轻推收敛 / 删 wait-discipline / schema 压缩）

- **boot 开机简报正文指针化**：`assembleBootBrief` 不再内联指针文件正文，只输出 `--- <path>（前 N 行）---` +
  `先读 <path> 前 N 行`、INBOX 原文、抬头/收口；`units/boot` 仍读文件校验可读非空（空/缺失不出该指针，空件仍不投）。
  `PI_HUB_BOOT` 闸、rename 认领、年龄闸、审计均不动；消息仍非空。
- **交接线提醒每条阈值线只触发一次**：去掉 stage2 升级重复提醒（`evaluateHandoff` 在 `handoffStage>0` /
  `handoffReminders>0` 时不再 hit）；只有掉回 `threshold − 5` 重新武装后才可再次提醒；`session_start` / 打开会话 /
  未超阈值时不预注入。`remind`/`manual` 语义与默认开启不变；`session_handoff` / kickoff / provider 通道保留。
  `handoffStage` 导出仍保留、stage 2 仅为契约兼容，`evaluateHandoff` 不再产出。
- **错误轻推只对 gateway 类错误**：`generic` / `quota` 一律不推并记 `nudge-skip`（`reason=generic|quota`）；
  默认 `PI_AUTO_NUDGE_MAX=1`（`PI_AUTO_NUDGE_MAX` 可覆盖）；`aborted` 默认仍不推，但显式
  `PI_AUTO_NUDGE_ON_ABORT=1` 时仍推（不受 gateway 闸门影响，按 generic 档）。
- **删除 wait-discipline 死代码**：删 `src/policy/wait-discipline.ts`、`extensions/pi-auto.ts` 的 `tool_call` sleep 探针
  hook 与 import、`runtime.sleepWarned`、`test/wait-discipline.test.mjs`（早收工提示与交接文案两例迁移到
  `test/pi-auto.test.mjs`）、README `PI_AUTO_SLEEP_PROBE` 条目。
- **工具 schema 压缩**：`auto_switch` / `auto_timer` / `auto_bg` 的描述+提示面合计由约 2.3k 压到约 1,300 字符
  （删 idle 废弃长句与重复规矩，保留 enum `on/off/status`、prompt 面必须指向 `session_handoff`、无 `action:"handoff"`；
  执行分支与 deprecated alias 不动）。
- 保留：kickoff、idle deprecated 代码与 contract 导出/状态字段、lease、boot-done、nightly、off+next marker、handoff bridge。
- 用例 197→194（删 wait-discipline 8 例，迁入 2 例 + 新增 error generic skip / handoff 单次触发 / boot 指针预算 3 例）。

## 6.0.0 — 2026-12-18（idle 轻推标记为过时废弃：默认关闭，代码保留为 deprecated opt-in）

**决定：放弃 idle 轻推作为默认能力。** 不是直接删除代码：先标记为 deprecated、默认关闭（`PI_AUTO_IDLE_NUDGE`
不设 = 0 = 不排程），旧路径仅显式 opt-in 保留，下个 major 移除。**放弃理由（实测统计，2026-12-10→12-18）**：

- 会话 JSONL 口径 **282 会话 / 361 次轻推**（`audit.log` 12-07→12-18 共 638 次）：**188/361（52%）**只是把
  已完成的会话再叫醒一次去 `auto_switch off`；真正产生新动作 158 次（137 次有写入/外部副作用）。
- **4 次被用户明确纠正/返工**：用户只让“列清理清单”却擅自删 49G（工作树/`atl-*`/`pi-tmp`）、上一轮停在
  “等用户确认”却推上游分支并回 PR 评审、自测 25/25 宣布收工但只是自我闭环没在真项目接线、nudge 驱动的
  测试把图片弹到用户桌面。
- **3 次绕过“等用户确认/点头”直接执行**：上一轮等点头却双推 main 触发 CI、`podman prune` 删 11G、
  用户未回答就继续上机轮。旧文案「不问、不等确认」被 AI 直接引用为授权，与人工门纪律系统性冲突。
- **2 个机制缺陷**：回滚会话后 nudge 计时器未重置（用户报 bug）、已 `off` 后仍收到重复轻推。
- 异步等待已有 `auto_timer` / `auto_bg` / `session_handoff` 覆盖，idle 轻推净收益低、噪声与越权风险高。

代码变化：
- `IDLE_NUDGE_DEFAULT_MS` 5m→**0**（新增 `IDLE_NUDGE_LEGACY_DEFAULT_MS=5m` 仅作参考）；`idleNudgeMs()`
  未设 env/非法值都回落 0，显式 `PI_AUTO_IDLE_NUDGE=5m|90s|…` 仍可按旧逻辑启用；`PI_AUTO_IDLE_NUDGE_MAX`
  仅对显式启用生效。默认 settle 不排 idle（`idle-off` 只在从已排程变为不排时记一条，不逐轮刷审计）。
- `session_start` 重排：idle 关闭时落 `skip reason=idle-deprecated-off`，不再误报 `idle-rearm-after-start`。
- `auto_switch` 工具说明/返回文案与 `/auto on` 提示同步（说明 idle 轻推已废弃；错误轻推/交接提醒/`on` 立即接上一轮/`off` 清场不变）。
- README 新增「已废弃：idle 轻推」章节与 env 表默认值修正；`docs/error-nudge-scope.md` 加状态 banner。
- 顺带包含未发布的 `0074d20`：交接线提醒改用 `steer` 插入（持续工作时不再排队收不到）。
- 用例 195→197（新增默认关闭的 settle 集成用例与 rearm 用例，纯函数用例改断言默认 0；既有用例在 helpers 里显式给 `PI_AUTO_IDLE_NUDGE=5m` 保留旧路径覆盖）。

## 5.3.1 — 2026-12-18

- README 补「排障（失败看哪里）」章节：审计流水与状态根、`/auto status` / `auto_timer list` / `auto_bg list|tail` 读数、交接线（`PI_AUTO_HANDOFF` / `handoff-skip` / `version-mismatch`）、boot 播报 skip 原因、后台命令结单（`bg-timeout` / `bg-lost`）与已知限制。无代码/行为变化，用例数未变（195）。

## 5.3.0 — 2026-12-18

- **默认不限轻推次数**：idle 轻推 `IDLE_NUDGE_MAX_DEFAULT` 与错误轻推 `NUDGE_MAX_DEFAULT` 由 3 改为无限；
  `PI_AUTO_IDLE_NUDGE_MAX` / `PI_AUTO_NUDGE_MAX` 设正数才启用封顶（0 = 关）；idle 轻推文案计数无限时显示 `∞`。
  README 同步；用例 195（未变）。

## 5.2.0 — 2026-12-16（判活契约 v2：细粒度 pendingWork/inactive/nextWakeAt，additive）

- `AUTO_API_VERSION` 1→2（`CONTRACT_VERSION` 同值 2）：**additive**，v1 字段（found/parked/keepAlive/phase/idleDueAt/
  pendingTimers/pendingBg/reasons/problem）全部保留且语义不变；消费方可同时接受 v1 与 v2（v1 无新字段时按旧字段派生）。
- `describeSession()` 只增三个字段：
  - `pendingWork:boolean` = `pendingTimers>0 || pendingBg>0`（有等待件，不管 keepAlive）；
  - `inactive:boolean` = `!keepAlive && !pendingWork`（auto 侧已收工且无待办；fail-open 时也为 true）；
  - `nextWakeAt:string|null` = `idleDueAt` / 最早 pending timer 的 `dueAt` / 最早未结单 bg 的 deadline 三者最早（ISO；无则 null）。
    bg deadline 口径与 `units/bg/store.ts` 的 `bgDeadlineAt` 同式（`deadlineAt` > `startedAt + (timeoutMs || 6h)`），
    新增常量 `DEFAULT_BG_TIMEOUT_MS`（= 6h，与 store 同值）。
- `parked` 仍 = `keepAlive || pendingWork`（保持 v1 语义）。用途：hub 侧 `liveness`（active/parked/inactive）按运行时
  状态优先判 active，再消费 `parked`/`inactive`，修「干活中被误判待唤醒」；`nextWakeAt` 供 UI 显示下次唤醒时刻。
- 测试 `test/contract-liveness.test.mjs` 10→13 例（v2 字段全保留断言 + pendingWork/inactive 真值表 +
  nextWakeAt 三源最早/无候选 null/ISO 与毫秒混比 + 阴控：去掉 idleDueAt 候选或把 settledAt 计入即红）。

## 5.1.0 — 2026-12-16（判活契约出口 `pi-auto-unattended/contract`：给 pi-hub 的回收/活跃判定）

- 新增只读子路径出口 `pi-auto-unattended/contract`（`src/contract.mjs` + `contract.d.mts`，纯 Node 零副作用、
  可 `require()`）：`AUTO_API_VERSION`（1，alias `CONTRACT_VERSION`）、`describeSession({pid,sessionId,cwd,now})`、
  `sessionParked()`、`readAutoState/readTimerEntries/readBgEntries`、`autoRoot/statePath/timersPath/bgIndexPath/agentDirOf`。
  判据 `parked = keepAlive || pendingTimers>0 || pendingBg>0`；身份核对 pid+procStart **与 sessionId**（同 pid 的
  `/new`/`/handoff` 旧状态不算新会话）；overdue-but-pending timer / deadline 已过的未结单 bg 仍算 pending；
  读不到/坏 JSON/身份不符一律 fail-open `found:false, parked:false`。供 `pi-hub` 的 registry 空闲回收判定
  （`reap` / `evictIdle`）免回收 parked 会话，并在 live 行/帧 additive 报 `parked`。
- 原有行为/状态文件形状零变化；测试 `test/contract-liveness.test.mjs`（10 例）。

## 5.0.1 — 2026-12-16（澄清 off 与 session_handoff 的分工，去描述词重叠）

- `auto_switch` 的 `promptSnippet`/`promptGuidelines` 不再与 `session_handoff` 抢同一场景：
  `off+next` = 不换会话收工、留接手意图给接手服务；`session_handoff` = 到交接线/需要干净上下文才换新会话。
  （原文第 3/4 条对「这一批干完了但项目还有非人工待办」给出两个不同工具、无选择判据。）
- 行为与状态机零变化；用例 182（未变）。

## 5.0.0 — 2026-12-16（根出口不再泄漏内部契约名，破坏性）

**删除 `extensions/pi-auto.ts` 的 `export * from "../src/contract.ts"`：npm 包根只保留插件默认导出**

- 12-14 已摘掉 `./contract` 子路径，但根出口仍把 `src/contract.ts` 的 48 个内部名字（policy/units 常量与 helper）
  漏到发布面；本轮删该行，发布面 named exports 收敛为包根契约（`docs/ownership.md` §4）。
- 迁移：需要内部契约常量的测试/内部模块改用相对路径或 `src/contract.ts` 导入（本仓用例已是内部导入）。
- 行为零变化；用例 182（未变）。

## 4.1.4 — 2026-12-15（等待件心跳：hub 会话续 lease + 间隔下限 1s）

**hub 代管会话里有活跃等待件时周期 `POST /v1/sessions/:id/lease`，免被 hub 空闲回收停掉（唤醒依附本进程）**

- 新增 `src/units/lease/index.ts`（`createLeaseUnit` / `resolveLeaseEndpoint` / `leaseIntervalMs` / `leaseUrl`）：
  - 触发口径：本会话 `keepAlive` 且 `timer.count() + bg.count() > 0`，且 `PI_HUB=1`、`PI_HUB_URL`、`PI_HUB_TOKEN` 三者齐全；
    Authorization 按 hub 约定 `Bearer <PI_HUB_TOKEN>`。
  - 间隔默认 `10_000 ms`（`PI_AUTO_LEASE_MS` 覆盖，坏值回落默认），句柄 `unref()`；请求超时 3 s；
    失败/超时/拒连**静默**（不抛、不落审计、不影响唤醒）；只发 http(s)。
  - 停止：无等待件 / `auto_switch off` / `session_shutdown`（dispose）；非 hub 会话不建句柄、不发请求（行为零变化）。
- 装配在 `extensions/pi-auto.ts`（唯一装配点）：等待件变化（`bump` / `dropWaiting` / `reconcileWaiting` / `session_start`）调 `lease.refresh()`。
- 不改 `auto_bg` / `auto_timer` / `auto_switch` 既有状态机与审计字段；不加依赖（用内置 `fetch`）；不 bump 版本。
- 用例：`test/lease-heartbeat.test.mjs`（本地 fake HTTP server，不打网络；含阴性控制：等待件结束 / off 后不再发、
  缺 `PI_HUB_TOKEN` / 缺 `PI_HUB` / 无等待件 ⇒ 0 请求、hub 500 / 拒连不抛不阻断唤醒）。

## 4.1.3 — 2026-12-14

**注入文案去训话：只留正向事实 + 一个下一步（无行为变化）**

- 交接提醒（`src/policy/handoff-policy.ts:handoffNudgeText`）去掉「别再开新活」与「（读数以 context_usage 为准，
  自估不作数。）」，正文变成「`【pi:auto:handoff】 交接线：上下文 40.0% ≥ 35%。` + `现在写 brief 并调 session_handoff(...)`；
  只剩人工门才 auto_switch off」。
- 收工读数（`src/units/session/switch.ts`）把「若只是「怕上下文超」而收尾，到线才需要交接」换成纯事实：
  「上下文实测 10.0% 已用（交接线 35%）：还有非人工待办就继续做；要留给下个会话就 off 带 next。」
  （原意是劝「别提前收尾」，但反向措辞本身就在提醒「上下文可能不够」，是 2026-12-12 早收工事故的半个成因。）
- 用例：`test/wait-discipline.test.mjs` 两条按新文案改（含一条负向控制 `assert.doesNotMatch(/不作数|别怕|不要靠|别再开/)`）。

## 4.0.0 — 2026-12-14

**发布面收窄 + provider 版本失配可诊断（不兼容：`pi-auto/contract` 出口移除）**

- **`./contract` 从 `package.json` 的 `exports` 摘掉**（`src/contract.ts` 保留给包内 import）：它是 `export *`
  把 units 内部实现发布成公共面（2026-12-09 审计已点名），外部零消费。
- `pi-auto` 对 `pi.handoff.provider` 的版本判断改成可诊断（`src/units/session/handoff-bridge.ts`）：
  - 新增 `HANDOFF_PROVIDER_API_VERSION = 1`（消费方镜像常量：本包刻意不依赖 `pi-agent-handoff`，没装它也要能跑）
    与 `resolveHandoffProvider()`，返回 `{ok:true, provider}` 或 `{ok:false, reason, message}`；
  - `reason` 区分 `no-provider`（没装/已注销）与 `version-mismatch:<got>:<want>`（装了但版本不认）。
    旧行为是本文件与调用方都把「版本不认」说成「pi-agent-handoff 没有加载」，诊断方向是错的；
  - 审计行（`handoff-skip` / `renew-refused` / `handoff-refused`）原样带 reason；`handoffUnavailableText()`
    对版本失配给「升级两侧其一，别当成没装」的文案。
- `handoffProvider()` 保留为兼容封装（返回 provider|undefined）。新增两条用例（tool 路径 + 到线路径），
  阴性控制 = provider `version` 改成 2 必须报 `version-mismatch:2:1` 且文案不出现「没有加载」。

## 3.4.1 — 2026-12-13

- 依赖 `pi-plugin-kit` 0.6.1（纯 repin，代码与行为无变化）。
- 仍未发布（在 `3.4.x` 之后的下个功能版带上）：v1 老等待件退休（不再按时间窗猜归属）。

## 3.4.0 — 2026-12-13 — 开机会话干完播报接微信通道

**`PI_HUB_BOOT=1` 的会话 `auto_switch off` 时往微信发一条结论；不动 `off` 的语义**

- 背景（2026-12-13）：早上 5 条自动化会话真跑完并各自落了 commit，但人 10:10 看桌面时「完全没看到工作」——
  拉起的是新会话 id、收工后 `live=false`、也没有任何通道播报。这条把「干完了」送到微信 bot 通道。
- 新增 `src/units/session/boot-done.ts`：`bootDoneText()`（纯函数，≤5 行/≤400 字符：
  `【完成】<目录> · <HH:MM> · 用时 <Nm>` / `note:` / `next:` / `session <前 8 位>`）+
  `createBootDoneUnit()`（spawn `pi-wechat-gateway send boot-<目录> <text> --priority=now`，detached + 15 s 硬超时）。
  只 import node 内置模块，不 import 网关内部模块、不加依赖。
- 触发点选 `off` 而不是 `session_end`/settle 末轮：`off` 是本机唯一「已决定收工」信号，还能拿到 `note`/`next`；
  `session_end` 会在 `/reload`、`/new`、被 reap、被 kill 时同样响（被杀会话没有结论可播报）。
- 幂等：`<state>/boot-done/<sessionId>-<sha8>.json` 排他创建（`wx`），连调两次 `off`、`/reload` 后再 `off` 都只发一条；
  发失败（no-gateway / send-failed）释放认领，后来的 `off` 可重试。
- 硬边界：网关不可用、spawn 失败、超时都**不改 `off` 的返回值与语义**，只落审计
  （`boot-done-broadcast skip reason=not-boot|no-gateway|already-sent|send-failed|claim-failed`）。
  免打扰时段（23:40–07:30）归网关按 `priority=now` 自己排队，pi-auto 不判时段。
- 用例 162 → 170（`test/boot-done-broadcast.test.mjs`）：正文/slug 纯函数、boot 会话 off 发一次、
  非 boot 阴性控制、两次 off 只发一次、CLI 非 0 退出时 off 仍成功且审计 `send-failed`、
  sender 抛错后释放认领可重试、CLI 不存在时 `no-gateway`。

## 未发布 — v1 老等待件（计时器 / 后台命令）开始退役

**不再按时间窗猜归属：读到 v1 条目就退休（移除 + 批审计），不做迁移/认领**

- 删掉 `claimLegacyTimers()` / `classifyLegacyEntry()`（四个分支：认领 / 用户 tui 收养 / 休眠 / 超龄回收）
  与 `claimLegacyBgJobs()`（bg 的时间窗认领 + `legacy-unknown` 休眠占位）。
  它们唯一的价值是给「已经不存在的会话」补一次唤醒，而猜错就会跨会话叫醒（2026-12-10 那个 bug 的来源）。
- 新增 `retireLegacyTimers()` / `retireLegacyBgJobs()`：v1 条目（没有 `sessionId`）从盘上移除，各落一条
  批审计 `timer-legacy-retired` / `bg-legacy-retired`（按批指纹去重，带 ids）；`bg/<id>/` 现场目录保留一天
  （按原有年龄口径回收），审计里能查哪几条被退休。
- pid 复用（信封 `procStart` 与当前进程不同）整份退休：`timers-foreign-process-retired`（旧口径只回收非 tui、
  把用户 `/timer` 改成休眠 —— 那些会话早就不在了，留着只会在下次同 pid 起来时被误判）。
- 读侧仍认 v1 裸数组（这一版只为认出它们）；**下一版连同裸数组读兼容一起删**，届时 `StoredTimerEntry` /
  `StoredBgJob` 的 `sessionId` 改为必填。
- 用例 161 → 162：⑦/⑧/⑨ 改为退休行为、⑮/⑰ 改为 bg 退休与批审计去重、`retireLegacyTimers` 两条
  （v1 不分 source 一律退休 + 幂等；pid 复用整份退休）。

## 未发布 — 注入正文精简

**每条唤醒只写「标签 + 事实 + 一个下一步」，≤2 行**

- 背景：注入是每轮都进上下文的高频文本，而常驻规矩（不轮内 `sleep`、不问不等确认、收工 `off`、
  交接线判据、brief 怎么写）已经在 `AGENTS.md` 与技能里。每条唤醒再抄一遍 = 每轮白烧 100–300 字符。
  实测：idle 轻推 180→78、网关断流 188→84、普通错误 115→83、`on` 唤醒 71→61、夜间提醒 140→109、
  交接提醒 237→154、升级 263→179、交接不可用 171→130、开机简报 165→108、合并抬头 55→42。
- 保留的锚点（机器读/用例依赖）：`idle 轻推`、`网关断流`、`直接重发上一步`、`开关已开（agent 自唤）`、
  `夜间提醒`、`交接线`、`交棒发不出去`、`后台命令结束|消失|超时|收货`、`按序处理` 的 `【pi:batch】` 前缀。
- 新增判据 `test/inject-budget.test.mjs`（12 条）：逐条注入的字符上限 + 都必须带 `【pi:auto:<kind>】` 标签
  + 一条阴性对照（把 idle 文案改回旧版必超预算）。放宽预算必须同改 CHANGELOG 说明。
- 用例 149 → 161。

## 3.3.0 — 2026-12-12

### 等待纪律探针（可选，默认关）+ 早收工提示

- **轮内 `sleep` 探针 `PI_AUTO_SLEEP_PROBE`，默认 `off`（= 完全旧的旧行为）**：只认 `notify` / `block`，
  空/非法一律回落 `off`。开着时看 `tool_call` 里 `bash` 命令独立成句的 `sleep ≥60 s`：
  `block` 档且本会话已有 `auto_timer`/`auto_bg` 在等 ⇒ 直接拒掉这次调用（`{block:true}` 带改法）；
  其余只 `ui.notify` 提醒一次（同会话不重复）。审计 `wait-discipline`（默认关时不落审计）。
  背景：2026-12-12 netease-mini-player 会话已用 `auto_bg` 起长命令仍排 `sleep 240; tail …`（白占 2 m 43 s）；
  2026-12-05 limbus 那轮 113 min 里 110 min 是 `bash sleep 1500`。
- **早收工提示**：`auto_switch off`（裸 off、无 next marker）且实测上下文 `< 交接线 − 10%` 时，工具结果追加一句
  「若只是怕上下文超而收尾，规则 23 是到线才交接」。背景：会话在 ~10% 就自估「怕超」写收尾，
  而交接提醒本来就是插件按 `context_usage` 实测自动注入的。
- **交接提醒文案**：`handoffNudgeText` 显式写明「这条提醒由插件按实测上下文自动注入，没收到就是没到线，
  不要凭自估提前收尾（自估百分比不作数，读数只看 context_usage）」。
- 用例 149（新增 8 条：开关默认/判据/默认关不说话/notify 只一次/block 必拦/降级/早收工三态/文案口径；另 1 条为回滚重置）。
  阴性对照 2 条：开关不再回落 `off` ⇒「默认关…一个字节都不发」红；`block` 档不再拦 ⇒「block 档 + 已有等待件…」红。

### 回滚后轻推作废（`session_tree`）

- **回滚（`/undo`、`/tree` 选回旧点）⇒ 撤掉待响的错误轻推 + settle 兜底，`nudgeAttempts`/`lastError` 清零，
  当天 idle 预算重起算，`keepAlive` 会话从回滚这一刻重新 arm idle**。审计 `tree-navigate`。
  背景：2026-12-12 网关断流后回滚，那条 3 s 的轻推仍按旧 settle 时刻发进回滚后的新对话（计时器从来没接过
  `session_tree`）。

## 3.2.2 — 2026-12-11

- **Fixed：`auto_bg` 的 `timeout` 短时长会少 1 ms**。`parseAfter(timeoutRaw).getTime() - Date.now()` 读了两次
  时钟，跨毫秒边界时 `timeout: "300ms"` 落到条目里是 299（短保底偏小，且用例 300 偶发一红：今天 gate 实测
  `299 !== 300`）。改成单次读数 `parseAfter(raw, new Date(now)).getTime() - now`。
  阴性控制（2000 次）：旧写法偏小 2 次、新写法 0 次；`npm test` 140 pass 连跑 8 次无红。
  长保底（6h/12h）不受影响，只是时长不再被吃 1 ms。

## 3.2.1 — 2026-12-11

- **审计日志轮转改用 `pi-plugin-kit.rotateLogUnique()`**：`state/auto/audit.log` 是**所有会话共用**的旁路，
  单代 `.1` 会让两个会话的轮转互相覆盖（与 2026-12-07 `pi-mailbox` 修过的事故同一形态）。现在 rename 到
  `<file>.<pid>`、顺手清旧 `.1`、按 7 天保留期 prune（`pi-plugin-kit` 0.4.0 → 0.5.0）。
- `audit()` 的家目录口径改走 kit 的 `expandHome("~")`（不再本包读 `HOME`/`os.homedir()`）。
- 用例 140 不变（旧断言 `audit.log.1` 改成唯一名口径，属行为级同批修改）。

## 3.2.0 — 2026-12-11

### 交接入口唯一化（L2）

**Breaking：`auto_switch` 的 `handoff` 动作退役，交棒只走 `session_handoff`**

- 背景：交接曾有两个入口——`session_handoff`（自包含 brief）与 `auto_switch({action:"handoff"})`
  （`done/todo/human` 机械 brief）。两套 brief 口径对模型的指引不同，同一件事有两个收尾语义。
- 现在 `auto_switch` 的 enum 只有 `on | off | status`；`action:"handoff"` 作为 **deprecated alias** 保留一个发布周期
  （行为不变，但每次调用落 `handoff-deprecated-alias` 审计；成功/失败账只由 `handoff-bridge` 记一笔，不再双写）。
  机械 brief 的能力已迁入 `session_handoff({done, todo, human})`，旧调用改为它即可。
- `session_start(reason=new|fork)` 且 `keepAlive` 时销掉本 cwd 的 `next` marker（交接 / 人 `/new` 都是「接手已兑现」）；
  `startup`/`reload`/`resume` 不动（负例在 `test/next-marker.test.mjs`）。
- pi-auto 仍负责「何时交」：到线判据/提醒/冷却留在 `policy/handoff-policy.ts`；「能不能交 / 怎么交 / brief」全在交接实现。

### 等待件按会话归属（L3）

**Fixed：等待件按「会话」归属，不按 pid（`/new`、`/fork` 不再继承上一会话的计时器与预算）**

- 根因：`timers/<pid>.json`、`bg/<pid>.json` 的文件名按 **pid**，而 `/new`、`/fork`、`/reload`、`resume`、
  交棒在宿主里是**同进程换扩展实例**（pid 不变）。旧实现 `session_start` 之后 `reconcile()` 见盘就 arm
  ⇒ 上一会话的计时器会叫醒新会话；`rehydrateState` 保留 `idleNudges/idleDate/handoffStage/handoffReminders`
  ⇒ 新会话继承上一会话的预算；`session_shutdown` 对 `!keepAlive` 一律 `removeState` ⇒ `off` 之后 `/reload`
  静默变回 on。
- 契约（v2，读侧兼容 v1 裸数组）：`TimerEntry.sessionId`（必填）+ `origin:"session"|"shared"`；
  `BgJob.sessionId` + `origin` + `settledAt/rc`。落盘改信封 `{v:2,pid,procStart,entries}`（`procStart` 是
  pid 复用的防线）。文件名不动：一个 pid 仍只有一个写方一份文件。
- 读/武装/计数只认本会话（+ 显式 `shared`）：`reconcile`、`count`、`nextDue`、`statusSegments`、`pending`、
  `dropWaiting`、`bg.refresh`、`bg.prune`、`bg.count`。别人的条目**休眠**：不 arm、不 fire、不删
  （`timer-dormant` 审计 + `auto_timer list` 一行「另休眠 N 条」）。
- 策略矩阵（判据来自宿主）：`inheritPolicyFor(reason, parentSession)` = startup:none / reload,resume:own /
  fork:adopt / new+parentSession:adopt / new:none / 未知:none。`adopt` 把条目 `sessionId` 改写成本会话
  （审计 `timer-adopted` / `bg-adopted`）；`/handoff-new` 报的是 `reason:"new"`，与人类 `/new` 的区别只在
  `sessionManager.getHeader().parentSession`。`parentSessionOf()` 照 `touch()` 的 try/catch 兜住旧 ctx。
- `off` = 清**本会话**：撤 `sessionId===self && origin!=="shared"`，显式共享件保留并在文案
  （`保留 N 条显式共享等待件`）与审计（`off-cleared.keptShared`）里点名。`/timer` 与
  `auto_timer({shared:true})`/`auto_bg({shared:true})` 才是 `shared`。
  共享件的**到点句柄一并撤掉**：off 之后本会话不再被它叫醒（文案「只会在下一个会话里叫醒」才算数），
  盘上条目不动；下一次 `on`（`SessionPorts.reconcileWaiting` → `timer.reconcile()`）或换会话按盘重新武装。
  `reload`（同 sessionId）也走未收件闸（`createTimerUnit(..., receiving)`）：off 的会话在 reload 后不会把
  到点句柄偷偷挂回去（到点、未到点的都休眠，等 `on`）。
  后台命令同口径：`off` 立即撤轮询句柄（`SessionPorts.dropWaitingJobs` → `bg.dropWaiting`，审计 `bg-poll-stopped`），
  **进程照跑、索引与 out.log/rc 一概不动**；句柄回调里也有一道 `receiving()` 闸（keepAlive），off 后即便晚一步也不会 wake。
- `rehydrateState`：只有 `disk.sessionId === 当前 sessionId` 才保留会话内预算（idle 次数/日期、交接 stage/
  reminders/percent、`contextPercentMax`、`lastHandoffAt`），否则归零并回默认开关。`session_shutdown` 只在
  `reason="quit"` 时 `removeState`。
- 老文件惰性迁移（`claimLegacyTimers`）：本会话开始之后排的 ⇒ 认领（`timer-legacy-claimed`）；更早的用户
  `/timer` ⇒ `legacy-unknown` + `shared` 照常叫醒（`timer-legacy-adopted-user`）；更早的非 tui ⇒ 休眠
  （`timer-legacy-dormant`，超 7 天才回收且先审计）；`createdAt` 解析不出 ⇒ 休眠；信封 `procStart` 对不上
  当前进程 ⇒ 整份按死件处理（`timers-legacy-pruned`，用户条目改休眠不删）。写失败保持旧形状继续跑。
- bg：别人的命令照样轮询与超时保底（安全阀），终态写 `settledAt` 留档、审计 `bg-done-foreign` /
  `bg-timeout foreign:true` / `bg-lost foreign:true`，**不 wake**；`prune` 对别人的死条目静默回收。
- bg 老索引（无 `sessionId`）与计时器同口径：`startedAt >= state.startedAt` ⇒ 认领（`bg-legacy-claimed`），
  更早/认不出 ⇒ `legacy-unknown` 休眠（`bg-legacy-dormant`；不 wake、不写 `settledAt`、不删）。
- `settledAt` 条目的归宿是显式的（不再单调堆积）：归属会话回来 ⇒ 收货一次（`bg-received` + 一条「后台命令收货」
  唤醒）后移除；不回来 ⇒ 下次 `prune` 带 `bg-settled-pruned` 回收。归属会话的条目 pid 已死但 rc 已落盘
  （off 期间跑完、轮询已撤）也按完成收货一次，并用 `notifiedAt` 标已报告（同一 job 只补发一次，重复 reload 不刷）。
  off 的会话（keepAlive=false）整轮跳过 `prune`：索引与现场等 `on`/下一个会话再收。
  `pruneDeadBgDirs` 的「有人认领」判据改走 `readBgIndex`（v1 裸数组 / v2 信封都认）：只认裸数组会让引用集为空，
  把仍在索引、进程还活着的 job 目录删掉（out.log/rc 丢 ⇒ 假超时）。
- 用例 +24（116 → 140；L3 +23、L2 的 next-marker 负例 +1）：`test/session-scope.test.mjs` 20 例（#1/#6/#7/#9/#12 是阴性控制，在旧实现上实测
  变红：新会话被叫醒 1 次 / 老条目被删 / 无 `procStart` 防线 / bg 串味；#13-#17 是 L3 复核补的：bg 目录两种
  形状、off 后 shared 不再叫醒 + on 重新武装、v1 bg 时间窗认领/休眠、`settledAt` 两个归宿、legacy 审计批指纹
  去重；#18-#20 是 off 与 bg 同口径：off 后轮询立即撤且 400ms 零唤醒/现场照留、不 off 仍收恰 1 条、
  off 后换 `new` 会话补发恰 1 条且 reload 不重复）+ 3 条纯函数（策略矩阵、文件形状、老件判定四分支）。回归锚点 `auto-wake.test.mjs` 未改；
  `pi-auto.test.mjs` 里直连 `createBgUnit` 的 4 个用例补了 `selfScope`（生产里 `startedAt` 一定有值），
  「会话起始清孤儿」用例把已死条目的 rc 指到不存在的文件（「命令消失」的判据就是没落 rc）；断言未放松。
- 顺带：`audit()` 的 `session-start` 现在带 `sessionId` + `policy` + `parentSession`（之前只能靠代码读，
  事后拿审计追不出「同 pid 两个会话」）。

## 3.1.3 — 2026-12-10

**Added：`auto_switch({action:"off", next})` —— 收工但留下下一批（显式意图 marker）**

- 为什么：单元任务做完 → `off` → 进程退出，**没人接手**。这个缺口插件自己补不了 —— 进程已经死了，
  任何「再叫醒谁」的代码都不在运行；能活过进程死亡的只有盘上的意图。所以给 `off` 加一条显式出口：
  agent 收工时说清「还有下一批」，由进程外的接手服务（`handoff-watch`）认领。
- `off` 新增三个可选参数 `next`（非空才写）/ `todo` / `human`；marker 落
  `<PI_AUTO_AGENT_STATE|agent 目录>/state/auto/next/<cwd sha256 前 8 位>.json`，形状
  `{version:1, at, pid, procStart, sessionId, cwd, next, todo, human}`（对外冻结，消费方只 glob `next/*.json`
  并读文件内的 `cwd`）。短哈希与本包 `boot-consumed/` 的目录后缀同一个口径（`paths.ts` 的 `cwdTag`）。
- **裸 `off` 行为零变化**：不给 `next` 就一个字节都不写；`session_shutdown` 也**不删** marker（删了就等于没留）。
- 清：①同 cwd 的 `on` 成功（`auto_switch on` 与 `/auto on` 同一处理，否则人手敲 on 之后 watcher 会把同目录开成双会话）；
  ②`handoff` 成功（那次交棒就是它的接手）；③24 h TTL 与「消费后删除」归 watcher，不归本包。
- 写/清/列集中在 `units/session/marker.ts`（`writeNextMarker` / `clearNextMarker` / `listNextMarkers`；
  后者把记录原样返回，不裁剪字段）。
- 用例 +7（109）：off+next 写 marker（形状逐字段 + shutdown 不删）、裸 off 不写（阴性）、on 清、handoff 成功清 /
  被拒不清、模块层（空白 next 不写 / list 原样 / 无 marker 时 clear 是 no-op）、cwd 短哈希只有一个口径。

## 3.1.2 — 2026-12-10

**Added：`PI_AUTO_HANDOFF=manual` —— off 会话也把交接线递进 agent**

- 现场：`~/y700-elden` 的 35.4% 交接线只走了 `ctx.ui.notify`（`settle.ts` 的 `!keepAlive` 支），
  footer 上闪一句就没了，agent 从头到尾不知道该收口交接（audit：`handoff-notify percent=35.366`）。
  默认 `remind` 的这个口径是对的（手开会话不该被插件塞话），但它让「人不在、agent 自己跑」的会话完全失聪。
- 新模式 `PI_AUTO_HANDOFF=manual`：开关关着时这一句改走 `wake`（`followUp`），**不排 idle、不续轮、不改开关**
  —— 交不交接仍由人/agent 自己定。默认值不变（`remind`），不设 env 的机器行为零变化。
- 判据在 `policy/reminder.ts` 的 `!keepAlive` 支（同一份 stage 账：同一条线仍只响一次），投递在
  `units/session/settle.ts`；`policy/handoff-policy.ts` 的 `handoffMode()` 认 `manual`（大小写/空白不退化）。
- 用例 +2（76）：判据层（manual ⇒ `wake`，默认仍 `notify` 的阴性对照）、settle 层（off 会话真投递、
  `keepAlive` 仍 false、不排 idle）；settle 支去掉即红。

## 3.1.1 — 2026-12-10

**Fixed：超时保底杀进程组前先核对身份（pid 复用会误杀别人的进程组）**

- `BgJob` 新增 `procStart`（起命令那一刻的 `/proc/<pid>/stat` starttime）；`killJobGroup()` 在
  **发 SIGTERM 前**和**宽限期结束发 SIGKILL 前**都先 `pidAlive(pid, procStart)` 核身份，核不上就不发信号。
  动机是 2026-12-10 的生产事故同类风险：只按 pid 杀，pid 复用可能把别人的进程组（例如某个 systemd
  单元的主进程）整组 TERM 掉——那次 hub 的 MainPID 就是被另一个进程 kill 的。
- 审计新增 `bg-timeout-term`（`signal/identity` 写明用的是 `starttime` 还是 `pid-only`，老条目缺 `procStart`
  只能按 pid 尽力）。结单唤醒不受影响：核不上也照常叫醒。
- 用例 +1（100）：阴性控制 = 伪造 `procStart` 指向被复用的 pid ⇒ 不许杀、victim 必须活着；阳性 = 身份对得上必须杀。

## 3.1.0 — 2026-12-10

**消息来源标签（notify tag）：`【pi:<source>】` / `【pi:<source>:<kind>】`**

插件注入的消息（唤醒/提醒/投递/交接 kickoff/通道入站）一律以该标签开头，用来**机械区分**
「用户自己敲的话」（无标签）与「哪个插件、因哪件事注入的话」。语法与判据在 `pi-plugin-kit`
（`notifyTag` / `parseNotifyTag` / `tagMessage` / `NOTIFY_TAG_RE`）；`kind:"in"` 是约定：
带标签但内容是人的话（微信等通道转进来的用户输入）。

- 全部唤醒文案改用标签 + 人话：`idle` / `nudge` / `resume` / `handoff` / `handoff-escalate` /
  `handoff-unavailable` / `timer` / `bg-done` / `bg-timeout` / `bg-lost` / `nightly` / `boot`。
  原来散文式的 `【pi-auto 计时器】…`、`pi-auto：…` 一律去掉（机器读标签，人读正文）。
- 新增契约用例：9 条文案构建器逐条断言「以 `【pi:auto:<kind>】` 开头且 kind 可机读」。

## 3.0.0 — 2026-12-10

**Breaking（交接实现全部移出本包；审计 kind 与两个 env 变量删除）**

- **交棒不再由本包实现**：删掉 `pendingHandoff` / `armPendingTimeout` / `watchHandoff`（15 s 换手确认轮询）/
  `handoffRetries`（拒收后叫醒重试）/ `last-handoff.json` 读侧 / 命令表探测 `handoffCommandAvailable` /
  brief 合成（`policy/handoff-brief.ts`）/ 通道判据（`policy/handoff-channel.ts`）。
  全部改调 `pi-agent-handoff` 的进程内服务（`globalThis[Symbol.for("pi.handoff.provider")]`）：
  `capability(ctx)` 决定「能不能交」，`submit(ctx,{kind:"renew"|"auto",…})` 决定「收不收、怎么交」。
  没装交接包 ⇒ `no-provider`，本包**不会**假装交棒成功。
- 审计变化：不再有 `renew-handoff` / `renew-handoff-done` / `renew-handoff-unconfirmed` /
  `renew-handoff-failed` / `handoff-pending-lost` / `handoff-dispatch-failed` / `renew-cancelled*`；
  改为触发面的 `handoff-submitted` / `handoff-refused`（带 `kindWanted`/`reason`）/ `handoff-auto-submitted` /
  `handoff-skip`（带 provider 的 `reason`）/ `renew-requested` / `renew-refused`。
  换手成败的账在 `<agentDir>/state/agent-handoff/audit.log`（`dispatch`/`refuse`/`swapped`）。
- 删两个 env：`PI_AUTO_HANDOFF_CONFIRM_MS`（换手确认窗）与 `PI_AUTO_HANDOFF_PENDING_MS`（pending 兜底）——
  两者都随实现搬进交接包（后者改为 `PI_AGENT_HANDOFF_PENDING_MS`）。
- 到线自动交接被拒收时**不在本包重试**（旧实现会叫醒重试一次）：退化成「交接线」提醒，由 agent 自己决定。

**为什么**：2026-12-10 早上 hub（`--mode rpc`）会话里 `auto_switch handoff` 返回「已接受」，settle 时
`/handoff-new` 以 `reason=not-tui` 拒收 ⇒ 空转两轮。根因是「实现散在触发器里，只能靠命令表猜能力、
靠轮询猜结果」。审查与迁移计划见仓库内的交接解耦审计（不随包发布）。

**新增测试**：到线自动交接必须委派 `submit(kind:"auto")`；provider 拒收 ⇒ 只提醒一次不重试；
provider 不可用 ⇒ 显式交棒当轮失败且不动等待件；没装 provider ⇒ `no-provider` 且给收口路径；
交棒收下后清场 + `renew-requested`。
**小补（同日，hub 接线后）**：`submit` 的拒收结果会带上交接实现的 `retryable`（hub 的 `old_busy` / 5xx）；
`auto_switch handoff` 命中时在错误文案里提示「错开 1–2 s 再交一次」，不自动重试（避免与 hub 的 abort 时序打架）。

## 2.2.3 — 2026-12-10

**Fixed（P0 类：静默失败）**

- **非 TUI 会话（rpc/print/json）里交棒不再「假成功」**：2026-12-10 早上由外部启动器（hub，`--mode rpc`）
  拉起的一个下游 Flutter 项目会话里 `auto_switch({action:"handoff"})` 回「已接受 · 交棒给新会话」，settle 时
  `/handoff-new` 以 `reason=not-tui` 拒收 ⇒ 会话原地空转、5 分钟后照常 idle 轻推，只能人工 `off`。
  根因是两处派发点只查「`/handoff-new` 命令在不在」，没查宿主模式。
  - 判据抽成 `src/policy/handoff-channel.ts`（`handoffChannel(ctx.mode)`），两处共用一份说辞；
  - `switch.ts`（显式交棒）：rpc/print/json 下**当轮直接失败**，文案给出收口路径（brief 写进项目 +
    `auto_switch off`，由 TUI 会话接手），并落审计 `renew-refused reason=not-tui mode=<mode>`；
    不再置 pending、不动计时器/未投递唤醒；
  - `settle.ts`（到线自动交接）：到线但通道不可用 ⇒ 审计 `handoff-skip reason=not-tui mode=<mode>`，
    **只提醒一次**（叫醒 agent 写 brief 收工），之后再超线只落 `repeat:true` + `armIdle`，
    不再走「派发 → 15 s `renew-handoff-unconfirmed` → 叫醒重试 → 再拒收」那两轮空跑。
- 背景：`pi-hub` / pi-web 拉起的会话永远是 `pi --mode rpc`（`pi-hub/src/pi-args.mjs`），所以开机/自动化
  会话目前**没有**交棒通道；这条链路要能自动交接，得由 hub 侧提供「建新会话 + 投 kickoff」的入口
  （本包不做拉起会话，见 README 的边界段）。

**用例**：rpc 下显式交棒同步失败（含 `renew-refused` 审计、不派命令、不动等待件、`auto_timer` 仍在）；
rpc 下 `PI_AUTO_HANDOFF=auto` 到线只提醒一次、不派 `/handoff-new`、第二轮 `repeat:true` 且 idle 仍被排程。

## 2.2.2 — 2026-12-09

**Changed**

- **审计里的绝对路径按 `$HOME` → `~` 归约**（`src/kit/paths.ts:audit()`）：`cwd` / `command` / `log` 这类字段带的是
  绝对路径，贴日志到 issue 或公开面时不该带本机家目录。带 `$HOME` 前缀的字符串递归归约，非 HOME 路径原样。补 1 条用例。

**文档（行为不变）**

- 启动面不再写另一个项目的部署细节（会话清单文件名 / systemd 定时器路径）→ 改成「由启动方自行配置」；
  `PI_HUB_BOOT=1` 与 `.pi/boot/*` 的口径保留（那是消费方契约）。
- 注释里的本机实测数（名册快照计数、第三方超时实测量级）只留结论，不再带具体数。

## 2.2.1 — 2026-12-09

- **只改文案（无行为变化）**：`auto_bg` 的工具 `description` 补上超时保底口径（缺省 6 h、`timeout:"12h"`
  或 `PI_AUTO_BG_TIMEOUT_MS`、到点 SIGTERM/SIGKILL 进程组 + 超时结单），并写明 `run` 可带 `timeout`。
  2.2.0 的行为已生效，这里只是让「工具描述」本身也能看出保底（此前只有 `promptGuidelines` 与 README 写了）。

## 2.2.0 — 2026-12-09

- **`auto_bg` 加超时保底（P0 类：写漏 `timeout -k` 的命令会把会话永久挂住）**：`auto_bg` 的唤醒只来自
  「命令结束（rc 落盘）」，agent 写错命令（没有自带 `timeout -k`、卡在等待输入 / 死循环）时这个会话就永远醒不过来。
  现在每条后台命令都有一条超时线：`auto_bg({action:"run", timeout:"12h"})` 显式指定，缺省取
  `PI_AUTO_BG_TIMEOUT_MS`（**默认 6 h**，空/非法/≤0 回落默认——保底不能被关掉）。到点仍未落 rc ⇒
  `SIGTERM` 整个进程组（宽限 10 s 仍在则 `SIGKILL`，宽限计时器 `unref` 且回调不碰 ctx）+
  按「超时结单」唤醒（带命令、超时分钟数与日志尾）+ 审计 `bg-timeout`，条目即时移除（否则每轮轮询都会再叫一次）；
  宽限后补刀另落 `bg-timeout-kill`。`list`/`tail` 的读数改成「running（超时线 HH:MMZ，剩 N 分钟）」，
  起命令的回执也写明超时线。旧索引条目（没有 `deadlineAt`）按 `startedAt + 默认值` 补算，不会因为缺字段被当场误杀。
  用例 108 → 111（过线必杀必叫醒 / 未过线不误杀 + 旧条目补算 / `bgTimeoutMs` env 口径）。

## 2.1.4 — 2026-12-09

- 文档与注释去本机痕迹（行为不变）：README/CHANGELOG/代码注释不再出现本机检出路径与私有项目名；`idle.ts` 的网关断流文案改为「先确认模型网关是否整池不可用」（原来点名本机网关 CLI）；README 装载段改为 `pi install npm:pi-auto-unattended` + 本地检出写绝对路径。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（此前指向私有开发仓，npm 页面上的链接对读者是 404）。
- 依赖 pin：`pi-plugin-kit` 0.2.1。

## 2.1.3 — 2026-12-09

- **修「残留定时器把 pi 进程带崩」**（现场：`pi exiting due to uncaughtException: This extension ctx is stale after
  session replacement or reload`，栈顶是 `settle.ts` 的 `Timeout` 回调读 `ctx.cwd`）。宿主把「会话已换/扩展已 reload
  之后仍访问旧 `ctx`」当致命错误，而定时器天然会跨 `newSession` / `/reload` 残留一 tick：
  ① `session_shutdown` 现在撤掉**全部**会话级句柄（idle / nudge / pending 兜底 / 换手轮询 / settle 兜底；
  此前只撤 idle 与 nudge）；② 所有定时器回调过 `guard()`（任何异常只落一条 `stale-ctx-skip` 审计，不往上抛）；
  ③ `touch()` 读 `ctx.cwd`/`sessionId` 失败时回落到状态文件里的值，写盘仍然正确、不把死 ctx 存进 `ctxRef`。
  新增 3 条用例：`guard` 吞错落审计、换手轮询不跨会话、stale ctx 端到端（夹具新增 `staleCtx` +
  `makeStale()`：之后访问 `ctx.cwd/ui/sessionManager` 直接抛，与真实宿主同形；把 pending 兜底里的 `guard` 摘掉
  这条用例会红——阴性控制已跑）。

- **修 CI 偶发红：换手确认轮询跨会话残留**。`watchHandoff` 的 150 ms 轮询走 `kit.every()`（只 `unref`、不会自己停），
  上一版把「没换手也要重新武装」加进去之后，`session_shutdown` 之后残留的那一 tick 会把 `touch(idle-wait)` 写进
  **同一进程的下一个会话**（测试里是下一个用例的 agentDir）⇒ CI 上 `phase` 偶发从 `handoff` 变成 `idle-wait`。
  现在句柄存 `rt.watchTimer`、`session_shutdown` 撤掉，并加代际守卫（句柄被替换/已撤 ⇒ 该 tick 直接返回）。
  新增用例「上一轮残留的轮询不会污染下一个会话」。

## 2.1.1 — 2026-12-09

- 第 7 轮审计整改（pi-auto 侧 14 条）。**条目已按日期标注在下方 2.1.0 段的「2026-12-09」补记里**：发布 2.1.1 时
  漏开本版本段（只见 2.1.0 的补记），此处补登版本号，避免「npm 上 2.1.1 没有变更记录」。摘要：
  boot 陈旧 INBOX 不再连带吞 `pointers`；pending 兜底句柄 + 代际号；aborted settle 观测 + 30s 兜底重排；
  auto 派发失败退回 idle；重试支重新武装 / 重试耗尽查 `keepAlive`；死 pid 的 `timers/*.json.bad` 回收；
  `bg` 死索引 prune + `bg-lost` 审计；`last-handoff.json` 读侧记 `renew-handoff-done`；
  `once`/`DEFAULT_LOG_MAX_BYTES` 改从 `pi-plugin-kit` 取。

## 2.1.0 — 2026-12-09

> 校正（第 7 轮审计 A1-F8，2026-12-09 补记）：本段还包含**发布面收窄** —— `pi-auto-unattended/contract`
> 从 13 条 `export *` 改成 12 条**显式名单**：实导 113 → 48（删掉 65 个内部名）。这是 published 子路径的 breaking
> 变化，发布时没写进本段；已核消费方（本仓 `test/**`、`pi-mailbox/bin/contract-check.mjs`、跨仓 `pi-hub`）
> **0 处 import 删名**。

- **配合审计 P2 收口（w1，2026-12-09）**：① `pendingHandoff` 悬挂兜底 —— 新增 `PI_AUTO_HANDOFF_PENDING_MS`
  （默认 60 000，空串/非法/<=0 回落默认）：pending 置位后超时 ⇒ 审计 `handoff-pending-lost` + 清 pending +
  若 `keepAlive` 仍真则 `touch(idle-wait)` + `armIdle`（此前 host 只走 beforeSettle 时 pending 永挂、
  `clearIdle()` 后零排程）；② `watchHandoff` 的裸 `setInterval` 改走 `kit/schedule.every()/cancel()`（unref 语义不变），
  交接审计日志路径不再硬编码 HOME，改 `path.join(agentDir(), "state", "agent-handoff", "audit.log")`
  （`PI_CODING_AGENT_DIR` 生效，用户可见文案与代码同一来源）；③ `readTimers()` 的坏 JSON 不再静默 `[]`：
  挪成 `<pid>.json.bad` + 审计 `timers-corrupt`（挪走而非原地留，避免每次读重复告警）；④ boot 新增
  `BOOT_INBOX_STALE_MS = 24h` 年龄闸：认领前 stat INBOX `mtimeMs`，超龄 ⇒ 归档进 `boot-consumed/` +
  `skip("inbox-stale")`；inject 回的 rename 回滚块**删除**（生产装配的 `inject` 是 waker 入队、拿不到投递结果，
  回滚在生产不可达；认领件留状态根可人工找回，口径「宁可少发不可重发」）；⑤ `policy/reminder.ts` 删掉
  `reminders` 注册表 / `evaluateReminders` / `ReminderDriver`（`evaluateNight` / `evaluateHandoff` /
  `reminderInput` 保留，两个 driver 调用点各自直接调）；⑥ `bootConsumedRoot` 的 slug 加 8 位短哈希
  （`/work/proj` 与 `/work_proj` 不再共用认领目录，确定性且仍可读）；⑦ `dropWaiting(cwd)` 只撤
  `cwd === 传入值` 的计时器 —— 无 cwd 的 TUI `/timer` 不再被 `auto_switch off` 连带撤。
  新增 8 条用例（含 keepAlive=false / 1h 新 INBOX / 非法 env 三条阴性对照），全包 85 → 93。

- **配合审计 P2 收口（w2 连带，2026-12-09）**：`kit/wake.ts` 的 `mergeWakes()` 改调 `pi-plugin-kit` 的
  `mergeBatch()`（与 pi-mailbox 同一份批合并规则，消掉「两份活实现 + 零对拍」）；行为由既有用例守，语义不变。

- **配合审计 P1 修复（w1，2026-12-09）**：① 换手确认窗默认 3s → **15s**（必须大于第三方 session-switch 的
  `promptTimeoutMs=5000`，`PI_AUTO_HANDOFF_CONFIRM_MS` 仍可覆盖）；② aborted 撤回交棒后若 `keepAlive=true`
  重新 `touch(idle-wait)` + `armIdle` 并审计 `renew-cancelled-rearmed`（此前清 pending 直接 return ⇒ 零排程死状态）；
  ③ bg 轮询在 `rc` 缺失时查 `pidAlive`：命令在写 rc 前被杀 ⇒ 按「命令消失」结单（`wake` + `bg-lost` 审计，
  含 id/pid/日志尾），不再永挂 running；④ 新增 `pruneDeadSessionStates()`，`session_start` 在 `bg.prune()` 后扫
  `session-<pid>.json` 删死进程（`procStart` 不符/pid 不在），跳过本进程与坏 JSON，审计 `state-prune`。
  新增 4 条用例（含 keepAlive=false 阴性对照），`npm test -w pi-auto` 85/85、`gate.sh --lane w1` rc=0。

- **交棒「派发 ≠ 换手」：派发后回读状态文件确认 sessionId 真的变了**（2026-12-09）。此前 `afterSettled` 记完
  `renew-handoff` 就清掉 `pendingHandoff` 且不再排 idle ⇒ 只要 `/handoff-new` 被拒收/取消（5 条拒收 + 3 种取消），
  会话就既不交棒、也不会再被叫醒，静默停着（2026-12-08T14:47Z / 2026-12-09T01:22Z 两次实测）。
  现在 `watchHandoff()` 在窗口内（`PI_AUTO_HANDOFF_CONFIRM_MS`，默认 3000ms）轮询 `<pid>.json` 的 `sessionId`：
  变了 ⇒ `renew-handoff-done`；没变 ⇒ `renew-handoff-unconfirmed` + `ui.notify` + 叫醒本会话**重试一次**
  （pi-agent-handoff 失败会回滚去抖/同会话窗，所以立刻重试是允许的），再失败退回 `armIdle`（幂等、当天有界）。
  新增 2 条用例（换手成功 / 没换手→重试→退回 idle）。

- **新增 `units/boot` 开机简报（2026-12-08）**：hub 开机会话（子进程带 `PI_HUB_BOOT=1`）在**本进程第一次**
  `session_start` 时，把 `.pi/boot/INBOX.md`（一次性指令）与 `.pi/boot/pointers`（`path` / `path:N`）拼一条首轮消息
  投进本会话。消费采用「**认领优先**」：同步 `rename` CAS → fire-and-forget 注入 → 仅同步抛回滚（宿主
  `sendUserMessage` 返回 void，异步失败只 emitError，「投成功再删」不可实现）。已认领件落
  `<agentDir>/state/auto/boot-consumed/<cwd>/`，**不写项目内**（不污染 `git status`），不建账本（rename 即 CAS）。
- **边界写进 README**：只做「拉起之后那一句」；不判断该不该拉起（归 `pi-hub boot`）、不改 hub 配置、
  不解析项目文档文法（不猜 `AGENTS.md`、不解析 `TASKS §7`，要指什么就自己在 `pointers` 里写）、
  无 boot 位一律不注入（老 hub 只留一条 `skip reason=no-boot-flag` 审计）。
- **门禁 14 条（新增 `test/boot-brief.test.mjs`）**：策略层 6 条（`parseBootPointers` 拒绝对路径/`..`/`path:0`、
  `headLines` 不多占行、空内容 ⇒ `null`）+ G1 阴性控制（空 INBOX/指针全读不到 ⇒ 不投）、G2 越权
  （无 boot 位/普通终端/`reason≠startup`）、G3 单次消费（INBOX 认领后再开不投；指针每次重读）、
  G4 回滚与认领竞争（注入同步抛 ⇒ 原件放回；`existsSync` 后被抢走 ⇒ `claimed-by-other` 不重投）、
  装配面（走 waker 投递、content 正确）。**变异自证**：把两道闸短路 + 把 `rename` 换成 `copyFile` ⇒ 4 FAIL（不是恒绿）。
  全包 65 → 79 条，`npm test` 绿；`tsc --noEmit` 绿。

- **收口重复实现（2026-12-07 审计 P2）**：`timers/<pid>.json` 与 `bg/<pid>.json` 的 tmp+rename 改调
  `pi-plugin-kit.writeJsonAtomic`（原子写只剩 kit 一份，tmp 名带 pid）；两个 `pruneDead*` 的 pid 判活改调
  `kit.pidAlive`（`ESRCH` 才算死，`EPERM`/`EACCES` 与无 `/proc` 的平台按活）。`src` 里已无 `renameSync`
  与 `process.kill(pid, 0)`。
- **`/auto on` 与 `auto_switch({action:"on"})` 行为统一**：命令分支原先只置位 `keepAlive`、不调
  `wakeIdleNow` ⇒ 人敲 `/auto on` 以为会话已经在跑下一轮、实际零事件。现在两条入口同一路径，通知文案也
  写明走的是「已叫醒」还是「只置位」。补用例：`/auto on|off` 的 TUI 分支（空闲叫醒 / 回合中只置位 /
  off 不唤醒）、`rearmAfterStart` 的 `new|fork` 各一例、索引落盘不留 `.tmp`（61 → 65）。
- **发布面（2026-12-08 发布前收口，不 bump 版本）**：`repository`/`bugs`/`homepage` 指向 monorepo `xiaquwan1001/pi-plugins`（`directory` = 本目录）；`files` 白名单复核——`test/`、`.pi/` 内部计划、本机绝对路径、截图外泄项都不在 tarball 内；仓库根新增 `scripts/prepublish-scan.mjs`，按真实 `npm pack --dry-run --json` 清单扫隐私模式（本包 0 违规）。
- **修复「`auto_switch on` + `reload_runtime` 之后零事件」**：`armIdle` 原先只在 settle 里调，
  而 `reload_runtime` 是 `terminate: true`（本轮回合已结束）⇒ 没有 settle ⇒ 永不排 idle。现在
  `session_start` 收尾调新的 `rearmAfterStart`（`src/units/session/start.ts`）：开关关着只审计
  `skip reason=off-after-start`；还有计时器/后台命令则只审计 `timer-wait`（口径同 settle）；否则
  `armIdle` 并审计 `idle-rearm-after-start`（带 `reason`）。另外 `auto_switch({action:"on"})` 在
  **空闲**会话里直接接一轮（`wake` kind=idle、`deliverAs=steer`），回合中则只置位，工具返回文本
  写明走的是哪一支。`rearmAfterStart` 只对 `reload|new|resume|fork` 生效：`reason=startup`（人刚开的
  空会话）只审计 `skip reason=startup-rearm-skip` 不排程，否则空会话闲置 5 分钟就会被 steer 一条消息。
  新增 `test/auto-wake.test.mjs`（6 条），测试 54 → 61。
- 文档（2026-12-08 审计 §2.3）：`README.md` 写明**启动面 = `pi-hub boot`**（外部项目 `pi-hub`，按
  `boot-sessions.json` 开会话；本包只驱动自己所在会话），`registry.tsv` 同步一句。行为未变。
- 内部：工具函数（agent 目录 / JSON 原子写 / 日志轮转 / `/proc` starttime 等）改由 `pi-plugin-kit` 提供（行为不变）。
- **错误轻推按错误类型分档（2026-12-07）**：新增纯函数层 `src/policy/error-class.ts`
  （`classifyError` / `lastAssistantError` / `gatewayNudgeDelayMs` / `errorNudgeMode` / `nudgeDelay`）。
  连接类（`litellm.APIConnectionError`、断流、5xx/429）首推降到 **3s** 并换专门话术
  （工具调用未执行 ⇒ 直接重发上一步，别重新规划）；额度/预算类（`out of budget` / `insufficient_quota`）
  **不再推**；其它沿用 15s→5m。audit 增加 `errorClass`，`nudge-skip` 增加 `quota` / `mode-off` 两个理由。
  新增开关 `PI_ERROR_NUDGE=auto|always|off`（`always` = 人工会话也推，此前错误轻推被 keepAlive 隐式绑死）
  与 `PI_ERROR_NUDGE_GATEWAY_DELAY_MS`。扩展侧用 `agent_end` 记录 `lastError`。
- **修复：`PI_AUTO_NUDGE_DELAY_MS` 未设置时被当成 0**（`Number("") === 0`）—— 本机 audit 里一串
  `nudge-scheduled delayMs:0` 就是这个坑：错误轻推一直是「立刻推」，`NUDGE_DELAYS` 的 15s→5m 退避表
  从未生效。现在未设置/空串一律回落退避表。测试 47 → 54。


- **条件提醒判据层（不做「服务」层）**：新增 `src/policy/reminder.ts`，把「夜间收尾」与「交接线」两条提醒的
  判据/文案/审计口径收在一处（`evaluateNight` / `evaluateHandoff` + `reminders` 注册表 + `evaluateReminders(driver, input)`）。
  **没有统一驱动器，也不合并工具面**：两类条件的可求值时机不同（夜间是自持时钟，交接线只有 settle 事件里
  拿得到 `ctx.getContextUsage()`），所以 driver 仍分开——`units/night.ts` 收成纯 clock driver，`settle.ts`
  只凑事实/选通道/回写 `patch`。交接的 `auto` 分支（拼 brief 派 `/handoff-new`）按设计留在 settle：
  它本质是换会话且要两阶段状态。`nightMinute` / `nextNightAt` / `nightText` 随判据搬到 policy（`contract.ts` 加导出）。
  测试 43 → 47：driver 过滤、夜间「同一晚只响一次」、交接「到线/升级/冷却/重新武装/读数缺失」、手开会话只 notify 一次。

- **句柄层 `src/kit/schedule.ts`**：`once` / `every` / `cancel` / `unref` —— timer / idle / nudge / night / bg
  五种触发源的判据与状态不合并，只把「挂句柄 + 一律 `unref()` + 取消」收成一处；
  `as unknown as { unref? }` 的 cast 从 7 处降到 1 处。

- **修复：自唤醒必须带 `deliverAs`（2026-12-07 实踩）** —— pi 在 streaming 时收到不带 `streamingBehavior`
  的消息会抛 `Agent is already processing...`。`createWaker` 现在把 `deliverAs` 作为必填参数一路传到
  `pi.sendUserMessage(text, { deliverAs })`（timer/bg/idle 用 `steer`，交接用 `followUp`）。
  此前不带它的那次调用会让 **timer / bg 完成唤醒被静默吞掉**（看起来像「提醒没生效」）。
  仓级 gate 的 S9 对全仓扩展机检「`sendUserMessage(` 必带 `deliverAs`」。

- **bg 孤儿自清（§3.1）**：`session_start` 新增 `bg.prune()` —— 索引 `bg/<pid>.json` 里 `pid ≤ 1` 的脏条目与
  `pid` 已经不存在的条目直接删掉（命令被 kill / 重启后永远没人写 rc，留一行 `running` 只会让人误以为还有活在跑）；
  对应的 `bg/<id>/` 目录不立即删（out.log / rc 是现场），超过 1 天且没有任何索引引用才清（`DEAD_JOB_DIR_AGE_MS`）。
  清掉时记一条 `bg-prune` 审计。
- **audit.log 轮转（§3.3）**：`src/kit/paths.ts` 的 `audit()` 超过 2 MiB 先 `rename` 成 `audit.log.1` 再追加，
  与 pi-mailbox 的 `logLine` 同式、但不 import 它（「不装 pi-mailbox 也能用」是 pi-auto 的卖点）。
- `repository` 补 `directory: "pi-auto"`（url 已是 monorepo https 形式）并补 `exports`（`.` → 扩展入口、
  `./contract` → `src/contract.ts`）。
- 测试 40 → 42：bg 孤儿条目/目录清理、audit.log 轮转（含「没超阈值不轮转」阴性对照）。

## 2.0.0 — 2026-12-08（已发布）

**单元化 + 自唤醒改走 pi API（不再写文件信箱）。** src 2903 → 约 2000 行，入口 2 → 1，死码/重复段清掉。

- **投递**：新增 `src/kit/wake.ts`（`createWaker`）—— 自唤醒用 `pi.sendUserMessage` 直投，50ms 合并窗口
  （`PI_AUTO_WAKE_MS`），`dedupeKey` 队列内替换，`deliverAs` 保守口径（任一条 followUp ⇒ 整批 followUp）。
  删除 `core/mailbox.ts`（`enqueueMailbox` / `purgeAutoMailbox` / `mailboxRoot`）：1.0 没装 pi-mailbox 时
  所有计时器/idle 唤醒会静默丢失，而 package.json 从没声明它。跨进程投递仍归 pi-mailbox（不再是写方，
  `contract.md` 写方 5→3、读侧 `from:"pi-auto"` 分支降级为旧版兼容）。
- **结构**：单包多单元，依赖方向机检 —— `kit/`（纯 Node）← `policy/`（纯策略）← `units/{session,timer,bg,night}`
  ← `extensions/pi-auto.ts`（唯一装配点）。单元之间零 import：等待件计数/清场/交棒命令判据/底栏段一律由入口
  注入 port，删掉 `session/handoff.ts → jobs/*` 与 `jobs/runtime.ts → core/mailbox` 两条反向依赖。
  新增 `src/contract.ts` 作为公共出口（原 `src/state.ts` 的角色）。
- **复用 pi API**：`pi.getCommands()` 判 `/handoff-new` 是否可用（不再正则扫 settings.json）；
  `ctx.getContextUsage()` / `ctx.isIdle()` / `ctx.sessionManager` / `ctx.ui` 原样沿用；
  唯一入口让 `inChildProcess()` 与 `session_start` 只广播一次。
- **语义修正**：删掉 `boot` 会话标记（`PI_AUTO_SESSION_ID` 等自 1.0 起没有设置者，导致 `auto_switch handoff`
  在所有真实会话里都降级成「手开会话」）：显式 `handoff` 任何会话都允许，`PI_AUTO_HANDOFF=auto` 只看命令表。
  删首装 `config.json`（默认 on + `PI_AUTO_DEFAULT_ON=0`）。
- **死码清理**：`continuationText` / `handoffContinuationText` / `resolveDir` / `slugFor` / `slug` / `boot` 字段、
  `renewBrief` 与 `mechanicalBrief` 各抄一份的 git 事实采集（合并为 `repoFacts()`）、`timer-wait` 时读 jobs 的
  重复判断、`isBootSession`。
- **测试**：33 → 40 个用例（投递合并/去重/清场、交接 auto 与缺命令降级、计时器同批 dedupe、结构分层不变量）。
  跨仓 `contract-check` 从 11 pass / 6 fail（C6/C7/C8/C16/C17 全是 1.0 删除后的陈旧引用）修到 17 pass / 0 fail：
  C6 改「state/timers/bg 同根」、C7「不再当信箱写方」、C8「单元分层」、C17「无 tmux/守护进程残留」。

## 1.0.0 — 2026-12-07

**精简到「会话内」：删掉服务侧（约 3800 行 bash/脚本）与 tmux 进程托管。**

- 删除：`pi-auto` CLI、`pi-auto-daemon`、`lib.sh`、`agent-wrapper.sh`、`ansi-strip`、
  `systemd/pi-auto.service`、`scripts/`、6 个兼容 shim（`pi-ctl`/`pi-ops`/`pi-orch`/`pi-run`/`run.sh`/`nudge.sh`）、
  `projects.conf`、`prompt.md`、`SCOPE.md`、`ARCHIVED.md`。
- 删除工具：`auto_schedule`（跨天到点开工 → 改用 systemd timer + `mailbox-send`，见 `docs/schedules.md`）、
  `auto_today`（跨项目今日补充随 daemon 一起消失）。
- 删除语义：`retired/` 收工标记与「服务当天不再拉起这个目录」、plan.json 的 projects/today/schedules、
  守护进程体检与首装 `svc!` 提醒、日志轮转/清理、拉起互斥锁。
- 保留并重组：`src/core`（路径/状态/审计/配置/信箱）、`src/session`（switch/idle/handoff/night/text）、
  `src/jobs`（timer/bg）。两个扩展入口：`extensions/pi-auto-session.ts`、`extensions/pi-auto-jobs.ts`。
- 新增：夜间提醒改为**会话内**到点计时器（默认 23:30，`PI_AUTO_NIGHT_REMIND` 可关；只在会话活着时发）。
- 测试：删掉 bash 门禁与 bash↔TS parity 门禁；node 用例重写为 33 个（开关/轻推/交接/计时器/后台命令/信箱/夜间）。

## 0.12.1 — 2026-12-07

- **按天口径统一（消跨午夜偶发误判）**：`lib.sh` 新增 `pi_today()`（`PI_AUTO_TODAY` 优先、格式不对回落
  `date +%F`），日切/预约/收工/夜间提醒/日志轮转 marker 全部改走它；`test/lib.test.sh` 注入固定日期。
  **`PI_AUTO_TODAY` 仅供测试，生产勿导出**（TS 侧仍走 `localDate`，两边注入值不同会判不同日）。
- **`pi_cleanup()` 一次 jq 取全量**（`input_filename`）+ 坏 JSON 逐件兜底，不再每件 spawn 一个 jq；
  `test/lib.test.sh` 补 live / dead-fresh / dead-old / 缺 pid / 坏 JSON 五态用例。
- **修 `pi_launch_lock_acquire` 的 stderr 永久静默**：`exec 9>"$f" 2>/dev/null`（不带命令 ⇒ 重定向落在当前
  shell）把整个进程 stderr 接到 `/dev/null`，锁之后的 `fail()`/报错全部看不到、只剩 rc=1；改为
  `{ exec 9>"$f"; } 2>/dev/null` 限定作用域。
- 日志轮转的「活动日」仍取系统日期（比的是文件 mtime），只有 marker 走 `pi_today`。


## 0.12.0 — 2026-12-06

- **换会话不再抹掉会话状态**：`/new`、交接换会话、`/reload` 只 reload 扩展实例（pid 与 cwd 不变），
  模块级状态随之重建 ⇒ 原来 `session_start` 直接 touch，把 `renewDone`/`renewCount`/15s 去抖与 10min 冷却/
  idle 当天预算/交接线进度一律写成默认值（892 个 `session-<pid>.json` 无一含 `renewCount`）。
  现在先 `readState(process.pid)` 回灌（同 pid + 同 cwd + 进程身份闸：状态里的 `procStart` 与本进程
  相同才回灌，用于拦「死会话状态留 1 天 + pid 复用」；旧版没写 `procStart` 时回落 10 分钟的
  `REHYDRATE_MAX_AGE_MS` 兜底闸——所以闲置 >10 分钟后真 `/new` 仍会回灌），保留跨会话累计的账，只重置
  `rounds/outcome/phase/lastNudgeAt/idleDueAt/contextPercentMax/startedAt/sessionId`；audit 记 `resumed`。
  **口径**：`keepAlive` 只在状态文件还在时被回灌——真 `off` 会在 `session_shutdown` 删状态文件，
  所以换会话后 `keepAlive` 由 `initialKeepAlive()` 重算（默认 on）。
- **daemon 的「已递过」标记不再被扩展写盘抹掉**：`renewFallbackAt`/`renewNudgeAt`/`renewNudgeFailAt`
  的 owner 是 `lib.sh`，`touch()` 写盘前从 `readState(process.pid)` 合并回来，否则每次 touch 整份重写
  都会清掉它们（「只递一次」只在 nudge 被彻底忽略时成立）。写盘口径收敛成 `Runtime.saveState()`：
  `touch()` 与 `src/session/idle.ts` 的五个写盘点（arm/clear/reset/fire）全走它，不再有绕过合并的
  `writeState()`。
- **交棒「活着但停滞」兜底**：`pi_renew_match` 新增 stall 支（`phase=renew` + 当天 + pid 活着但 `updatedAt`
  停住 ≥ `PI_AUTO_RENEW_STALL_MIN`，默认 10 分钟、`0` 关）⇒ `sync` 经 `pi_renew_stall_nudge` 用 pi-mailbox
  递一条「交棒没发生，重试 handoff 或 off」（长命令/大构建可忽略），`renewNudgeAt` 只做一次；
  nudge 投递失败记 `renewNudgeFailAt` 做退避（一个 stall 窗口内不重试，不再每 tick 刷 ALERT）；
  pid 已死的兜底 brief 行为不变。
- **长工具调用不再被误判为「交棒停滞」**：`tool_execution_start` 也刷新一次活动写盘（只改 `updatedAt`，
  `keepAlive`/`rounds`/`phase`/`handoffStage` 一律不动），所以 `phase=renew` 之后跑一条 >10 分钟的大构建/
  长命令时，daemon 的 stall 判据（默认 10 分钟）看到的是「最近还有活动」而不是「状态停住了」。判据本身
  不变，仍是「最后一次活动写盘距今」；纯静默的长命令（中途无任何工具开始）仍会命中。
  **节流（本批）**：这次刷新走新的 `Runtime.touchActivity()`，距上次活动刷新 < `PI_AUTO_ACTIVITY_TOUCH_MS`
  （默认 30 s，env 可覆盖；`0` 关节流）就整次跳过——不 `readState` 合并、不整份写盘、不 `paintStatus`。
  工具密集的会话（上千次调用）原来会以上千次整份重写放大；stall 判据是 10 分钟粒度，30 s 一跳足够新鲜。
  节流状态放在 `createRuntime` 的闭包里，不进 `AutoState`（它不是会话状态，不该多一个需要合并的键）。
- **daemon tick 的会话扫描从「逐件 spawn」降到「一次遍历」**：`pi_renew_pending` / `pi_renew_mark` /
  `pi_renew_stall_nudge` 先用一个 `grep -l -z` 把「含本目录 + `phase":"renew"`」的候选收进变量，再只对
  候选跑 jq。判据（`pi_renew_match`）一字未动，命中集与改前逐字相同（差分对拍 + `lib.test.sh` + C17）。

## 0.11.6 — 2026-12-06

- **后台命令取消不再误杀进程**：`auto_bg` 的 cancel 只对 `pid > 1` 的条目发信号——启动拿不到 pid 时写的是
  `-1`，而 `process.kill(-pid)` 在 pid 为 -1 时等于杀 init、为 0 时等于杀自己的进程组。`readJobs()` 同时丢弃
  pid 非数字/≤1 的脏条目，脏记录不再进后续轮询。
- **npm 包不再带 `test/`**：`files` 去掉 `test`，`npm pack` 41 文件 / 463 KB → 37 文件 / 345 KB，不再把
  `test/schedule.test.sh` 发给使用者；本地 `npm test` / `npm run test:shell` 不变。

## 0.11.5 — 2026-12-06

主题：**精简 + 把已知问题收掉**（不是新功能）。三处 unit / 四个耦合点 / 一个竞态。

- **拉起竞态**：`ensure_one` 只有 TOCTOU —— daemon tick 与人工 `pi-auto sync` 同时判「没有活会话」时
  双拉起（撞名那次 rc!=0 报 ALERT；`respawn-pane -k` 甚至会杀掉刚起的新 pane）。现在按目录拿
  `flock`（固定 fd 9，`state/pi-auto/.locks/launch-<slug>.lock`），拿到锁**再查一次**活会话；
  `pi_tmux_up` 起 tmux 时用 `9>&-` 不把锁 fd 交给常驻的 tmux server（否则拉起方暴毙 ⇒ 锁被永久占住，
  之后静默不再拉起）。`ensure_one` 拆成「闸门（快路径）」+ `ensure_one_launch`（锁内实际拉起）。
- **自监控**：unit 加 `WatchdogSec=300` + `NotifyAccess=all`，daemon 启动 `systemd-notify --ready`、
  每 tick 发 `WATCHDOG=1`（不在 systemd 下时静默跳过）。tick 循环卡死不再"看起来还活着"。
- **启动风暴熔断**：`StartLimitIntervalSec=300` + `StartLimitBurst=5`。缺 jq 时 `pi_require_jq` 的非 0
  退出原来会每 30s 无限重启，现在 5 次内进 `failed`。
- **systemd 目录精简（4 → 1 个模板）**：删 `pi-auto-trim-logs.{service,timer}`（日志轮转并进 daemon：
  `pi_trim_logs_daily` 每天一次，marker `state/pi-auto/.trim-<日期>`）与 `pi-<项目>-morning.{service,timer}`
  （2026-12-05 一次性件，早已跑完）。`pi-auto service install` 会顺手 `disable --now` 并删掉这四个旧 unit。
  轮转实现从 `scripts/trim-logs.sh` 收进 `lib.sh:pi_trim_logs`（脚本变成 6 行手动入口），npm 包也多发了 `scripts/`。
- **写死的耦合点改成可通过环境变量覆盖**：
  `PI_AUTO_GATEWAY_UNIT`（默认 `litellm-proxy.service`；空/`off` = unit 不写 `After/Wants`），
  `PI_AUTO_DAEMON_UNIT`（底栏体检/首访提醒的 unit 名），`PI_AUTO_MAILBOX_SEND`（`mailbox-send` 路径）。
- **文档纠错**：README 说"本机实际加载 npm 包"已过时——本机 `settings.json` 指向本仓、service `ExecStart`
  也指向本仓，改完即生效；残留的 `node_modules/pi-auto-unattended@0.9.4` 已从本机移除。
  一次性定时任务改写「第一选择是内置 `schedule once`」，不再教人装 systemd timer。
- **内部重构（行为零变更，2026-12-06 第二批）**：`src/state.ts` 按语义拆到 `src/contract/*`（8 模块 + 26 行 barrel，
  导出面 85→85 逐字不变）；工具体外移 `src/session/{switch,schedule,today,timer,bg,idle,handoff}.ts`，
  `extensions/pi-auto.ts` 1601→123 行（只剩 `createRuntime` + 5 register + 5 钩子装配）。parity 门新增
  「注册名集合逐字+顺序」与「入口 re-export 不得丢符号」两条断言。
- 门禁：`test/lib.test.sh` 增四组（同目录锁互斥/释放重拿/不串目录；轮转跨天截断+快照+当日不动+daily marker；
  unit 模板 `@GATEWAY_UNIT@` 占位/看门狗/熔断/无写死网关；退役模板已删），`test/pi-auto.test.mjs` 增 `daemonUnit`。

## 0.11.4 — 2026-12-06

主题：**预约的时间语义**（「有时候莫名其妙就唤起了」）。两处都是判据太宽，不是调度器坏。

- **迟到窗口**（`PI_AUTO_SCHED_SLACK_MIN`，默认 90 分钟）：`pi_plan_sched_due` 不再只看「现在 >= 时点」，
  迟到超过窗口的改由新的 `pi_plan_sched_overdue` 收走 → `pi_plan_sched_mark_missed` 落 `missedAt`
  + `alerts.log` 记一条，不拉起会话。once 同时 `enabled:false`（条目与 prompt 保留，list 显示「错过」），
  recurring 只记 `lastFiredDay`。此前：机器 22:00 开机也会立刻跑 07:40 的晨间任务；once 错过的条目
  会在几天后的某次开机突然炸出来。
- **重新 on 会重新起算**：`schedule on <id>` / `auto_schedule on` 清掉 `missedAt`；已过去的一次性条目
  把 `at/atEpoch` 重置为当前（否则一开就又触发「错过」）。
- **投递件带时间语义**：新增纯函数 `pi_plan_sched_prefix`（`lib.sh`），触发时投递的是
  `【pi-auto 预约】<此刻> 触发：<每天 07:40 | 2026-12-06 07:40> 的预约（准点|晚到 N 分钟，mode）。以下是这次预约要干的活：`
  ＋原任务正文。之前被拉起的会话只看到一句无头无尾的任务，不知道自己是被预约叫醒的。
- `pi-auto sync -n` 多打一段「错过了」（仅非空时），`pi-auto schedule list` / `auto_schedule list`
  用「错过」区分「人手动 off」。
- 门禁：`test/lib.test.sh` 增迟到窗口/错过/重新起算/前缀四组；`test/schedule.test.sh` 增 4b/4c
  （窗口内晚到要投递且消费、超窗口不投递并标错过）；`test/parity.test.mjs` 对拍 TS 与 lib.sh 的
  默认窗口值（防两边漂移）。
- **缺 `jq` 不再静默空转**：`lib.sh` 新增 `pi_require_jq`，`pi-auto` 的子命令分发与 `pi-auto-daemon`
  启动时预检；缺 jq 则落 `alerts.log` + 非 0 退出（与缺 `tmux` 同口径）。此前 `pi_plan_has` 在无 jq 时
  返回 false、所有 `pi_plan_*` 静默返回空，守护进程看起来正常跑、实际什么都不做。`test/lib.test.sh`
  增一格（有 jq 通过 / 缺 jq 非 0 且落 alerts）。
- 新增 `.github/workflows/ci.yml`（apt 装 jq/tmux + unit + shell 两套门禁）。

## 0.11.3 — 2026-12-05

- **投递时机跟 pi-mailbox 对齐**：`MailboxEnqueueOpts` 新增 `deliverAs`（`"steer"` | `"followUp"`），
  仅在显式传入时写进信箱载荷（不传就不落字段，保持老载荷形状；读方默认是 `steer` = 下一个窗口就插）。
  `handoff` 类继续写 `followUp`：交接要等这一轮干完，不能半途插进来让人物扔下手上的活去写 brief。
  其余类别（timer / bg-done / nudge / idle）不写字段，跟读方默认走。
- 背景：pi-mailbox 0.4.0 把默认从 `followUp` 改成 `steer` —— 后台命令结束的通知不再排在一整轮长活后面。

## 0.11.2 — 2026-12-05

主题：**接口/契约整改（2026-12-05 插件接口审计 P1）**——三处静默错位改成单一真源 + 响亮失败。

- 状态根单一真源（AUDIT §1.2）：`src/state.ts:autoRoot()` 改为 `PI_AUTO_AGENT_STATE || <agentDir>/state/auto`，
  与 `lib.sh:PI_AUTO_AGENT_STATE` 同名同义。`PI_AUTO_STATE_DIR` 只留给 CLI 运行态/日志根
  （`pi_state_file`/`sid.*`/`.locks`/`night`/`logs`），不再参与 plan/session/timers。
  此前设了它会分裂成两个状态根：`auto_schedule` 写的预约 daemon 看不到、`pi-auto timer set` 投不到插件、
  扩展写的 `session-<pid>.json` daemon 扫不到（keepAlive/retired/工单指纹判据全部失效）。
- 信箱根跟随读方（AUDIT §1.1，D1）：`enqueueMailbox()` 与 `auto_switch off` 清场都走 `mailboxRoot()` ——
  `PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX`（**只读别名**，两个都认，只认一个就会
  「设了没人读、消息落进没人看的目录」）> 默认 `~/.pi/agent/mailbox` 不变；空串按未设，`~/x` 展开成 `<home>/x`
  （与 `bin/mailbox-send` 的 `expanduser` 逐字相同）。
  仍不 import `pi-mailbox`（单向依赖）。新配置一律写 `PI_MAILBOX_DIR`，否则读方收不到（表现为「发了没反应」）。
- plan.json 前向兼容（AUDIT §1.3，D3）：`readPlan` 读 `version > 2` 的 plan 只读视图、`version` 原样保留；
  `updatePlan` 对 `version > 2` **拒写**（错误文案含升级指引，原文件零改动）；写回改为 `{...raw, ...mutated}`，
  本版本不认识的**顶层键原样保留**，`version` 不再被静默改写成 2。
- 回归：`test/parity.test.mjs` 加两格 ——（A）同一 env（含 `PI_AUTO_STATE_DIR` 已设）下 bash 的
  `$PI_AUTO_PLAN_FILE`/`$PI_AUTO_AGENT_STATE/timers/req/<pid>`/`session-<pid>.json` 与 TS 的
  `planFile()`/`timersReqDir(pid)`/`statePath(pid)` 逐字一致；（B）`version:3` + 未知顶层键的 plan 被拒写、
  原文件字节不变。`test/pi-auto.test.mjs` 加两格 `mailboxRoot()`：三组 env 名逐个生效 / `PI_MAILBOX_DIR` 胜 /
  空串退默认 / `PI_CODING_AGENT_DIR` 不改根，以及与 `bin/mailbox-send` 的 `mailbox_root()` 六组逐字对拍
  （含 `~/mbox` 展开）。
  总用例 57 → 61。
- 测试隔离：`createHost()` 先清掉宿主注入的 `PI_SUBAGENT_*`/`PI_ASYNC_NATIVE_RUNNER`
  （扩展在子代理进程里按设计不注册），否则在编排宿主里跑 `npm test` 会整片误红；子进程判据本身仍有专测。

## 0.11.1 (2026-12-05)

主题：**同源逻辑加对拍门 + 一个真 bug**（2026-12-05 插件质量审计 P2）。

- 新增 `test/parity.test.mjs`：bash（`lib.sh`）与 TS（`extensions/pi-auto.ts`）的「同口径」实现逐字对拍 ——
  `pi_slug_for ↔ slugFor`、`pi_job_fingerprint ↔ jobFingerprint`、`pi_plan_today_hash ↔ todayHash`。
  此前只有注释在保证一致（两边各改一半不会有任何提示）。
- 对拍立刻抓到一个真 bug：`pi_plan_today_hash` 用 `pi_plan_hash "$(printf '%s\n%s' prompt dir)"`，
  命令替换会剥掉结尾换行 ⇒ 作用域为空（广播）时 bash 算 `sha1(prompt)`、TS 算 `sha1(prompt+"\n")`，
  tick 每次重算都判脏、把 `deliveredTo` 重置 ⇒ **同一份广播今日补充被反复投递**。改为直接管道给 `sha1sum`。
- 结构：2720 行单文件拆成 `src/state.ts`（文件契约 + 纯函数，1226 行）与 `extensions/pi-auto.ts`
  （钩子/工具/状态机，1589 行）；入口 `export *` 保证测试与外部 import 路径不变。
- `SCOPE.md` 不再写死行号锚点（改成函数名），并修正「v0.8.2 / 1769 行」的过期自称。

## 0.11.0 (2026-12-05)

主题：**会话完成 ≠ 项目完成**——给「这一批干完了、项目还有不依赖人的活」一个正经出口。

- 新入口 `auto_switch({action:"handoff", done, todo?, human?})`：
  - 语义 = **本会话按完成语义收工 + 交棒**：keepAlive 保持 on、**不写 retire**（目录当晚仍可拉起），
    本轮 settle 时由插件派 `/handoff-new <brief>`（复用 0.9.x 的 auto 交接通道，不重造 swap 逻辑）。
  - brief 由 `renewBrief()` 按事实拼：`已完成（不要重做）` + `今天早先批次（跨会话累计）` +
    `项目剩余（先核实它还在）` + `卡人的项（不要再试）` + AGENTS/TODO/PLAN 指针 + git log/status，
    末尾写清「第一件事核实剩余；已无活就 off，不要再交棒」。
  - 交棒前**顺手清场**（撤本会话计时器、扣未投递的 pi-auto 件），新会话自己重排。
- 降级（一律退化成正常 `off` + retire，并 audit `renew-degraded`）：手开会话（换窗口得人决定）、
  `pi-agent-handoff` 未装、`PI_AUTO_RENEW_MAX=0`、设了正数上限且当天用尽、距上次交棒 < 60s（`PI_AUTO_RENEW_MIN_GAP_MS`）。
  派发失败也退化（不能把目录留在「on 但没人在跑」）。
- 上限默认 **不限制**（`PI_AUTO_RENEW_MAX` 默认 `-1`；`0` = 关掉自动交棒；`N>0` = 每天 N 次）。
- **daemon 兜底**（`lib.sh: pi_renew_pending` / `pi_renew_mark` + `pi-auto ensure_one`）：
  会话宣布交棒后、`/handoff-new` 发出前进程就没了（kill/崩溃/重启）时，下一个 tick 拉起同一目录，
  并把状态里的最小事实（上一批已完成清单 + 单一出处指针 + 「先核实剩余」口径）拼成 brief 作为首条 prompt；
  只对 `phase=renew` + pid 已死 + 今天 + 托管会话触发，注入一次后打 `renewFallbackAt` 不再重复。
- 与上下文交接线的关系：那条是**被迫交接**（35% 到线），这条是**批次完成交接**，两条通道共用
  `pendingHandoff` 派发点（`agent_settled`），brief 形态不同。
- 交棒意图被 Esc（`aborted`）打断 ⇒ 撤回这次交棒（audit `renew-cancelled`），不拿被中断的意图去换会话。
- 回归：`node --test` 52 条（新增 renewBrief 内容 / 交棒不 retire 且 settle 派 handoff / 四种降级 / aborted 撤回 四条）。

## 0.10.0 (2026-12-05)

主题：**一次工作只叫一次**（2026-12-05 两个仓各复现一遍「过期计时器重复叫醒」）。

- 新：`auto_timer set` **默认替换同 cwd 的待响计时器**（audit `timer-superseded`），要并存传 `stack: true`。
  旧行为是 append：一轮里每个 checkpoint 都再排一条，旧条目没人撤 ⇒ 长跑项目一轮积了 6 条、dueAt 挤在
  15 分钟内，同一件收口活被叫 4 次。外部入口（TUI `/timer`、CLI `pi-auto timer set`）同样守这条。
- 新：`auto_switch off` **顺手清场**——撤掉本会话所有待响计时器、扣下 `inbox/<pid>/` 里未投递的 pi-auto 消息
  （audit `off-cleared`，工具返回里报数量）。旧 off 只关 keepAlive：已经 fired 的消息早已躺进信箱，
  off 之后照旧把会话叫起来（19:11 实测：`cancel all` 只能撤 1 条，另外 5 条已在信箱里）。
- 新：计时器消息带 `cwd` / `kind: "timer"` / `dedupeKey: timer:<cwd>`，保鲜期 `TIMER_STALE_MS`（默认 20 min）：
  到点后 20 分钟还没被投递就当过期指令扣下，不再醒来重做。轻推/idle/交接消息只带 `cwd`/`kind`（不设 dedupeKey，
  次数本身有界，重复由 pi-mailbox 投递时合成一条）。
- 配套：pi-mailbox 0.2.0 同批到达的 pi-auto 消息合成一条只起一轮，并按 `dedupeKey` 去重。
- 回归：`node --test` 48 条（新增 同 cwd 替换 / stack 并存 / 跨 cwd 不互撤 / 计时器消息字段与保鲜期 / off 清场 五条）。

## 0.9.4 (2026-12-05)

- 修：**用户主动中断（Esc）不再被轻推回去**。旧逻辑 `agent_settled.aborted` 也 `scheduleNudge`，
  于是「按 Esc 停 → 15s 后被 mailbox 轻推继续推进 → 再按 Esc → 30s 后又一条」形成推-停循环
  （实测连续两次 abort 换来两条「上一轮被中断（第 N 次）」）。现在 `aborted` 一律不推（audit `nudge-skip`），
  并作废已排着的错误轻推（audit `nudge-cancelled`）、清零退避计数；`PI_AUTO_NUDGE_ON_ABORT=1` 可恢复旧行为。
- 修：错误轻推**有上限**（`PI_AUTO_NUDGE_MAX`，默认 3，0=关；用尽 audit `nudge-exhausted`，`completed` 轮重置）。
  旧逻辑退避到 5m 后固定 5m 无限推，「推一轮 → 又错 → 再推」可以永不收口。
- 回归：`node --test` 45 条（新增 aborted 不推 / aborted 取消已排轻推 / 轻推上限三条）。

## 0.9.3 (2026-12-05)

- **首装默认开**：以前手开会话初始 `keepAlive=false`（底栏 `auto off`），装完插件还得手动 `/auto on`。
  现在首次运行写 `state/auto/config.json`（`defaultOn=true`）⇒ 之后每个会话默认 `auto on`；
  `PI_AUTO_DEFAULT_ON=0`（或把 `defaultOn` 改成 `false`）管回 off；托管会话（`PI_AUTO_SESSION_ID` 等）恒开。
- **守护进程首提醒**：首装那次会话额外体检 `pi-auto.service`（`systemctl --user is-enabled/is-active`）。
  没安装/没启用/没在跑 ⇒ 提醒一次（附 `pi-auto service install` 修复命令），`daemonRemindedAt` 落盘后**不再提醒**；
  底栏常驻 `auto on svc!`，`/auto status` 也带一句。
- 离线自测：`PI_AUTO_DAEMON_STATE=ok|missing` 造两种体检结果，`PI_AUTO_SKIP_DAEMON_CHECK=1` 完全跳过。
- 回归：`node --test` 43 条（新增首装默认开、首提醒只发一次、`probeDaemon`/`firstRunNotice` 纯函数）。

## 0.9.2 (2026-12-05)

- 修：`/reload` 不再拆掉本会话的计时器。旧判据是「只有 `reason=new` 保留」，`reload` 落到
  `writeTimers([])` 分支 ⇒ 一次 reload 把排着的 `auto_timer` 全清空（实测 14:54 排的唤醒被 14:58 的 reload 吃掉）。
  现在只有 `quit`（进程真退出）才清；`reload`/`new`/`resume`/`fork` 都保留，新实例在 `session_start` 从磁盘重新 arm。

## 0.9.1 (2026-12-05)

- 底栏状态段带出「在等什么」：`auto on #12 tm2@15:06 bg1`（开关 + 本轮计数 + 排着的计时器数/最早到点 +
  后台命令数）。计时器/后台命令的增删、到点、完成都会刷新 `ctx.ui.setStatus`，不用另开 `/timer list` 看。
- 回归：`node --test` 40 条（新增底栏断言：set 后有 `tm1@HH:MM`、cancel 后消失、`bg1` 同理）。

## 0.9.0 (2026-12-05)

**口径变更：不做 loop。** 依据是用户当天给的 5 项能力清单（见 `SCOPE.md`）：idle 超时 nudge / 计时器三入口 /
次日预约 / 上下文阈值提醒交接 / 夜间提醒收盘；明确不要「消息刚结束就唤醒」的续轮。

- `agent_before_settle` 不再返回 `continue: true`（去掉无轮次上限的续轮）。`auto_switch on` 的语义收窄为
  「允许本会话被 idle 轻推唤醒」；`off` 仍是唯一收工信号（retired + 工单指纹不变）。
- 新增 **idle 轻推**：settle 后排一个 watchdog，到点经 pi-mailbox 推一条；`PI_AUTO_IDLE_NUDGE`（默认 5m）、
  `PI_AUTO_IDLE_NUDGE_MAX`（默认 3/天，间隔 ×3 退避：5m/15m/45m，用尽即闭嘴 audit `idle-exhausted`）。
  有 `auto_timer`/`auto_bg` 在等 ⇒ 不排（`timer-wait`）；交接提醒优先；计时器到点/后台命令结束/人重新 on 会把当天预算归零。
- 交接提醒改走 mailbox（`handoff-nudge`），不再为了「让模型有机会交接」注入一轮；`PI_AUTO_HANDOFF=auto` 保持原样。
- 新增 **TUI `/timer`**：`/timer 25m 备注` / `/timer list` / `/timer cancel <id|all>`。
- 新增 **CLI `pi-auto timer`**：`set/list/cancel [-C 目录]`。人侧不写 `timers/<pid>.json`（插件独占），
  只往 `timers/req/<pid>/` 丢请求文件，插件每 `PI_AUTO_TIMER_POLL_MS`（默认 3s）合并；无锁、不抢写。
  CLI 通过 `session-<pid>.json` 找该目录活着的会话 pid。
- 新增 **夜间收盘提醒**（daemon 侧 `pi_night_remind`）：`PI_AUTO_NIGHT_REMIND`（默认 `23:30`，空/`0`/off 关），
  到点给「enabled + 今天未 retired + 有活会话」的目录发一条 mailbox 提醒；marker 每目录每天一次；
  **不写 retired、不杀会话、不替 agent 落盘**（与 pi 原生会话存储不冲突）。
- 修 bug：`PI_AUTO_HANDOFF_COOLDOWN_MS` 未设置时 `Number("") === 0` ⇒ 默认冷却实际为 0（文档写的是 10 分钟）。
  现在未设置/非法值回落到 10 分钟，并有回归测试。
- `parseAfter` 支持 `ms/毫秒`（测试与排障用）。
- 测试：34 → 40 条（不 loop / idle 阶梯与用尽 / 有等待件不叠推 / 重置预算 / `/timer` 三动作 /
  CLI 请求文件合并与取消 / 冷却默认值）；`test/lib.test.sh` 新增 `pi_parse_after`、`pi_timer_*`、`pi_night_remind`
  （关、已收工记 marker、无会话不记）。`npm run validate` 全绿；e2e 侧只跑单测与 shell 门禁。

## 0.8.2 (2026-12-05)

- 修噪音：会话自己 `off` 之后（当天已有 `retired`），手开会话分支不再弹「上下文 ≥ 阈值，该交接」的
  `handoff-notify`（e2e 实测在收工瞬间弹了一句）。回归 33 → 34 条。
- 真会话 e2e（`PI_AUTO_HANDOFF_AT=1`，`env` 前缀传参）：audit 依次
  `session-start → continue → handoff-remind(percent 1.5324, stage 2) → off → session-end(reason=new) → session-start`，
  新会话接 kickoff 后立刻 off，无乒乓。

## 0.8.1 (2026-12-05)

- 交接**冷却**：10 分钟内不重复发交接指令（`PI_AUTO_HANDOFF_COOLDOWN_MS` 可覆盖，0 = 关）。
  防的是「阈值配得比新会话基线还低」时的乒乓（交接出来的新会话一 settle 又超线 ⇒ 无限换会话）；
  冷却期内按普通续轮走，audit `handoff-cooldown`。`handoffCoolingDown` 纯函数 + 4 条断言。
- 网络闸门（同日的另一个项目交付，见那边仓）：`tools/net-guard.py` 批前 `--check` + 批中 `--watch`。

## 0.8.0 (2026-12-05)

- 修语义偏差（用户 2026-12-05）：「off = 服务今天不会再拉起本目录」把 agent 的开关说成了**目录**级，
  而它实际关的是**本会话**。现在：
  - `retired/<slug>.json` 记 `scope:"session"` + `sessionId` + `pid` + `boot` + `promptHash`，
    文案改为「本会话已收工：不再续轮。服务今天不再为这份需求拉起本目录（改 `projects[].prompt`、
    写今日补充、预约到点或 `pi-auto on` 才会重新拉起）」。
  - 新增工单指纹 `jobFingerprint` = `sha1(projects[].prompt + "\n" + 作用域内 today.prompt)`（TS 与
    `lib.sh:pi_job_fingerprint` 同口径、两边各自有测试）：**指纹变了 ⇒ 当天的收工标记作废**
    （`pi_retired_today` 返回「未收工」），服务可以重新拉起 —— 这样「agent 关掉自己」不会把目录整天锁死。
  - legacy 标记（没有 `promptHash` 的旧文件）按已收工处理，升级不会把旧标记当成新活。
- 回归：`node --test` 31 → 32 条、`test/lib.test.sh` 新增 4 条（指纹一致/legacy/需求变更/今日补充变更）。

## 0.7.0 (2026-12-05)

- 新增**交接线**（用户口径：全天候 agent = 一个 agent 做完本轮把活交给下一轮）：`agent_before_settle`
  时用 `ctx.getContextUsage()` 读真实百分比（与 footer/`context_usage` 同一个数），到线（默认 **35%**，
  `PI_AUTO_HANDOFF_AT` 可改）且本轮 idle：
  - **无人值守会话（keepAlive）**：把「续轮草稿」换成「交接草稿」——本会话只写 brief 并
    `session_handoff`，交接后新会话接着干（上下文回到 ~0）。提醒过一次还没交接 ⇒ 升级口径（本会话只做交接）；
    百分比回落到「阈值 −5」以下自动重新武装（压缩后不再骚扰），audit `handoff-remind` / `handoff-rearm`。
  - **手开会话**：只 `ui.notify` 提一句（不注入消息、不触发新一轮），同一条线只提一次，audit `handoff-notify`。
  - **`PI_AUTO_HANDOFF=auto`（opt-in）**：插件按仓内可核实事实自己拼 mechanical brief（AGENTS/TODO/PLAN 指针 +
    `git log --oneline -5` + `git status --short` 前 20 行 + 推进口径），settle 后直接派 `/handoff-new`，
    不需要模型再跑一轮；`handoff-auto` / `handoff-auto-pending`。检测到 settings 里没有 pi-agent-handoff ⇒
    自动退回提醒口径（不派不存在的命令）。
- 计时器跟着**进程**走：`/new`、交接（`session_shutdown.reason=new`）不再丢计时器，只有真退出才清；
  启动时清掉持有者 pid 已死的孤儿计时器文件（audit `timer-prune`）。
- 回归：`node --test` 23 → 31 条全 pass（判据纯函数、两档文案、到线换草稿/升级/重新武装、
  手开会话只 notify、auto 模式派 `/handoff-new` 且 brief 含仓内事实、未装 handoff 退回 remind、
  交接不丢计时器 + 孤儿清理）。
- 实测（remind 口径，真会话）：`/tmp` e2e 会话在闸门触发后交出 brief → 新会话接 kickoff → 立刻 `auto_switch off`，
  audit 依次 `session-start → continue → session-end(reason=new) → session-start`，无死循环。

## 0.6.0 (2026-12-05)

- 新增工具 **`auto_timer`**：会话内自主预约「到点唤醒」。`auto_timer({after:"25m", note:"…"})` 调完
  直接结束本轮，到点由 pi-mailbox 递一条消息把会话叫起来；等待期间不烧 token、不占工具位。
  落 `state/auto/timers/<pid>.json`，支持 `list` / `cancel`；`agent_before_settle` 在有计时器时
  **不再空转续轮**（audit `timer-wait`），到点 audit `timer-fired`。上限 7 天，跨天开工退回 `auto_schedule`。
- 新增工具 **`auto_bg`**：跑一条长命令并在**命令真的结束**时唤醒（不是按时长赌）。进程 `detached`
  脱离会话、输出进 `state/auto/bg/<id>/out.log`、子 shell 包一层保证 `exit N`/`set -e` 也拿得到 rc；
  会话内 5 s 轮询 rc（`PI_AUTO_BG_POLL_MS` 可调），落盘即经 pi-mailbox 带 rc + 日志尾叫醒
  （audit `bg-done`）；`list` / `tail` / `cancel`（杀进程组）。
- 动机（实测数字）：2026-12-05 07:40 的一次真机批会话 113 min 里 110 min 是 `bash sleep 1500`，
  一次 abort 整轮作废（0 收口）。`auto_switch` 的 `promptGuidelines` 相应改写：长等待不再建议轮内 `sleep`。
- 回归：`parseAfter` / set-list-cancel / 有计时器时 settle 不续轮 / 到点 mailbox / 重启后过期计时器立刻叫 /
  `auto_bg` 完成带 rc=3 与日志尾且不重复叫醒 / cancel 真杀进程组；`node --test` 17 → 23 条全 pass。

## 0.5.0 (2026-12-05)

- 新增工具 **`auto_today`**：agent 写今日补充（`today.prompt`）的唯一通道，作用域**默认 = 会话 cwd**
  （每个会话天然隔离）。跨项目写 / 广播 / 覆盖别人当天的补充 **第一次只拦截并警告**（不落盘），
  用同样参数第二次调用才生效（10 分钟内，按 `作用域+全文` 绑定）。
- `checkTodayWrite` 纯函数 + `todayHash`（与 lib.sh `pi_plan_today_hash` 同口径，互测）；
  写成功后按 CLI 语义清作用域内 enabled 的 `retired/`、重置 `deliveredTo`。
- 回归：`项目内直写 / 跨项目两次 / 广播两次 / 改字重新确认 / 覆盖拦截 / clear 两次`；
  阴性对照（把守卫短路成放行）⇒ 2 条测试红。

## 0.4.1 (2026-12-05)

- 修 bug：`plan.json` 的 `today.prompt` 原先是全局字段，**单个项目的一次性简报会被当成全员补充
  投进所有 enabled 会话**（2026-12-05 07:40 一次跑批简报被投到了三个无关项目）。新增 `today.dir`
  作用域：空 = 广播，非空 = 只投给该目录；
  `hash` 覆盖 prompt+dir，改作用域同样触发重投。
- CLI 硬线：`pi-auto plan today` 必须显式给 `-C <目录>` 或 `--all`，缺了打印用法并退出 2
  （不再默认广播）；`plan list` / `status` / `sync -n` 都会显示作用域。
- 项目侧的 `morning.sh` 改为 `plan today -C "$REPO"`；回归测试覆盖
  「作用域外拿不到 / 改作用域重投 / 广播可用」。
- 服务单元 `KillMode=mixed → process`：tmux server 是 daemon 的子进程（同一 cgroup），mixed 在
  `systemctl --user restart` 时会把整个 cgroup KILL，连正在跑批的会话一起杀掉（2026-12-05 09:33 实证）。
  改成 process 只杀主进程；实测重启后 pane/pi pid 不变、批进程照跑。

## 0.4.0 (2026-12-05)

- 新增 agent 入口 **`auto_schedule`**（工具）：`mode:"once"` 触发一次后 prompt 自动清理，
  `mode:"recurring"` 每天到点触发且 prompt 不改就不变；`when` 自带宽松解析
  （`明天 07:40` / `明早七点` / `2026-12-06 07:40` / `07:40` / `+90m` / `每天 07:40`）。
- `plan.json` v2：新增 `schedules[]`（`at`/`atEpoch`/`time`/`firedAt`/`lastFiredDay`）、
  `projects[].until|oneoff|schedRevive`；一次性/长期 prompt 生命周期硬区分。
- 并发：CLI 与扩展共用 `<plan>.lockdir`（mkdir 原子 + pid 判活），写入临时文件 + rename。
- CLI：`pi-auto schedule list|once|daily|rm|on|off`、`pi-auto service status|install|uninstall|log`；
  `sync` 先处理到点预约；`PI_AUTO_DRY_LAUNCH=1` 干跑。
- 打包：npm 包 `pi-auto-unattended`（bin `pi-auto` / `pi-auto-daemon`，systemd 模板 `systemd/pi-auto.service`）；
  npm 安装时日志落 `$XDG_STATE_HOME/pi-auto/logs`，不再写进 node_modules。

## 0.3.0 (2026-12-04)

- 收敛为三件事：`pi-auto.service`（`pi-auto-daemon`）、会话内插件 `extensions/pi-auto.ts`、唯一 CLI `pi-auto`。
- 夜间收尾/watchdog/wrapup/nightly 全部退役；`retired/<slug>.json` 当天有效。

## 0.2.0

- `plan.json` 项目清单 + 当日补充（`today.prompt` 跨天清空、`hash` 变更重投）。
- 中断/上游错误改走 pi-mailbox 轻推（15s→30s→1m→2m→5m，有界退避）。
