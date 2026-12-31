# Auto 模型策略

Pi 1.12 会话计数与交接提醒，默认匹配 `gpt-6.3-astra`、`gpt-6.2-sol` 和 `custom.ustc-pool/deepseek-flash`。**Auto 的本地守卫默认全部关闭**。`/astra-guard` 显示守卫开关和活跃分支状态；不探测上游，不把 user 角色当作真人反馈。

## Astra / Sol 上游要求原文

> This session has reached its limit of 100 assistant turns. Tool use can add turns. Start a new session to continue. This request is not scored. Earlier records keep their own verdicts.

Astra / Sol 的上游限制是单会话 **100 轮**，不是 100 次工具调用。本地用活跃分支的助手消息数保守估计：一次助手响应带多个并行或嵌套工具仍只算一轮。失败、重试、分支切换等可能导致读数与上游不同。输入上下文上限 250K；只允许文本输入，不读图，不做自动或手动会话压缩。插件按[本地计量](#结算与预算)预警；需要查看读数时，模型用 `context_usage`，用户用 `/context`（由 `pi-context-readout` 提供）。

## 按模型通知

| 当前模型 | 交接预警（先到者） | 停止自动续轮 | 续做草稿上限 | 延迟轻推 |
|---|---|---|---|---|
| `gpt-6.3-astra`、`gpt-6.2-sol` | 助手 92 轮或 210,000 tokens | 100 轮 | 3 | 无 |
| `custom.ustc-pool/deepseek-flash` | 助手 240 轮或 850,000 tokens | 256 轮 | 6 | 仅主入口且开关打开 |

本机模型目录将 USTC DeepSeek Flash 声明为 1M 上下文、`maxTokens` 386k。后者是输出参数，不是上下文或轮次上限。表中 Flash 的数字是本地保守提醒和自动续轮预算，不是上游承诺。当前模型决定阈值，分支计数不会因换模型而清零。裸 `deepseek-flash` 或其他提供方的同名模型不命中内置档案，走[通用 Auto](../README.md#通用-loop未命中模型策略时)。

- **空闲提醒**：只有 `agent_settled` 确认正常结束后才排一次。首次等 15 分钟，再次正常结算后等 30 分钟；退避表末档 60 分钟仅在提高上限后用到。每会话最多 2 次，同一状态根、工作目录和模型档案每个本地日合计最多 3 次。每日计数写入 `<autoRoot>/idle-budget/`，跨进程共用；同进程重载保留会话计数，不恢复定时器。没有独立轮询，不跨进程唤醒。用量未知、已到预警线、等待任务、已有交接或续轮草稿时不排。
- **网关错误**：宿主结束原生重试后，仅 `gateway` 类错误可在 5 秒后轻推。每条错误链最多排 2 次；累计观察到 6 次失败调用（含原生重试）后不再排，不改变宿主的重试次数。额度耗尽、普通错误、摘要失败、取消、明确拒绝或已知部分输出不推。固定文案不附原始错误，要求先核查结果，不代为重放工具。
- **不抢已有工作**：排程和到点时都核对当前模型、会话、开关、空闲状态、计时器、后台任务、等待回执、消息队列和交接。人工输入、关闭 Auto、切模型、切分支、重载或退出取消待响提醒。仅策略入口、子进程及 print/json 不排轻推。两类预算独立，不叠加通用 loop 和通用错误轻推。可在 `audit.log` 查看 `idle-armed`、`idle-cancelled`、`idle-nudge` 和 `nudge-*`。

## 安装与边界

加载 `pi-auto-unattended` 主入口即可。模型策略与 [astra-quality 技能](../skills/astra-quality/SKILL.md) 随 Auto 发布。计数与交接提醒无需打开 `/auto on`。独立包 `pi-astra-guard` 已退役，旧配置请移除它。主入口、子进程及 `./model-policy` 子路径共用同一默认值。两入口同载只注册一次，子路径不加载通用 Auto 运行时。

**默认行为**：不做输入、历史正文、工具参数、结果或请求的内容检查，不读取本机凭据做匹配，不隔离媒体，不回填输入，不阻止工具或取消导航、分叉、压缩，不挂子代理必载守卫。仅将 `toolResult.nestedCalls` 本地审计字段从最终请求副本剥离，原始记录不变。保留计数、交接提醒、有界续做和对提供方错误的观察。通常只打断失败当轮；明确的会话停用另见[终因与恢复](#终因与恢复)。不重放工具，不阻止原会话后续显式输入。网关、宿主和其他插件仍按各自的规则执行；不要把凭据放进输入或工具输出。

### 哪些状态会保留

- **切分支**：按活跃路径重新统计，重建交接、任务和终因。已知子任务的迟到回执仍记在发起路径。未入历史的工具预检、输入来源队列、待观察请求和提醒标记不带到新叶；返回原叶也不补算未落盘的预检。导航不会撤销已执行的工具，也不代替宿主清理消息队列。
- **重载或换会话**：释放可选的子扩展注册，清掉内存中的来源、请求、分支标记和守卫缓存，再从当前会话的活跃路径恢复可验证的记录。仅在内存中标记的 `confirmed` 不替代交接审计。
- **切换模型**：不清分支历史或已提交的交接。空闲切换时丢弃旧请求目标和待配对输入；运行中切换不改变本轮已识别的实际目标，工具及结算仍按本轮处理。新一轮或新请求不继承上一次的响应、流事件与待确认终因。

### 仅脱敏工具结果中的 URL

在启动 Pi 的进程设置 `PI_AUTO_REDACT_TOOL_URLS=1`，在 `/astra-guard` 核对“工具 URL 脱敏开”。只对受控目标生效。默认关闭；完整守卫与 `redactSecrets` 同开时也启用，不因重复启用而重复提示。禁用模型策略则两者都不生效。单独开启不加载本机凭据、不修改用户输入或工具参数、不拦导航、不删媒体。

- 仅识别 URL 的 authority 中密码分隔符在用户信息终止符前的结构，允许空字段、复合协议、百分号编码及转义斜杠。整条链接替换为 `[REDACTED:URL_USERINFO]`。不按域名、测试目录或长度豁免。不是通用密钥检查：用户名、孤立片段、截断后缺分隔符的串、查询参数和任意编码不保证识别。
- 最外层 `tool_result` 同步处理正文、`details` 和 `structuredContent`，相邻文本块可跨块识别。按出现位置计数，同值在三个字段各出现一次计 3。保留调用 ID 和错误状态；无法可靠检查时隔离结果并标错，工具可能已执行。提示只给规则、数量和操作说明，不能用占位符做精确编辑。嵌套调用只把原值交给本地调用者，完整守卫原有检查仍生效。
- 对跳过结果钩子的预检错误，在 `message_end` 补防；旧结果在 `context_with_system` 里只改发送副本，保留系统补丁，不回写历史。流式更新、预检的执行结束事件、本地审计、源文件、临时文件、其他插件和独立请求可能仍有原文。**助手调用本身可包含编辑内容，丢掉工具结果并不会丢掉参数。** 仅完整守卫启用凭据检查时，才另对工具参数、摘要来源和实际 payload 使用 URL 规则；不替代网关。

### 可选的本地守卫

只有在启动 Pi 的进程中显式设置 `PI_AUTO_MODEL_GUARDS=1` 才启用以下检查；旧配置、模型名单、`PI_ASTRA_GUARD_ENABLE=1` 和 `/auto on` 均不会自动打开守卫。未设置或其他值一律关闭。

- 模型规则可写 `provider/id`，也可只写 `id`。本分支有受控历史时仍提示计数和压缩；从受控模型切出时只提示，不调用 `setModel` 切回；**当前**输入、工具、上下文与 payload 准入不由历史激活。按当前模型 `input` 能力识别结构化图片、音频、文件等，缺失时按文本；payload 显式模型优先。Pi 在该钩子不提供物理路由的独立 provider，虚拟模型、别名和按候选变化的能力仍需网关核对。其它模型的合法图片不改动。
- 默认沿用本机已知值的内存精确匹配，并检查明确结构、字段名、嵌套值等（高置信结构需值内出现数字或 `. _ + / =` 等符号，纯连字符缩写/slug 只作低置信候选）；低置信候选只提示，不因讨论凭据、媒体名称或测试目录断言风险或豁免。模式不是完备的凭据检测器。不要主动读取、打印或粘贴凭据，不保证修改宿主自己的输入历史、日志或旧会话。
- `input` 遇高置信风险或不兼容附件返回 `handled`。仅交互 TUI 空编辑器尝试回填安全文字；不承诺恢复附件、RPC 或排队草稿，不自动发送。`tool_call` 命中危险参数时拒绝该调用，不回显参数。仅在本地预检出现的风险（例如嵌套调用、其它钩子临时加的参数）不终止父会话，也不连带拒绝安全同级调用；若危险参数也在已持久化的助手调用中，仍阻断分支。`tool_result` 统一处理 read、codemode 和其它工具，隔离不兼容媒体和风险片段，保留安全文字与调用 ID，同时处理 `details` 和 `structuredContent`。隔离不代表做过视觉分析，也不撤销工具已发生的副作用。
- `context` / `context_with_system` 在每次请求前检查投影副本，包括历史、摘要、系统和工具声明；`custom_message` 的 `details`/`display`/`customType` 等不发往模型的插件元数据（以及普通 `custom` 条目）不参与检查；`toolResult` 顶层 `nestedCalls` 是 Pi 本地审计记录：不当作请求正文，`context_with_system` 从最终请求副本移除，原件保留用于计数、摘要风险与恢复边界核查。正文、`details`、`structuredContent` 和助手参数中的同名字段不豁免。`before_provider_request` 再检查完整实际 payload（包括任何重新引入的审计记录）。高风险请求尝试 `ctx.abort()`、隔离凭据副本并停止守卫后续动作；不通过删媒体来代发。上述钩子返回值只做替换，抛错也不是取消。其它扩展、强制系统覆盖、provider 内置重试、cache warming 或独立 SDK 调用都可能不经过同一链路。**需要可靠出站拒绝时，必须在实际路由启用并验证 pool-gate 顶层 `credentialGuard: true` 与各 `upstreams[].inputModalities`（例如 `["text"]`）**。不要从插件通知推断上游请求数。

## 交接后在哪个会话继续

8.1.6 起，本地流程判断只提示，不代替工具和宿主验权。旧会话还能收到输入，不说明仍由它负责。`/astra-guard` 查看当前分支：

| 观察到的状态 | 怎么处理 |
|---|---|
| `requested`（草稿） | 还没有提交证据。先查工具结果和交接记录，不能据此宣称已派发。 |
| `refused`（工具报错） | 只有工具明确未派发且给出纠错字段时，才按提示修正后单独重试一次。其他错误先查交接审计与接管会话，不重复派发。新 user 清掉旧草稿或拒收状态，同一分支不自动再发交接草稿。 |
| `submitted`（工具返回成功） | 只说明交接请求已受理。核对 `<agentDir>/state/agent-handoff/audit.log` 的 `swapped`：旧 `sessionId` 对应 `replacementSessionId`，或 `fromSessionId` 对应新 `sessionId`。只有 `dispatch`、后续 `refuse` 或查不到换手记录时，先核对实际会话和派发结果，不猜测、不并行写入。 |
| 已核对换手 | **到接管会话继续**。旧父可用 `/astra-guard confirmed` 标记 `handed-off`（本地标记，不是授权，重载后不保证保留）。不自动转发、唤醒旧父、重交或重派。 |

**交接纠错**：主会话单独调用 `session_handoff`，工具结果标记 `details.retryAfterCorrection` 为 `model` 或 `brief` 时，先由模型自然跟进。若下一条直接以文字结束，`agent_before_settle` 可补一次 `pi-astra-guard:continue` 纠错提醒，计入 `maxAutoContinue`，手动会话也适用。提醒不增加授权，不伪造用户输入，也不代为重放工具。已有提交、再次失败、取消、等待、预算不足或没有明确纠错标记时不补发。

提交记录随活跃路径重建。旧父再收到输入时给出核查指引，不额外注入 steer，不自动续轮；重载也不锁工具。提交工具自己的 `terminate` 语义不变，不代表后续显式输入被禁用。开启本地守卫后，交接混批、嵌套、非主会话调用、任务状态和同文派发只提示，同轮相同原因合并去重；文本相似不证明原任务已启动。

**换手后先核对任务归属。** 核实 `swapped` 只能确认会话切换，不能证明子任务已移交。按 brief 中的标识核对在途工作、交付物和写者；已完成只验收，归属不明先只读，不重派、不改 owner、不唤醒旧父。

- **任务板**：用 `taskboard show <id> --json` 核对工单、attempt、状态、通道和本次派发回执。headless 的 `task.report.session` 是当前 worker 会话，不是派发方的 `sessionId`；同一 attempt 交接后不沿用首次派发的 `runId`。重试可能复用 attempt，不沿用旧回执。对照 `taskboard report <id>`、工单证据、Git 提交与工作树差异验收。缺报不等于未执行。平级会话另按会话 ID 核对回报和产物。
- **后续派单或独立复核**：先确认前序结果、副作用、无重叠写者及授权。由派发方核对自动补槽已关和整板候选范围后，只对获准的剩余工作用本地 `taskboard dispatch --transport headless`。受派 worker 只按原 brief 回报；Auto 的提醒、换手和守卫都不转移租约或授予派单权。
- **已有 pi-subagents 记录**：按保存的父会话和最新 run 回执核查。0.91.0 仅发起会话或同进程实际继承者可控制该 run。Auto 不转移 run；`parentSession`、同目录、`swapped` 或可读状态不是授权，查不到也不代表结果丢失。已有续接另记新 run ID，旧状态不变；共用会话文件时不重复累加用量。旧工具说明仅供追溯：在本仓查看 `git show e06e2c7a:pi-auto-unified/pi-auto/docs/model-policy.md`。

## 终因与恢复

每次请求单独观察 `after_provider_response` 的状态和白名单 `x-pool-error`、`provider_stream_event` 的协议错误、最终失败消息里的 `error.code` 或固定拒绝语义。普通 400、认证失败与正常回答不推断为凭据风险。`pool-error` v1 分类为 `credential_risk`、`unsupported_modality`、`context_limit`、`conversation_limit`、`content_refusal`、`stream_interrupted`、`request_cancelled`、`upstream_unavailable`。SDK 未提供的信息标为未知，不能据此授权重放。只展示类别和安全步骤，不展示原始错误或匹配片段。用户取消则停止；中断先核查局部输出和外部副作用。`context_limit` / `conversation_limit` 仅结束本轮（`interrupted`），插件不重放、不续轮，也不锁定下一条输入。`conversation_limit` 表示会话轮次到限，请开新会话继续，先核对已完成的工作和副作用，不靠压缩或回退分支续原会话；`context_limit` 是上下文限制。仅在显式开启本地守卫后，凭据风险、不兼容媒体与内容拒绝会阻断当前分支（`blocked`）。宿主原生重试可能早于结算，不能靠本包关闭它。

**疑似凭据拒绝先分清范围**（[只读排查与合成测试](../skills/astra-quality/SKILL.md)）：

- 固定的转发前拦截提示附带数据库与密码风险，归 `credential_risk`，只证明请求被拒。普通 400、错误码 `invalid_request_error`、正常正文、工具输出或一次回退结果都不能证明泄露、具体触发片段或责任层。
- 只有明确的会话停止提示才将同类终因标为 `request_scoped=false`。同一会话换叶、重载后仍暂停自动续轮；仅从本会话受控助手的失败字段恢复，不合并兄弟分支任务和计数，不继承可识别的父会话记录。默认仍不吞显式输入；完整守卫开启时继续阻断。**不要在原会话反复发“继续”、换叶试发或复制历史**。仅核对元数据、产物和副作用；获授权后在新会话用脱敏事实收尾。
- 工具批次未配对时，切分支会提示：删除结果不等于删除助手参数，也不会撤销工具执行。只在本地动态生成测试样例，断言、日志和回报不展开原值。

**没有上述停用信号时**，默认关闭守卫不拦显式输入、`/tree` 或 `/undo`。升级前已打开的会话先 `/reload`。

**若主动启用守卫且未停用会话**，`blocked` 是停下核查的信号，不是“证明发生泄漏”。在原会话恢复：

1. 先确认子任务已停稳、无并发写者，核对工具、产物及外部副作用。若确认真实暴露，先撤销或更换相关凭据。
2. 在 `/tree` 选择完整调用边界，保留旧分支并跳过摘要。即使 `blocked`、没有确认 UI、目标批次不完整或无法预览，Auto 也不否决无摘要导航或 `/fork`、`/clone`。开启守卫后仍会拒绝风险摘要、重新检查实际请求；回退不代表新路径通过检查。
3. 新分支复核通过后，只继续授权范围内的未完成工作。按[任务归属](#交接后在哪个会话继续)核对是否已有后续运行；已完成的同组任务只验收不重跑。不确定安全边界时停止，改用人工整理的安全交接。插件不检查进程锁、不代替人工批准、不会改写 JSONL；内存状态和本地确认在重载后不保证保留，仍须核查投影和实际历史。

### pool-error v1 对拍结论

**保留 Auto 本地识别，跨仓未验。** 下表只记录 [Auto 识别器](../src/policy/pool-error.ts) 对合成输入的结果。没有获准的网关样本，**每项对端均缺证，无双方实测**。Pi 1.12 扩展文档只说明钩子能提供什么：HTTP 响应可能出现多次或缺失，流事件是已解析的 `data`，不保证是原始 SSE 帧；不能由此推断网关实际发送的码或文案。

| 输入（各通道单独测试） | Auto 映射 | 证据（网关侧均缺证） |
|---|---|---|
| HTTP `x-pool-error` 或 `X-Pool-Error` | 上述八个标准码 → 同名终因；另接受下一行的三个别名。状态码本身不证明凭据风险 | 本地合成 |
| 失败消息的 `error.code`，或 `errorMessage` 中 JSON 的 `error.code` / 顶层 `code` | 八个标准码 → 同名终因；`context_length_exceeded`、`context_too_large` → `context_limit`，`content_filter` → `content_refusal`。不从 HTTP 钩子读取响应体 | 本地合成 |
| SSE `error` 的 `code`、`response.failed` 的 `response.error.code` | 标准码和别名同上；另有 `response.refusal.done` → `content_refusal`，`response.cancelled` → `request_cancelled` | 本地合成 |
| 最终助手 `stopReason=error` 的失败文本 | 单独的码或别名、去掉 HTTP 状态前缀后的八条固定首句 → 对应终因；例如 `The upstream refused this request.` → `content_refusal`。文首的 100 轮提示 → `conversation_limit`，不是 `context_limit` | 本地合成；100 轮提示另有文档预期 |
| 未知码、大小写不同的码、普通 400、401/403 认证失败、单独的 429 或 500 | 没有其他线索时无终因，不把未知值归成某个已知码 | 本地合成 |
| 成功回答、普通输出增量或工具正文引用同一错误 | 正文不作错误字段解析；正常结束无终因 | 本地合成 |
| 助手失败且无明确终因 | 已有部分输出 → `stream_interrupted`，否则最后的 HTTP 502/503/504 → `upstream_unavailable`；明确终因不会被此兜底替换 | 本地合成 |
| 助手 `stopReason=aborted`、响应与请求的边界 | 单独取消 → `request_cancelled`；新 HTTP 响应替换旧响应证据、清掉部分输出标记；新请求也清掉待结算终因 | 本地合成 |

仓内 `test/fixtures/pool-error-v1.synthetic.json` 列出八条固定首句、别名和未知码，`test/model-safety.test.mjs` 分通道验证。**先共用夹具，再考虑共用代码**：取得获准的脱敏样本、双方维护者确认字段与预期后，先让两端分别跑同一组正反例并记录差异。只有双方确有重复维护成本、对拍通过且约定版本兼容和回退办法，才考虑独立纯协议包（码、别名、无终因与样本）。网关路由和重试、凭据读取、Auto 的请求观察、文本兼容与续轮决策均不进契约。

## 子代理：必载、回执、命中分别核查

**仅在启用 pi-subagents 并设置 `PI_AUTO_MODEL_GUARDS=1` 时核查以下子代理集成。** 关闭时不注册、不自报保护。本地前台 Pi 子会话不加载环境扩展，后台发现也可能被 `extensions: []` 或角色、项目覆盖关闭。工具白名单、继承模型、父会话已注册或有 `context_usage` 都不是保护证明。

- 可选：在**启动父 Pi 的进程环境**将 `PI_AUTO_SUBAGENTS_DIR`（兼容 `PI_ASTRA_GUARD_SUBAGENTS_DIR`）设为可信的、与运行中 pi-subagents 相同的绝对包目录（由 `pi list` 人工确认）。默认不注册，不修改全局配置。依赖 pi-subagents 提供公开子路径 `pi-subagents/required-child-extensions`；父 TUI/RPC 启动时调用 `registerRequiredChildExtensions`，用仅含策略的入口、当前 sessionId 和 `requireForAllRunners: true`。同一父会话只有一个注册槽；已有统一注册器时应由它列入本扩展，**不要**再开此选项。重复 `session_start` 先释放，`session_shutdown` 释放。必载与 `denyExtensions` 冲突、加载失败或非本机原生 runner 应由支持此 API 的宿主拒绝。注册本身失败时本包拦 `subagent`、`subagent_resume`、`subagent_workflow` 工具启动；斜杠命令或其他启动器不在这个兜底范围。
- 无该 API 时，在具体角色的 `subagentOnlyExtensions` 中追加 Auto 包内 `src/units/session/standalone.ts` 的绝对路径，即 `pi-auto-unattended/model-policy` 的解析结果。`subagents.defaultSubagentOnlyExtensions` 只作默认值，可被覆盖；不得放宽其它工具限制。
- 先检查本次 `launchResolvedExtensions.required` 等列表有没有 `pi-astra-guard`（其它条目可能是不可识别的 opaque ID）。再看 `runtimeAcknowledgedExtensions` 是否为 v1、`source: "child-runtime"` 且 `ids` 有 `pi-astra-guard`。最后看是否另有 `pi-astra-guard:request`：这是本包在受控 `before_provider_request` 实际触发时发出的第二个自报信号，不证明网关配置、工具权限、出站成功或检测结果。回执可能截断、缺失或在 `agent_end` 后封存；精简 wait 结果也可能不含这些字段。父侧只汇总当前能观察到的结构化结果，不读取子会话文件。**证据不全按保护未确认，明确指定预算与提前检查点**。在途等待、完成验收、失败核查、已交接不重派。
- [任务板独立 headless worker](../../../pi-taskboard/docs/DISPATCH.md#headless-worker-交接) 是 print 模式的例外。启用自动交接、工具可用且交接包与任务板共同确认当前绑定后，到线可单独用 `session_handoff` 接续原任务。换绑由任务板在同一 attempt 内完成，授权、验收和任务预算不重置。剩最后一轮只回报，不提示换手；不追加短会话待办或续做草稿。
- 其他子进程和 print/json（包括同进程 print 子代理）只做一次阶段回报：已完成、验证证据、缺口、副作用。到线不写共享交接文件、不自派、不切换会话；守卫不为完成的任务额外唤醒。插件不是文件系统或工具权限沙箱。

## 结算与预算

**实际轮次限额由上游判定。** 以下以 Astra / Sol 为例（Flash 见[按模型通知](#按模型通知)）。本地默认在助手达到 **92 轮**或上下文估算达到 **210,000 tokens** 时提醒收尾，先到者触发。按 100 轮、250K 窗口计算，分别预留 8 轮和约 40K tokens 给收尾与交接。若首次可交接时已到第 99 轮，只提示直接回报，为最后一轮留出空间。助手达到 100 轮，或 SDK 估算已达上下文窗口时，插件不再注入 steer 提醒或续做草稿。不会因为这些读数吞掉 Hub RPC、TUI、steer 或 followUp 输入，不中止请求，也不拦截普通、并行或嵌套工具。交接仍建议主会话单独提交。

工具数默认只用于统计和短会话最低线。需要独立的工具预警或上限时，可显式设置 `handoffToolCalls` 或 `maxToolCalls`；设置上限后，`tool_call` 预检还会按 ID 去重尚未写入的嵌套调用。工具拟调用包括顶层调用和已记录的嵌套调用（含失败，不重复计 `details.calls`），结果数不证明执行成功。

等待计时器、后台任务、子任务待核查或上下文用量未知时，不主动续轮。若助手轮数已到预警线且有工具结果，则只在自然跟进前通过 `steer` 提示一次“【pi-auto 轮次预警】请快速收尾，做不完交接”，不占用后续交接提醒。已完成就回报并停止，不为交接另找任务；只剩最后一轮或只能向派发方报告时，改为提示直接回报。任务等待或子任务在途、失败待核查时，若先到上下文或显式工具预警线，也随工具结果提示一次；两类等待提示在活跃分支上合计最多一次。插件无法阻止宿主随工具结果自然续轮。

- 主入口按模型选择一种结算逻辑。命中策略后不再叠加通用 `PI_AUTO_LOOP`、`PI_AUTO_HANDOFF` 百分比交接或 `PI_ERROR_NUDGE` 错误轻推。计时器、后台任务或已提交交接在等待时不续做；显式收工不再要求报告。未命中的模型保留原有行为。
- 仍在执行的长任务到线时，`turn_end` 在工具结果落盘后用 `pi.sendMessage`（`deliverAs: "steer"`）插队，下一次模型请求即可看到。若到 `agent_before_settle` 才有未完成证据，也走同一队列。每条分支最多一次，落为 `pi-astra-guard:handoff` 自定义消息，不增加 user 计数，不再同时追加草稿或请求 `continue`。手动会话（`keepAlive=false`）仅在已有工具结果时附上提示，不主动开启下一轮。主会话可请求单独调用 `session_handoff`，工具提交仅为 `settling`，实际换手须核查交接方审计后显式 `/astra-guard confirmed`。无工具或无权限则人工报告。没有本机证据不宣称换手成功。
- 到线只提示触发项和当前操作，不附累计读数（模型查 `context_usage`，用户查 `/context` 或 `/astra-guard`）。已完成、无授权或需人工决定时回报并停止。有授权工作未完成时：主会话仅在启用自动交接、工具可用且预算允许时单独调用 `session_handoff`，否则直接回复交接内容；独立 headless worker 按上述绑定规则处理，普通子会话只向派发方报告。
- `goal` 写一句话目标，`acceptance` 写验收命令和预期结果。`brief` 自包含，分五节：目标与验收、改动（绝对路径和关键符号）、实测命令与结果、待办与下一步、约束与已排除的方案。不要包含凭据或私有代码。默认省略 `model`，指定时写完整的 `provider/model`。失败时按[工具反馈](#交接后在哪个会话继续)处理，不盲目重试。
- `agent_before_settle` 的有界草稿共用 `maxAutoContinue` 上限，均记为 `pi-astra-guard:continue`，不算用户输入。到交接线时让位给交接。
  - **短会话待办指针**：有效助手 < 15 轮或工具调用 < 1 次，且没有当前任务记录时，每次用户输入后最多提示一次（手动会话也适用）。只缺用户发言不提示，查阅产生的工具结果不重复触发。可信工作区按 `TODO.md`、`BACKLOG.md`、`PLAN.md` 顺序检查根目录及 `docs/`，只给一个相对路径，不读正文；无匹配时泛指 TODO 或任务板。提示不授予执行权限，在忙或等回调可忽略。
  - **任务证据续做**：`keepAlive=true` 的主会话有 `pi-astra-guard:task` 证据（主 UI `/astra-guard pending`、`verify`、`progress`，或集成方 `custom` 类型 `customType: "pi-astra-guard:task"`、`data: {state: "active", remaining: true, progress: 1}` 或 `verification: "pending"`）且预算允许时，只提示继续已授权的待办或验证；后续必须有更大的非负整数 `progress`，单个工具结果不是进展；取消、拒绝、等待、已有续轮、交接或待处理消息时不续做；新 user 消息清掉旧待办依据。禁用全部续做可设 `maxAutoContinue: 0`。
- 兼容历史 `pi-astra-guard:continue` 和 `pi-astra-guard:handoff` 草稿。已有续轮提议、同边界任务更新或上下文修复时让出。待处理消息会阻止额外续轮；工具批次到线时，提醒按 Pi 的 `steer` 队列顺序投递，先于排队的 `followUp`，不撤销已有输入。
- 默认首轮的 `steerOnUserInput` 是会话说明，不是用户请求；到线提醒由交接机制自动发出。只有启用 `context_usage` 时，常驻规则才列出这个按需查询入口。
  - 用户输入启动新一轮时，策略在首条模型请求前把该文本作为一条 `deliverAs: "steer"` 的用户消息排进队列。流式插话（`streamingBehavior` 已给）和 `messageType: "custom"` 的轮次不注入，注入本身不再触发（防递归）。只在来自用户侧的整体输入（历史 user 消息扣除已知扩展注入，再加本轮）未达到 `minUserTurns`（默认 2）时注入，达到后不再追加，避免每轮重复；重载后历史注入无法识别来源时按保守方向不再追加。打印模式（`pi -p`）、子代理仅策略入口、handoff 新会话 kickoff、mailbox/hub 空闲 prompt 都走这条路径；会话忙时以 steer/followUp 插进当前 run 的消息不会注入。它仍是一条扩展注入，不计作真人验收反馈；设为空字符串关闭。

## 配置与离线验证

[内置资源](../resources/model-policy.json) 是完整 v1 配置。要调整模型、阈值或固定指引，设置 `PI_AUTO_MODEL_POLICY` 指向**可信文件的绝对路径**，例如：

```json
{
  "schemaVersion": 1,
  "models": ["gpt-6.3-astra", "gpt-6.2-sol", "local/family-*"],
  "handoffAssistantTurns": 65,
  "maxAutoContinue": 2
}
```

按内置资源 → JSON 覆盖 → 兼容环境变量的顺序合并，重载后生效。不从工作区自动发现文件。覆盖必须有 `schemaVersion: 1`；数组整项替换（特别是 `models` 和作为系统提示的 `guidelines`）。`label` 是底栏短名。兼容字段 `blockModelSwitch`、`blockCompaction`、`blockDuplicateDispatch` 不开启守卫；前两项保留系统指引，开启守卫后这三项控制对应提示。计数、预算是正安全整数，`maxAutoContinue` 可为零。未知字段、类型错误、文件缺失或相对路径使整个文件失效，提示后回落，不回显内容；无效环境值单独忽略。`enabled: false` 会关闭包括计数与交接提醒在内的整个模型策略，回到通用 Auto 逻辑，不等同于 `/auto off`。

`profiles` 数组整体替换，`{"schemaVersion":1,"profiles":[]}` 可仅移除模型档案。档案必须有唯一 `id`、短名 `label` 和非空 `models`，后者只接受精确的 `provider/id`，不支持通配或重复目标。匹配档案在基础配置上覆盖阈值、指引、`steerOnUserInput` 和 `autoHandoff`，不单独更改守卫。档案内 `enabled: false` 仅跳过该档案，顶层 `enabled: false` 则禁用全部策略。`idleNudge` / `errorNudge` 可省略，提供时按[资源示例](../resources/model-policy.json)填写完整对象，延迟和退避单位为毫秒，`enabled: false` 关闭相应轻推。修改顶层 `models` 不替换 `profiles`。

旧配置继续支持下表 `PI_ASTRA_GUARD_` 前缀的基础变量；匹配档案明确指定的值优先。通用 `PI_ERROR_NUDGE`、`PI_AUTO_NUDGE_*` 和 `PI_AUTO_ERROR_ATTEMPT_MAX` 不控制档案轻推。

| 后缀 | 默认 | 用途 |
|---|---|---|
| `ENABLE` | `1` | `0` 禁用模型策略，不禁用 Auto |
| `MODELS` | `gpt-6.3-astra,gpt-6.2-sol` | 逗号分隔，支持尾部 `*` |
| `MIN_USER_TURNS` / `MIN_ASSISTANT_TURNS` / `MIN_TOOL_CALLS` | `2` / `15` / `1` | 最低计入线；有效助手/工具不足时按计数提醒（仅缺 user 发言不提醒） |
| `HANDOFF_ROUNDS` / `HANDOFF_TOOL_CALLS` / `HANDOFF_TOKENS` | `92` / 无 / `210000` | 预警线；过晚则提前留出报告空间 |
| `MAX_ROUNDS` / `MAX_TOOL_CALLS` | `100` / 无 | 达到任一值即暂停自动续轮，不作请求准入判断 |
| `MAX_CONTINUE` | `3` | 待办指针、任务证据续做和交接纠错共用的上限，`0` 禁用 |
| `BLOCK_COMPACT` / `REDACT` / `DEDUPE_DISPATCH` / `AUTO_HANDOFF` | `1` | 压缩指引、凭据检查、重复派发提醒、请求工具交接；检查和派发提醒需开启守卫 |
| `STEER_ON_USER` | 内置文本（见 `steerOnUserInput`） | 启动新一轮的用户输入后立即 steer 注入的提醒文本；`off`/`none` 关闭（JSON 写空字符串） |

在仓根运行 `node --test pi-auto-unified/pi-auto/test/model-*.test.mjs`（含 SDK 双入口加载用例 `model-policy-sdk.test.mjs`）。覆盖本地到线后的 RPC 输入、网关限额后的再次提交、交接拒收与提交后原会话续聊和重载的工具执行、无接管授权提示、默认无拦截的回退与重载、显式开启守卫后的风险摘要、结算、steer 提醒和 Pi SDK 主入口/仅策略子路径两种加载顺序；使用临时会话、模拟模型回复，不连接网关、不实际派单。另运行 `npm run typecheck` 检查声明。离线测试不代替网关联测。
