# Auto 模型策略

Pi 1.12 会话守卫，默认匹配 `gpt-6.3-astra`、`gpt-6.2-sol`。只在本地判断，不探测上游、不把 user 角色当作真人反馈、不为轮数续做。`/astra-guard` 查看活跃分支状态与建议。单独安装只保护 Pi 可控的入口，**不等于传输层已拒绝**。

## 安装与边界

只加载 `pi-auto-unattended` ≥ 8.1.0 的主入口即可。模型策略与 [astra-quality 技能](../skills/astra-quality/SKILL.md) 随 Auto 发布。不必为请求检查打开 `/auto on`。`pi-context-readout` 只测量，`pi-agent-handoff` 提供主会话的 `session_handoff`；策略本身不派单、不执行 `resume`、不自动重放工具、不改写历史。

独立的 `pi-astra-guard` 包已删除（不再发布，它只是模型策略而不是独立产品）：旧配置若仍声明加载它，请从 packages 移除。策略只随 `pi-auto-unattended` 提供；`./model-policy` 子路径是仅策略入口（给只需请求/守卫的子代理或旧引用），与主入口按任意顺序加载时共用一份状态、命令与续做决策；只装该子路径不启用 Auto 开关或技能，保留有界续做逻辑，和 Auto 共存时让出已启用的通用 loop。

- 模型规则可写 `provider/id`，也可只写 `id`。本分支有受控历史时仍提示计数并保护压缩；切换保护只在从受控模型切出时触发；**当前**输入、工具、上下文与 payload 准入不由历史激活。按当前模型 `input` 能力识别结构化图片、音频、文件等，缺失时按文本；payload 显式模型优先。Pi 在该钩子不提供物理路由的独立 provider，虚拟模型、别名和按候选变化的能力仍需网关核对。其它模型的合法图片不改动。
- 默认沿用本机已知值的内存精确匹配，并检查明确结构、字段名、嵌套值等（高置信结构需值内出现数字或 `. _ + / =` 等符号，纯连字符缩写/slug 只作低置信候选）；低置信候选只提示，不因讨论凭据、媒体名称或测试目录断言风险或豁免。模式不是完备的凭据检测器。不要主动读取、打印或粘贴凭据，不保证修改宿主自己的输入历史、日志或旧会话。
- `input` 遇高置信风险或不兼容附件返回 `handled`。仅交互 TUI 空编辑器尝试回填安全文字；不承诺恢复附件、RPC 或排队草稿，不自动发送。`tool_call` 可拦危险参数；`tool_result` 统一处理 read、codemode 和其它工具，隔离不兼容媒体和风险片段，保留安全文字与调用 ID，同时处理 `details` 和 `structuredContent`。隔离不代表做过视觉分析，也不撤销工具已发生的副作用。
- `context` / `context_with_system` 在每次请求前检查投影副本，包括历史、摘要、系统和工具声明；`before_provider_request` 再检查实际 payload。高风险请求尝试 `ctx.abort()`、隔离凭据副本并停止守卫后续动作；不通过删媒体来代发。上述钩子返回值只做替换，抛错也不是取消。其它扩展、强制系统覆盖、provider 内置重试、cache warming 或独立 SDK 调用都可能不经过同一链路。**需要可靠出站拒绝时，必须在实际路由启用并验证 pool-gate 顶层 `credentialGuard: true` 与各 `upstreams[].inputModalities`（例如 `["text"]`）**。不要从插件通知推断上游请求数。

## 终因与恢复

每次请求单独观察 `after_provider_response` 的状态和白名单 `x-pool-error`、`provider_stream_event` 的协议错误、最终失败消息里的 `error.code` 或固定拒绝语义。普通 400、认证失败与正常回答不推断为凭据风险。`pool-error` v1 分类为 `credential_risk`、`unsupported_modality`、`context_limit`、`conversation_limit`、`content_refusal`、`stream_interrupted`、`request_cancelled`、`upstream_unavailable`。SDK 未提供的信息标为未知，不能据此授权重放。只展示类别和安全步骤，不展示原始错误或匹配片段。用户取消则停止；中断先核查局部输出和外部副作用。上下文超限需人工整理，会话封顶停止本会话继续请求。宿主原生重试可能早于结算，不能靠本包关闭它。

`blocked` 是停下核查的信号，不是“证明发生泄漏”。在原会话恢复：

1. 先确认子任务已停稳、无并发写者，核对工具、产物及外部副作用。若确认真实暴露，先撤销或更换相关凭据。
2. 经授权在 `/tree` 选择最近安全的完整调用边界；若一批结果有风险，排除整批调用、结果及错误。保留旧分支，不生成含风险历史的模型摘要。预览会按宿主的 user/custom 消息回到其父节点，检查目标是否成对；`/fork`/`/clone` 也可取消。无前置事件的撤销、编辑或导航在下一次检查时按叶节点重建；可识别 fork 父历史不计本地轮数，共享前缀不重复累加。状态命令显示当前路径及最近离开路径的简要统计，离开不代表完成或失败。
3. 在新分支复核通过后，仅由父会话显式 `resume`，跟踪新 run，已完成的同组任务只验收不重跑。不确定安全边界时停止，改用人工整理的安全交接。插件不检查进程锁、不代替人工批准、不会改写 JSONL；内存状态和本地确认在重载后不保证保留，仍须核查投影和实际历史。

## 子代理：必载、回执、命中分别核查

本地前台 Pi 子会话不加载环境扩展，后台发现也可能被 `extensions: []` 或角色、项目覆盖关闭。工具白名单、继承模型、父会话已注册或有 `context_usage` 都不是保护证明。

- 可选：在**启动父 Pi 的进程环境**将 `PI_AUTO_SUBAGENTS_DIR`（兼容 `PI_ASTRA_GUARD_SUBAGENTS_DIR`）设为可信的、与运行中 pi-subagents 相同的绝对包目录（由 `pi list` 人工确认）。默认不注册，不修改全局配置。依赖 pi-subagents 提供公开子路径 `pi-subagents/required-child-extensions`；父 TUI/RPC 启动时调用 `registerRequiredChildExtensions`，用仅含策略的入口、当前 sessionId 和 `requireForAllRunners: true`。同一父会话只有一个注册槽；已有统一注册器时应由它列入本扩展，**不要**再开此选项。重复 `session_start` 先释放，`session_shutdown` 释放。必载与 `denyExtensions` 冲突、加载失败或非本机原生 runner 应由支持此 API 的宿主拒绝。注册本身失败时本包拦 `subagent`、`subagent_resume`、`subagent_workflow` 工具启动；斜杠命令或其他启动器不在这个兜底范围。
- 无该 API 时，在具体角色的 `subagentOnlyExtensions` 中追加 Auto 包内 `src/units/session/standalone.ts` 的绝对路径，即 `pi-auto-unattended/model-policy` 的解析结果。`subagents.defaultSubagentOnlyExtensions` 只作默认值，可被覆盖；不得放宽其它工具限制。
- 先检查本次 `launchResolvedExtensions.required` 等列表有没有 `pi-astra-guard`（其它条目可能是不可识别的 opaque ID）。再看 `runtimeAcknowledgedExtensions` 是否为 v1、`source: "child-runtime"` 且 `ids` 有 `pi-astra-guard`。最后看是否另有 `pi-astra-guard:request`：这是本包在受控 `before_provider_request` 实际触发时发出的第二个自报信号，不证明网关配置、工具权限、出站成功或检测结果。回执可能截断、缺失或在 `agent_end` 后封存；精简 wait 结果也可能不含这些字段。父侧只汇总当前能观察到的结构化结果，不读取子会话文件。**证据不全按保护未确认，明确指定预算与提前检查点**。在途等待、完成验收、失败核查、已交接不重派。
- 子进程和 print/json（包括同进程 print 子代理）只做一次阶段回报：已完成、验证证据、缺口、副作用。到线不写共享交接文件、不自派、不切换会话；守卫不为完成的任务额外唤醒。插件不是文件系统或工具权限沙箱。

## 结算与预算

默认助手 78 轮、工具 78 次或上下文估算 180,000 tokens 预警；到硬线（含等号）不再要求报告或放行工具。`tool_call` 发生在助手批次已写入、同组预检依序进行时，已出现在该批次的 ID 不再加一次；未入历史的嵌套调用先预留。状态区分拟调用、结果数和嵌套记录，结果数不证明执行成功。上下文是 SDK 估计，不当作可信上游终因；未知或已用尽时不主动续轮。不会通过 `continue: false` 假装压住宿主自然的下一轮。

- 主入口按模型选择一种结算逻辑。命中策略后不再叠加通用 `PI_AUTO_LOOP`、`PI_AUTO_HANDOFF` 百分比交接或 `PI_ERROR_NUDGE` 错误轻推。计时器、后台任务或已提交交接在等待时不续做；显式收工不再要求报告。未命中的模型保留原有行为。
- 仍在执行的长任务预警时，`turn_end` 最多追加一次阶段草稿。手动会话（`keepAlive=false`）仅在已有工具结果时附上提示，不主动开启下一轮。主会话可请求单独调用 `session_handoff`，工具提交仅为 `settling`，实际换手须核查交接方审计后显式 `/astra-guard confirmed`。无工具或无权限则人工报告。没有本机证据不宣称换手成功。
- `agent_before_settle` 在 Auto 主入口仅对 `keepAlive=true` 的主会话、有明确可执行任务证据和预算时有界续做。与通用 loop 开关无关，禁用这类续做可设 `maxAutoContinue: 0`。主 UI 可在当前任务运行中显式标记 `/astra-guard pending`（有未完成工作）、`verify`（缺可执行验证）、`progress`（已获新实质进展）、`waiting`（等待）、`done`（完成）。命令不发请求，不生成任务。集成方也可提供 `custom` 类型、`customType: "pi-astra-guard:task"`、`data: {state: "active", remaining: true, progress: 1}`，或 `verification: "pending"`。后续必须有更大的非负整数 `progress`，单个工具结果不是进展。完成、取消、拒绝、等待、已有续轮、交接、缺真人反馈或仅计数偏低均不足以要求续做。新 user 消息清掉旧待办依据，不能将扩展注入或来源不明的 user 计作真人验收。
- 兼容历史 `pi-astra-guard:continue` 和 `pi-astra-guard:handoff` 草稿。已有续轮提议、同边界任务更新、上下文修复或待处理消息时让出，不覆盖其他扩展的决定。
- 用户输入启动新一轮时，策略在首条模型请求前把 `steerOnUserInput` 文本作为一条 `deliverAs: "steer"` 的用户消息排进队列（内置文本：“请注意自己的工具调用轮数和上下文长度，以免中断在任务途中”）；流式插话（`streamingBehavior` 已给）和 `messageType: "custom"` 的轮次不注入，注入本身不再触发（防递归）。只在来自用户侧的整体输入（历史 user 消息扣除已知扩展注入，再加本轮）未达到 `minUserTurns`（默认 2）时注入，达到后不再追加，避免每轮重复；重载后历史注入无法识别来源时按保守方向不再追加。打印模式（`pi -p`）、子代理仅策略入口、handoff 新会话 kickoff、mailbox/hub 空闲 prompt 都走这条路径；会话忙时以 steer/followUp 插进当前 run 的消息不会注入。它仍是一条扩展注入，不计作真人验收反馈；设为空字符串关闭。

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

按内置资源 → JSON 覆盖 → 兼容环境变量的顺序合并，重载后生效。不从工作区自动发现文件。覆盖必须有 `schemaVersion: 1`；数组整项替换（特别是 `models` 和作为系统提示的 `guidelines`）。`label` 是底栏短名，`blockModelSwitch` 默认开启。计数、预算是正安全整数，`maxAutoContinue` 可为零。未知字段、类型错误、文件缺失或相对路径使整个文件失效，提示后回落，不回显内容；无效环境值单独忽略。`enabled: false` 会关闭全部模型保护，回到通用 Auto 逻辑，不等同于 `/auto off`。

旧配置继续支持下表 `PI_ASTRA_GUARD_` 前缀的变量。

| 后缀 | 默认 | 用途 |
|---|---|---|
| `ENABLE` | `1` | `0` 禁用模型策略，不禁用 Auto |
| `MODELS` | `gpt-6.3-astra,gpt-6.2-sol` | 逗号分隔，支持尾部 `*` |
| `MIN_USER_TURNS` / `MIN_ASSISTANT_TURNS` / `MIN_TOOL_CALLS` | `2` / `15` / `1` | 仅本地参考，不触发续做 |
| `HANDOFF_ROUNDS` / `HANDOFF_TOOL_CALLS` / `HANDOFF_TOKENS` | `78` / `78` / `180000` | 预警线；过晚则提前留出报告空间 |
| `MAX_ROUNDS` / `MAX_TOOL_CALLS` | `100` / `100` | 含等号的本地保护线 |
| `MAX_CONTINUE` | `3` | 任务证据续做上限，`0` 禁用 |
| `BLOCK_COMPACT` / `REDACT` / `DEDUPE_DISPATCH` / `AUTO_HANDOFF` | `1` | 压缩保护、凭据检查、重复派发拦截、请求工具交接；风险分支仍拒绝摘要 |
| `STEER_ON_USER` | 内置文本（见 `steerOnUserInput`） | 启动新一轮的用户输入后立即 steer 注入的提醒文本；`off`/`none` 关闭（JSON 写空字符串） |

在仓根运行 `node --test pi-auto-unified/pi-auto/test/model-*.test.mjs`（含 SDK 双入口加载用例 `model-policy-sdk.test.mjs`）。覆盖策略、结算、steer 提醒和 Pi SDK 主入口/仅策略子路径两种加载顺序；使用临时会话、模拟模型回复，不连接网关、不实际派单。另运行 `npm run typecheck` 检查声明。离线测试不代替网关联测。
