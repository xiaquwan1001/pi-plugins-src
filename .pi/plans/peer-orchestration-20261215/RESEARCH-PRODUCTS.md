# RESEARCH —— 同类产品调研（pi-orchestrator API 形态与功能覆盖面外部参照）

> 调研日期：2026-12-15。基线：`.pi/plans/peer-orchestration-20261215/DESIGN.md` §0–§5。
> 方法：Brave 搜索 + Exa 抓取官方/一手页面（Claude Code docs、OpenCode docs、CrewAI docs、LangGraph docs、Temporal docs、Inngest docs、Trigger.dev docs、OpenAI Agents SDK docs、OpenAI Codex docs、GitHub README）。Firecrawl 配额耗尽，部分 fetch 回退到 Exa。
> 标记：**直接证据** = 抓取原文可引；**搜索摘要** = 仅搜索结果摘要未抓原页；**推断** = 我基于原文的解读，非来源结论。
> 说明：本轮产出写入 harness 指定 artifact 路径，并同步一份到 `.pi/plans/peer-orchestration-20261215/RESEARCH-PRODUCTS.md`（唯一写入的计划目录文件；未改任何源码）。

---

## Summary

几乎所有「coding agent 多代理」插件形态（Claude Code / Codex / OpenCode / pi-subagent）都只做到**会话内委派 + 摘要回传 + 权限继承 + 隔离 cwd/worktree**，**没有**跨会话持久任务账本、DAG 依赖、并发预算记账、任务级重试/租约。反过来，独立工具包/服务形态里真正与本设计同构的是：**MCP 层的持久工作项图 + 门禁**（jpicklyk/task-orchestrator、agent-hub 的 DAG WorkItem + leased/fenced Run）与**持久执行运行时**（Temporal / Inngest / Trigger.dev / Restate，提供 attempt 级重试与幂等键、step 级并发+key、超时分类），但它们是服务/库而非「本地单机、文件账本、薄插件」。LangGraph 的 checkpointer+interrupt、CrewAI 的 task guardrail、OpenAI Agents SDK 的 RunState 恢复提供了「人工介入后恢复」的直接范式。**结论：DESIGN 选型（薄插件 + 文件账本 + 复用宿主通道）不与外部参照冲突，方向正确；但外部参照暴露了若干可增补/需在 API 草案里裁定的点**：`blocked` 作为终态不可逆 vs 人工裁定后如何恢复、并发槽是否把「已投递等待中」计入、`writeScope` 只是提示而非隔离（并行写需 worktree 或串行）、幂等窗口 24h vs 长任务跨天重试、result 的 acceptance/guardrail 校验与「任务级门禁」分离。

---

## 来源清单（URL）

### 已抓取原页（直接证据）

| 来源 | URL | 用途 |
|---|---|---|
| Claude Code — Create custom subagents | https://code.claude.com/docs/en/sub-agents | subagent frontmatter / isolation:worktree / 单会话边界 |
| Claude Code — Hooks reference | https://code.claude.com/docs/en/hooks | 生命周期事件、matcher、决策 JSON、插件 hooks |
| Claude Code — Cross-session messaging | https://code.claude.com/docs/en/cross-session-messaging | 跨会话消息（仅搜索摘要，见下） |
| Claude Code — Agent teams | https://code.claude.com/docs/en/agent-teams | 实验性团队（仅搜索摘要，见下） |
| Codex — Subagents | https://developers.openai.com/codex/subagents | 并行 subagent、`[agents]` 配置、审批/sandbox 继承 |
| OpenCode — Agents | https://opencode.ai/docs/agents/ | primary/subagent/all、permissions、steps、子会话报告 |
| OpenCode — Plugins | https://opencode.ai/docs/plugins/ | 插件安装/发现/配置/重载 |
| OpenCode — Server plugins | https://opencode.ai/docs/build/plugins/server/ | 插件 hooks/tools/agents（搜索摘要） |
| pi-subagent (badlogic/earendil-works) | https://github.com/earendil-works/pi-subagent | pi 生态 subagent CLI、tmux 隔离、suspend/resume |
| MCP Task Orchestrator | https://github.com/jpicklyk/task-orchestrator | 持久工作项图、依赖、note schema 门禁、阶段状态机 |
| LangGraph — Persistence | https://docs.langchain.com/oss/python/langgraph/durable-execution | checkpointer/thread_id、Postgres/Sqlite、checkpoint 增长 |
| LangGraph — Interrupts | https://docs.langchain.com/oss/python/langgraph/interrupts | interrupt/Command(resume)、response_schema、并行 interrupt |
| CrewAI — Tasks | https://docs.crewai.com/en/concepts/tasks | context 依赖、async_execution、guardrail、output_pydantic、human_input |
| OpenAI Agents SDK — Sessions | https://openai.github.io/openai-agents-python/sessions/ | SQLiteSession 等、恢复被中断的 run、`to_state()/approve` |
| OpenAI Agents SDK — Handoffs / Guardrails | https://openai.github.io/openai-agents-python/handoffs/ · https://openai.github.io/openai-agents-python/guardrails/ | handoff/guardrail 语义（搜索摘要） |
| Temporal — Retry Policy | https://docs.temporal.io/encyclopedia/retry-policies | 重试策略默认值、超时、非重试错误、Event History |
| Temporal — Durable Execution | https://docs.temporal.io/durable-execution | Activity 重试、worker 崩溃转移（搜索摘要） |
| Inngest — Step concurrency | https://www.inngest.com/docs/durable-execution/flow-control/concurrency | step 级并发+key+scope、等待不占槽、FIFO 尽力 |
| Inngest — Durable workflows | https://www.inngest.com/docs/learn/inngest-functions | 重试+step 复用、并发/优先级/去抖/限流/幂等（搜索摘要） |
| Trigger.dev — Idempotency | https://trigger.dev/docs/idempotency | 幂等键 scope(run/attempt/global)、TTL、失败清键 |
| Trigger.dev — Concurrency / Limits / Triggering | https://trigger.dev/docs/concurrency · https://trigger.dev/docs/limits · https://trigger.dev/docs/triggering | 命名并发上限、concurrencyKey、队列 TTL（搜索摘要） |
| Restate — Key Concepts | https://docs.restate.dev/foundations/key-concepts | journal 重放、Virtual Objects、并发限制（搜索摘要） |
| 其它产品官网/README | https://github.com/ag2ai/ag2 · https://developers.llamaindex.ai/python/workflows-api-reference/context/ · https://docs.dagster.io/guides/operate/managing-concurrency · https://docs.cline.bot/features/subagents | AG2/AG2 AutoGen、LlamaIndex Workflows、Dagster 并发池、Cline subagents（均为搜索摘要） |

### 仅搜索摘要（未抓原页，结论标注较低置信）

- Claude Code 跨会话消息：https://code.claude.com/docs/en/cross-session-messaging
- Claude Code Agent Teams：https://code.claude.com/docs/en/agent-teams
- OpenCode Server plugins：https://opencode.ai/docs/build/plugins/server/ ；Effect plugins：https://opencode.ai/docs/build/plugins/effect/
- Cline Subagents：https://docs.cline.bot/features/subagents
- Aider architect 模式（第三方对比）：https://www.morphllm.com/comparisons/aider-vs-cline
- OpenAI Agents SDK 仓库特性（tracing / human-in-loop / sessions）：https://github.com/openai/openai-agents-js
- Prefect 3（第三方）：https://www.datasops.com/blog/prefect-workflow-orchestration
- AG2 / AutoGen：https://github.com/ag2ai/ag2
- LlamaIndex Workflows：https://developers.llamaindex.ai/python/llamaagents/workflows/ · https://developers.llamaindex.ai/python/workflows-api-reference/workflow/
- Dagster 并发管理：https://docs.dagster.io/guides/operate/managing-concurrency
- MCP 编排服务器（未被本报告展开的其它项目）：https://github.com/mazhengeod/agent-hub · https://github.com/madebyaris/agent-orchestration · https://github.com/cancakmk/cli-orchestrator-mcp · https://github.com/ShashankIIITN/mcp-agent-orchestrator

---

## 插件形态

### P1. Claude Code — subagents / hooks / 跨会话消息 / agent teams
- **URL**：https://code.claude.com/docs/en/sub-agents 、https://code.claude.com/docs/en/hooks
- **形态**：coding agent（CLI/IDE/桌面/云）内的插件/扩展 + 本地文件定义（Markdown + YAML frontmatter）。
- **API 面**（直接证据）：
  - 子代理定义文件：`.claude/agents/`（项目）、`~/.claude/agents/`（用户）、managed settings、插件 `agents/` 目录、`--agents` CLI JSON（会话级）。必填 `name`、`description`；frontmatter 可配 `tools`、`disallowedTools`、`model`、`permissionMode`、`mcpServers`、`hooks`、`maxTurns`、`autoCompactWindow`、`skills`、`initialPrompt`、`memory`、`effort`、`background`、`omitClaudeMd`、`isolation`。
  - 调起方式：Claude 通过 Agent 工具按 `description` 自行委派；`--append-subagent-system-prompt` 追加系统提示。
  - 隔离：`isolation: worktree` 给 subagent 一份独立 git worktree 副本，其 Bash/PowerShell 在工作树内运行，并有「命令不能指回主 checkout」的检查。
  - hooks：生命周期事件（`SessionStart`/`SessionEnd`、`UserPromptSubmit`、`PreToolUse`/`PostToolUse`/`PostToolUseFailure`/`PostToolBatch`、`SubagentStart`/`SubagentStop`、`TaskCreated`/`TaskCompleted`、`TeammateIdle`、`Stop`、`Notification`、`PreCompact`…）；handler 类型 `command`（stdin JSON）/`http`（POST body）/MCP tool/LLM prompt/agent；matcher 支持工具名/`agent_type`/正则；返回 JSON 决策（如 `permissionDecision: deny`）；插件也可注册进程内 JS 函数钩子（mod）。
  - 权限：插件分发的 subagent 出于安全**忽略** `hooks`、`mcpServers`、`permissionMode` 字段（须放到 `.claude/agents/` 或插件级 `hooks/hooks.json`）。
- **功能覆盖**：子代理单会话内（直接证据「Subagents work within a single session」）；并行/长驻走 background agents / cross-session messaging / agent teams（仅摘要：`/peers`、`/list-agents`、`CLAUDE_CODE_MESSAGING_SOCKET` 暴露给 hooks 与 Bash；agent teams 由 `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` 开启、lead+teammates 共享任务列表、官方承认 session 恢复/任务协调/关闭有已知限制）。
- **对本设计的借鉴/反例**：
  - 借鉴：`isolation: worktree` —— 本设计没有 worktree 隔离，同仓并行写任务存在冲突风险；hooks 的 `SubagentStart/Stop`、`TaskCreated/Completed` 说明「会话/任务生命周期钩子」是主流外部可观测面（对应 pi-orchestrator 的 `agent_end` 兜底捕获与 audit）。
  - 反例：无持久账本、无 DAG、无预算记账、无 attempt 级幂等；委派由模型按 description 决定（不可审计/不可重放）。

### P2. OpenAI Codex — subagents（原 multi-agent）
- **URL**：https://developers.openai.com/codex/subagents
- **形态**：本地 Codex CLI/IDE/桌面 + ChatGPT 托管环境；自定义 agent 为 TOML 文件（`~/.codex/agents/`、`.codex/agents/`）。
- **API 面**（直接证据）：
  - 触发：prompt 明确要求（"spawn two agents…wait for all"）或项目/skill 指令（`AGENTS.md`）；无程序化「建 DAG」API。
  - 自定义 agent：`name`、`description`、`developer_instructions` 必填；`model`、`model_reasoning_effort`、`model_reasoning_summary`、`model_verbosity` 可选；可关 `features.shell_tool/apps/plugins/memories/request_permissions_tool`、禁用 skill。
  - 全局配置 `[agents]`：`enabled`（默认 true）、`max_concurrent_threads_per_session`、`default_subagent_model`、`default_subagent_reasoning_effort`、`interrupt_message`（旧别名 `max_threads`）。
  - 交互：`/subagents` 切换活动线程；审批浮层带来源线程标签（`o` 打开该线程）；可让 Codex 直接 steer/stop/close 线程；Codex 等全部结果齐了才合并返回。
  - 权限：subagent 继承父会话 sandbox/approval；自定义 agent 文件**不能**覆盖 sandbox/approval/provider/MCP。
- **对本设计的借鉴/反例**：
  - 借鉴：`max_concurrent_threads_per_session` 与 `interrupt_message` 说明「并发预算」与「打断消息是否进模型上下文」是成熟产品都会显式化的参数。
  - 反例：无任务级状态机、租约、重试、结果 schema；结果只以"摘要进主线程"存在，跨会话不可恢复（文档未提供任务账本）。

### P3. OpenCode — agents / plugins
- **URL**：https://opencode.ai/docs/agents/ 、https://opencode.ai/docs/plugins/ 、https://opencode.ai/docs/build/plugins/server/
- **形态**：终端 coding agent + 配置/插件（npm/git/本地目录；`.opencode/plugins/` 自动发现；CLI `opencode plugin add|list|check|update|remove`）。
- **API 面**（直接证据）：
  - agent 定义：`.opencode/agents/<name>.md` 或 `~/.config/opencode/agents/`，或 `opencode.json(c)` 的 `agents` 对象；`mode: primary|subagent|all`；`permissions` 为有序规则数组 `{action, resource, effect: allow|ask|deny}`（`action` 含 `shell/edit/subagent/read/glob/grep/webfetch/websearch/skill`，最后匹配者胜出）；`steps` 上限（最后一步移除工具并要求文本总结）；`model`/`system`/`request`/`hidden`/`disabled`。
  - subagent：在子会话中全新上下文运行、**总是后台**，子 agent 空闲时父收到报告，之后每轮工作也会再报；父 agent 的 `subagent` 权限控制它能启动哪些 agent；内置 `general` 不能继续启动 subagent（深度 1）。
  - 插件：Server 插件运行在 OpenCode server（`@opencode/plugin`），可加 tools、hooks、integrations、commands、agents；hooks 例：`tool.execute.before`（可改 args 或抛错阻断）、`execute.after`（可检查/替换结果或失败）；prompt hooks 仅变换输入、无类型化拒绝 API（搜索摘要）；插件配置项支持 options 对象。
- **对本设计的借鉴/反例**：
  - 借鉴：权限规则用结构化 `{action, resource, effect}` 且「宿主强制」；`steps` 上限作为单任务步数护栏；子会话后台+每轮报告=轻量 digest 的等价物。
  - 反例：同样没有任务账本/DAG/并发配额/超时重试；插件 hook 的拒绝语义不统一（有的可抛错、有的仅变换），提醒 pi-orchestrator 的「result 校验失败」路径要明确拒绝语义而非靠约定。

### P4. Cline / Aider（简）
- **URL**：https://docs.cline.bot/features/subagents ；Aider 无官方 subagent 文档（第三方对比 https://www.morphllm.com/comparisons/aider-vs-cline）
- **Cline**（搜索摘要）：VS Code/JetBrains 扩展**不使用** subagents；CLI/其它 surface 用 subagent 做并行只读探索（架构梳理、跨切面调查、改动前调研）。有「ephemeral subagents vs persistent agent teams」区分（第三方）。
- **Aider**（搜索摘要）：无多代理编排；architect/editor 双模型串行分工（architect 提议、editor 落地）。
- **对本设计的启示**：Cline 的取向（并行只读、写操作留给主代理）与 Codex 文档明言「并行写需谨慎，可能冲突并增加协调开销」一致 → 支撑本设计把并行写任务隔离/串行化作为明确约束。

### P5. MCP 编排服务器（与本设计最同构的第三方实现）
- **jpicklyk/task-orchestrator** — https://github.com/jpicklyk/task-orchestrator（直接证据）
  - 形态：MCP server（Docker 常驻，HTTP `127.0.0.1:3001/mcp`，`API_ENABLED=true`）+ Claude Code 插件。
  - API/机制：**持久 work item + 依赖图 + 质量门禁 + actor 归属**；`work_item_schemas`（YAML）定义每类工作项生命周期（`queue → work → review → done`）与每阶段必须产出的 note（`key/role/required/skill`）；**服务器在阶段 note 缺失时拒绝推进**；gate 只检查 note「存在」而非「质量」，质量交给 review 阶段；「The right skill at the right time」—— skill 只在阶段到来时才给 agent，避免整个流程进上下文；回顾性改进需人批准才生效；数据在 Docker volume 里持久，新会话从工作项状态继续。
  - 与本设计对照：≈「账本状态机 + result 校验 + brief 指针」的强化版；但它是**单 Docker 服务**、无并发预算/租约/超时的公开证据（未查证），且没有 pi 的 subagent/peer 双执行体与上下文成本约束。
- **agent-hub（mazhengeod）** — https://github.com/mazhengeod/agent-hub（搜索摘要）：durable Task 拥有 goal 与 policy，WorkItem 节点构成 DAG，每次执行是绑定短命 agent Session 的 **leased, fenced Run** —— 与本设计「租约 + attempt CAS + 只编排 peer 改 task 状态」高度同构，可作为「fencing token」语义参照。
- 其它同类（未展开，搜索摘要）：madebyaris/agent-orchestration（共享记忆+任务队列+资源锁）、cancakmk/cli-orchestrator-mcp（零依赖 DAG 编排多本地 CLI 并行）、ShashankIIITN/mcp-agent-orchestrator（SQLite WAL 持久任务历史/transcript）、jcastellobranco/multi-agent-orchestration（有界 DAG 执行器，每波最多 4 并发）。这些显示「本地单机多代理编排 = 持久任务账本 + 依赖 + 并发上限」是已被独立重复实现的一类需求。

### P6. pi 生态插件
- **pi-subagent**（badlogic/earendil-works）— https://github.com/earendil-works/pi-subagent（直接证据）
  - 形态：pi 全局扩展（`~/.pi/agent/extensions/subagent`）+ CLI（`~/.pi/agent/bin/subagent`），每个 subagent 在**独立 tmux 会话** + 独立 pi JSONL 会话中运行。
  - API：`subagent spawn --name --prompt [--file] [--provider --model --thinking] [--tools a,b,c] [--no-extensions --no-skills --no-prompt-templates --no-context-files]`；管理：`status <handle>`、`rename`、`send <handle> "…"`、`send --follow-up`、`wait`、`stop`、`list`；`/subagent` attach 子 TUI。
  - 行为：嵌套 subagent 禁用；子会话不加载 subagent skill；子会话在 `/reload` 后存活；父会话退出/被替换时运行中子会话 **suspend**（保留 transcript/metadata），恢复父会话后以完整历史 idle 重启；`stop` 永久删除。
  - 对照本设计：pi-subagent 是「可观测、持久化会话的单个委派」，但**无任务队列/DAG/预算/超时/重试/摘要模板**，且结果需 `wait`/attach（不是自动 digest 回传）。这与 DESIGN §1 的「subagent vs peer」边界一致；本设计复用宿主既有 `subagent` 工具而非 pi-subagent，属合理分工。
- **pi 扩展生态**（搜索摘要）：`pi.dev/packages` 收录 `pi-agent-config` 等；社区有 `@gotgenes/pi-subagents` 派生（"in-process sub-agent core for pi"）与 "Claude-Code-style dynamic workflows for Pi — fan a task out across 100s of subagents"（awesome-pi.site）。**未逐项核实其 API 与成熟度**。

---

## 工具包形态

### F1. LangGraph（库；持久执行 + HITL 参照）
- **URL**：https://docs.langchain.com/oss/python/langgraph/durable-execution 、https://docs.langchain.com/oss/python/langgraph/interrupts
- **形态**：Python/JS 图编排库（+ 商用 Agent Server/LangSmith Deployment）。
- **API 面**（直接证据）：
  - `StateGraph(State).add_node/add_edge`，编译时 `compile(checkpointer=..., store=...)`；`thread_id` 为检查点主键；`SqliteSaver`（本地文件）、`PostgresSaver`（生产）；Store 跨 thread。
  - `interrupt(payload, response_schema=...)` 在节点内暂停并把图状态存入 checkpointer，**无限期等待**；恢复用 `graph.invoke(Command(resume=...), config)`，恢复值成为 `interrupt()` 返回值；`response_schema`（Pydantic/TypedDict/dataclass）校验恢复输入（需 `langgraph>=1.2.12`）；并行分支同时 interrupt 时用 interrupt `id` 映射恢复。
  - 恢复时**节点从头重跑**（instruct 明确：interrupt 之前的代码会再执行一次）。
  - 文档警告：checkpoint 会无限增长，需定期 prune / 设保留策略；`MemorySaver` 重启丢全部状态；subgraph 有独立 checkpoint namespace，父图不立即看到子图变化。
- **对本设计的借鉴/反例**：
  - 借鉴：HITL 的「暂停即持久化 + 带 schema 的恢复输入」；「恢复时节点重跑 → 节点内副作用必须幂等」是对本设计「重试安全闸」与 auto-captured 语义的有力论据。
  - 反例：全量 state snapshot（Postgres/SQLite）对本地单机是重资产，且增长无界（本设计用按 task 的 result.json + 指针，体量可控）；无内置并发预算/task 级租约/超时。

### F2. CrewAI（库；任务/依赖/guardrail 参照）
- **URL**：https://docs.crewai.com/en/concepts/tasks
- **形态**：Python 多代理库（Crews + Flows）；可 JSONC/YAML/code 定义。
- **API 面**（直接证据）：
  - `Task(description, expected_output, agent, context=[Task...], async_execution, human_input, output_file, output_json=Model, output_pydantic=Model, guardrail(s), guardrail_max_retries(默认3), callback)`；`context` 声明依赖并**拒绝前向引用**；`Process.sequential|hierarchical`；Flows 事件驱动（`@start/@listen/@router`，来自搜索摘要）。
  - `TaskOutput`：`raw`、`json_dict`、`pydantic`、`summary`、`agent`、`messages`；guardrail 返回 `(bool, output|feedback)`，失败会带反馈让 agent 重试（上限 `guardrail_max_retries`）；支持函数式/LLM 式/DecisionGuardrail（阈值概率、fail-closed）。
  - `max_retries` 已弃用，统一用 `guardrail_max_retries`。
- **借鉴**：`output_pydantic` + guardrail 校验 + 有限重试，正是本设计 `result.json` 校验 + `maxAttempts` 的上游范式；**但它把「输出校验失败重试」与「执行失败重试」合并为一个计数**，而本设计分成 `invalid_result`/`execution`/`maxAttempts` 两类，更清晰（这是本设计优于 CrewAI 的点，保留）。
- **反例**：无任务账本/租约/跨进程恢复（memory 层持久化以 README 提及 checkpointing 为准，未核细节）；无并发预算 key。

### F3. OpenAI Agents SDK（库）
- **URL**：https://openai.github.io/openai-agents-python/sessions/ 、https://openai.github.io/openai-agents-python/handoffs/ 、https://openai.github.io/openai-agents-python/guardrails/
- **形态**：Python/JS 库（Agent + Runner）。
- **API 面**（直接证据）：
  - `Agent(name, instructions, tools, handoffs, guardrails)`；`Runner.run(agent, input, session=..., run_config=...)`；handoff 在单次 run 内完成（搜索摘要）；guardrails 分 input/output/tool 级。
  - `SQLiteSession(id, db_path)`（本地文件）/`AsyncSQLiteSession`/`RedisSession`/`SQLAlchemySession`/`MongoDBSession`/`DaprSession`/`OpenAIConversationsSession`；session 自动保存 user/assistant/tool 调用与输出；`SessionSettings(limit=N)`/`session_input_callback` 限制历史；`OpenAIResponsesCompactionSession` 自动压缩。
  - 中断恢复：`result.interruptions` → `state = result.to_state()` → `state.approve(...)` → `Runner.run(agent, state, session=session)`；文档警告：审批等待期间不要用同一 session 开另一 run；取消/超时可能留下「有 tool call 无 tool result」的残缺历史；恢复可 `RunState.from_json()`（session 文档）。
  - JS 仓库列出：agents、handoffs、guardrails、sessions、human-in-the-loop、tracing（搜索摘要）。
- **借鉴**：`RunState` 序列化 + `approve/reject` 是「人工介入后继续」的最小完整 API 形状；「取消后可能丢 tool result」提醒本设计：`delivered → timed_out` 时 worker 可能仍写了半截产物，恢复时必须按 attempt 隔离（本设计已有）。
- **反例**：无任务 DAG/队列/并发预算/租约。

### F4. Temporal（服务 + SDK；重试/超时/持久执行参照）
- **URL**：https://docs.temporal.io/encyclopedia/retry-policies 、https://docs.temporal.io/durable-execution
- **形态**：自托管/云服务 + 多语言 SDK；Workflow（确定性、事件历史回放）+ Activity（非确定、带重试）。
- **API 面**（直接证据）：
  - Retry Policy 声明式：`InitialInterval=1s`、`BackoffCoefficient=2.0`、`MaximumInterval=100×Initial`、`MaximumAttempts=∞`、`NonRetryableErrors=[]`；`ApplicationError(non_retryable=True)` 或 `type` 列入 Non-Retryable；可对单个错误覆盖 next retry delay；超时：Activity 的 Schedule-to-Close/Start-to-Close/Heartbeat，Workflow 的 Execution Timeout。
  - 默认行为：Activity 自动无限重试；Workflow 默认不重试（因为确定性 replay）。事件历史中 Activity 未完成前不写 `ActivityTaskStarted`，用 Describe API 查 attempt 计数；失败 workflow 重试会用新 run id + `first_workflow_task_backoff`。
  - 崩溃恢复：Worker 崩溃后 Workflow Task 交给别的 worker（搜索摘要）；Activity 超时计一次失败尝试并重试。
- **对本设计的借鉴/反例**：
  - 借鉴：**错误分类（可重试/不可重试/按类型决定）**、**超时要分层**（本设计 lease（投递前）/deadline（投递后）只两层，可考虑 heartbeat 以区分「卡死」与「长任务」）、`Describe` 提供 pending attempt 计数（对应 `pi-orch task show` 的 attempt 展示）。
  - 反例：需要常驻 Temporal Service + 确定性 replay，与「本地单机文件账本」不匹配；Workflow 无重试默认值（说明「默认自动重试」必须慎用，正好支持本设计「peer 不自动重试、需 presence 证明」的保守取向）。

### F5. Inngest（服务/云；step 并发与限流参照）
- **URL**：https://www.inngest.com/docs/durable-execution/flow-control/concurrency
- **形态**：事件驱动持久工作流平台 + SDK（`inngest.createFunction({ id, triggers, concurrency }, async ({ event, step }) => ...)`）。
- **API 面**（直接证据）：
  - `concurrency: 10` / `{ limit: 2, key: "event.data.accountId" }` / 数组（最多 2 条约束，全部满足才启动）；`scope: 'fn'|'env'|'account'`（env/account 必须配 `key`，key 是 CEL 表达式）；`key` 变化只影响新入队任务。
  - 计数语义：只计**正在执行代码**的 step；`step.sleep/sleepUntil/waitForEvent/invoke` 等待期间**不占槽**；同一 function+key 内 best-effort FIFO，跨 key 兼顾公平；低并发积压应设 start timeout；并发不是限速（rate limiting 另设）；另有 throttling/debounce/幂等（搜索摘要）。
  - 失败重试 + 已完成 step 结果复用（memoization）。
- **借鉴**：**「等待不占槽」+「每资源 key 的并发上限」+「scope 共享」** 是本设计 `slot()` 与 `queueReason=budget:*` 的直接参照；本设计的 `hubAvail/maxParallel/peer_cwd/peer_hour` 实际就是多维度 concurrency constraints（Inngest 限制最多 2 条，本设计维度更多，需在实现里定义「检查顺序与全部命中才放行」）。
- **反例**：云平台/需服务端；无文件账本、无任务摘要/digest；并发约束上限 2 条。

### F6. Trigger.dev（服务/开源自托管；幂等键 scope + 命名并发参照）
- **URL**：https://trigger.dev/docs/idempotency 、https://trigger.dev/docs/concurrency
- **形态**：TypeScript 持久任务平台（task 定义 + trigger）。
- **API 面**（直接证据）：
  - 幂等：`childTask.trigger(payload, { idempotencyKey, idempotencyKeyTTL })`；`idempotencyKeys.create(key, { scope: "run"|"attempt"|"global" })`；`run` scope = `key+parentRunId`（默认，父任务重试不重复触发子任务）、`attempt` = `key+parentRunId+attemptNumber`（每次重试都再触发）、`global` = 裸 key；默认保留 30 天；**失败 run 自动清除键**（成功/取消保留）；重复触发返回原 run handle；上限 2048 字符（create 得 64 字符 hash）。
  - **关键警示（原文）**：幂等键只去重 trigger，不使 `run()` 内部幂等；副作用必须用 provider 的幂等键（用 `ctx.run.id` 派生，重试不变）；无法幂等的副作用「先记 in-progress 再记 done」仍有窗口，需查证或交人工。
  - 并发（搜索摘要）：`concurrencyLimit()` 命名上限，`concurrencyKey` 每租户/资源限流，队列 TTL 限制排队时长；run 失败从头重试；提到的 subtask 重试也依赖 idempotency key 返回保存结果；OTel 可观测。
- **借鉴**：**scope 三档**是「attempt 级幂等键」最清晰的行业定义；本设计 `dispatch.idempotencyKey=<taskId>:<attempt>` 属于 `attempt` 语义（因为新 attempt 换新 `--id`）。Trigger.dev 的「失败清键、成功保留」与本设计「attempt 低位不覆盖高位 / result 写一次」方向一致，但**本设计 mailbox 读方去重台账只有 24h**，而 Trigger.dev 默认 30 天 —— 对跨天长任务/重试场景需注意窗口差异。
- **反例**：云/服务端；无本地文件账本；无摘要模板。

### F7. Restate（服务；journal/虚拟对象参照）
- **URL**：https://docs.restate.dev/foundations/key-concepts
- **形态**：持久执行运行时（单二进制 + 内嵌 KV store；SDK 多语言）。
- **API 面**（搜索摘要）：每个 handler 写 journal；失败重试时跳过已完成步骤（replay）；Virtual Objects 按 key 持有状态并**串行化**并发修改；持久虚拟队列做并发路由；flow control 并发上限（opt-in；rate limits/priorities 计划中）；等待人工审批不占算力；第三方指出 replay 非确定性/幂等键碰撞/虚拟对象 key 争用风险。
- **借鉴**：按 key 串行化 ≈ 本设计「同 cwd 活 peer ≤2 / 互斥 writeScope」的另一种实现；「等待不占资源」再次印证并发槽语义应只算活跃执行。
- **反例**：replay 模型不适合把 LLM 会话当工作流（非确定性）；需服务。

### F8. Prefect / Dagster（数据编排；仅搜索摘要）
- Prefect 3（https://www.datasops.com/blog/prefect-workflow-orchestration）：flow/task、retry policy、状态管理、动态 mapping（`.submit()/.map()`）fan-out、`task_concurrency_limit`、work pool/worker、result caching、artifact。
- Dagster（https://docs.dagster.io/guides/operate/managing-concurrency）：asset/job 并发实例上限（`max_concurrent_runs`）、**pool**（`default_limit: 3`）保护外部资源、run queue + pools + tag limits 组合；asset 依赖与分区/lineage。
- **借鉴**：「资源池（pool）+ 运行并发 + 标签级限流」三层与本设计「hub 槽 / subagent 并发 / 同 cwd」三层同构；Prefect 的「动态 fan-out」对应 `tasks[]` 批量派发。
- **反例**：面向数据管道，无 agent 会话/摘要/结果信封；需 daemon/DB。

### F9. AG2 / AutoGen 与 LlamaIndex Workflows（仅搜索摘要）
- AG2（https://github.com/ag2ai/ag2）：Classic 的 GroupChat/swarms/nested chats；v1.0 改为 Network（hub+channels），「not a drop-in upgrade」；内置 human-in-the-loop 暂停确认。
- LlamaIndex Workflows（https://developers.llamaindex.ai/python/workflows-api-reference/context/）：事件驱动 steps + Context（协调事件投递、跟踪 in-flight、全局 state store、serializer）；`Workflow(timeout=45.0, num_concurrent_runs=...)`；docs 提及 checkpoint 决策与重启后恢复。
- **借鉴**：事件驱动 vs 账本轮询的对照——本设计用「磁盘账本 + tick 扫盘兜底」而非事件总线，对本地单机是合理简化（少一个常驻进程）；LlamaIndex 的 `timeout` 默认 45s 提醒本设计「deadline 默认值应按 kind 分档」（本设计已分 subagent 20min / peer 60min）。

---

## 功能覆盖对照表

图例：✅ 原生支持；⚠️ 部分/间接/需外部补；❌ 无（或文档未见）；? 未核实。基于前文各来源，非评测。

| 产品 | 任务 DAG/依赖 | 队列/状态机 | 并发/限流 | 重试/超时 | 结果 schema/摘要 | 审计/可观测 | 人工介入 | 恢复/幂等 | 隔离/cwd |
|---|---|---|---|---|---|---|---|---|---|
| **pi-orchestrator（DESIGN.md）** | ✅ deps/优先级/深≤2 | ✅ 文件账本白名单状态机 + queueReason | ✅ 分层预算现算 + 背压 queued | ✅ 租约+deadline+错误分类+attempt | ✅ result.json(≤600字)+digest≤12行 | ⚠️ audit.log JSONL；无 trace | ⚠️ blocked 终态 + digest 请裁；**无恢复路径** | ✅ attempt CAS + `--id` + recover + tick 兜底 | ⚠️ cwd 隔离 + writeScope 仅提示；无 worktree |
| Claude Code | ❌ 模型自行委派 | ❌ 无任务队列 | ⚠️ 并行/teams（实验） | ⚠️ maxTurns；无租约/重试 | ⚠️ 只回 summary | ✅ hooks 事件 + transcript | ✅ permissionMode/approval/hooks deny | ⚠️ session resume；无任务级幂等 | ✅ `isolation: worktree` + tools 限制 |
| Codex CLI | ❌ | ❌ | ✅ `max_concurrent_threads_per_session` | ❌ | ⚠️ 汇总为最终答复 | ✅ `/subagents` 活动/线程 | ✅ approval 浮层带来源线程 | ❌ | ✅ 继承父 sandbox/approval |
| OpenCode | ❌ | ❌ | ✅ subagent 权限 + `steps` | ❌ | ⚠️ 子空闲报告 | ✅ plugin hooks/events | ✅ allow/ask/deny | ❌ | ✅ 子会话独立上下文 + 权限规则 |
| pi-subagent | ❌ 单任务、嵌套禁用 | ⚠️ handle/status | ❌ | ❌ | ⚠️ durable result+wait | ✅ status/list/attach | ⚠️ send/--follow-up | ✅ 父退出子 suspend、父恢复重启 | ✅ tmux + 独立 JSONL + 工具白名单 |
| MCP task-orchestrator | ✅ 依赖图 + note gate | ✅ queue→work→review→done | ? | ⚠️ 门禁阻塞；无租约证据 | ✅ note schema 服务器校验 | ⚠️ 数据卷/HTTP API | ✅ review/accept 阶段 | ✅ 持久化，新会话读状态 | ? |
| LangGraph | ✅ 图/子图/并行分支 | ✅ 超步 + checkpointer | ⚠️ 外挂 | ⚠️ 自写；无租约 | ✅ typed state + response_schema | ✅ LangSmith trace | ✅ interrupt + resume（带 schema） | ⚠️ thread 恢复；节点重跑需幂等；checkpoint 无界 | ❌ |
| CrewAI | ✅ `context` 依赖（禁前向） | ⚠️ sequential/hierarchical | ✅ `async_execution` | ⚠️ `guardrail_max_retries`（默认 3） | ✅ TaskOutput raw/json/pydantic + guardrail | ⚠️ verbose/callback | ✅ `human_input` | ⚠️ checkpointing（未核实） | ? |
| OpenAI Agents SDK | ❌（handoffs/agents-as-tools） | ⚠️ Runner turn + session | ⚠️ | ⚠️ guardrails；无租约 | ✅ output_type + guardrails | ✅ tracing | ✅ interruptions + `to_state()/approve` | ✅ 多种 Session；取消后可能缺 tool result | ❌ |
| Temporal | ✅ 代码即工作流 | ✅ 事件历史 + 任务队列 | ⚠️ task queue/worker 级 | ✅ Retry Policy(∞, 2.0)+多类超时+非重试错误 | ⚠️ 代码定义 | ✅ Event History + Describe | ⚠️ 信号/更新等外部输入 | ✅ 持久执行 + replay；确定性约束 | ❌ |
| Inngest | ⚠️ step/事件 fan-out | ✅ step memoize + 队列 | ✅ step 级 concurrency+key+scope（≤2 条） | ✅ 重试/step 超时/start timeout | ⚠️ step 返回值 | ✅ trace/run 检视 | ⚠️ `step.waitForEvent` | ✅ 步骤复用 + 幂等键 | ❌ |
| Trigger.dev | ⚠️ 子任务 trigger/batch | ✅ runs + 队列 TTL | ✅ 命名 `concurrencyLimit` + `concurrencyKey` | ✅ maxAttempts / 队列 TTL | ⚠️ run 返回值 | ✅ OTel（摘要） | ⚠️ waitpoint（未核实） | ✅ 幂等键 scope run/attempt/global，TTL 30d，失败清键 | ❌ |
| Restate | ✅ handler 内调用 | ⚠️ Virtual Object per-key | ✅ 并发限制 + 虚拟队列 | ✅ 自动重试，跳过已完成步 | ⚠️ | ✅ journal | ✅ 等待审批不占算力 | ✅ journal replay；非确定性/键碰撞风险 | ❌ |
| Prefect / Dagster | ✅（数据管道） | ✅ flow/run | ✅ pool/limit/queue/标签 | ✅ retry policy | ⚠️ | ✅ UI/lineage | ⚠️ | ✅ 缓存/重跑 | ⚠️ work pool/容器 |

**横向观察**（推断，非单一来源结论）：
1. 没有任何一个「coding agent 插件」同时具备「DAG + 持久状态机 + 分维度并发预算 + attempt 级幂等 + 摘要 digest」；最接近的不是 Claude Code/Codex/OpenCode，而是 MCP 层的 task-orchestrator/agent-hub 与持久执行框架。
2. 「持久执行框架」的共性可提炼为 6 条：错误分类（可重试/不可重试）、超时分层（排队/执行/心跳）、attempt 级幂等 + 外部副作用幂等提示、并发按资源 key 且等待不占槽、可恢复暂停（人工介入不是终态）、事件/步骤级可审计。
3. 「插件形态」的共性可提炼为 4 条：权限/沙箱由宿主强制且子代理继承、worktree/独立会话隔离、hooks 生命周期可观测、模型按 description 自选委派（无编排语义）。

---

## 对本设计的启示

### 一、与 DESIGN.md 一致、值得保留的取向（不冲突）

1. **薄插件 + 账本 SSOT + 只通过宿主通道投递**：外部产品里凡是「把编排逻辑塞进 prompt/模型自选」的（Claude Code/Codex/OpenCode/pi-subagent）都缺可重放状态；凡是把编排做成服务的（Temporal/Inngest/Restate/Docker 的 task-orchestrator）都违背「本地单机、零常驻」。DESIGN §0 的定位是两者之间唯一的空白点。
2. **投递 ≠ 完成；result 为唯一真源 + attempt CAS**：与 Trigger.dev「幂等键只管触发、不管 run() 内部」、Temporal「Activity 未完成不写 started 事件」、agent-hub「leased fenced Run」相印证。保留。
3. **queued 不是 failed、预算不足留 queueReason**：与 Inngest「无槽则入队等待」、Trigger.dev「concurrency 上限排队」一致；DESIGN §3.4 的分维预算对应 Dagster 的 run queue + pool + tag limits 三层，维度设计合理。
4. **错误分类 + 保守重试（peer 不 abort、需 presence 证明）**：Temporal 明确不默认重试 Workflow；LangGraph 明确「恢复时节点从头重跑」；二者都说明「自动重试前提是幂等/无副作用」。DESIGN 的「防重复执行安全闸」（§3.5）方向正确且比多数外部产品更保守——这是优点，不应为了"对齐"而放松。
5. **digest 固定行数/长度 + 主会话只留指针**：CrewAI `TaskOutput.summary`、Codex「只回摘要」、Claude Code「description 占上下文、需裁剪」都指向同一约束；本设计把摘要上限硬编码（≤12 行/140 字符/2.5 KiB）是最严格的，保留。

### 二、外部参照暴露的缺口/风险（**建议在 DRAFT-API.md 里裁定**，未必冲突，但需明确）

1. **`blocked` 是终态且不可逆，但外部所有框架都把「等人工」实现为可恢复暂停**（LangGraph `interrupt`+`Command(resume)`、OpenAI Agents SDK `to_state()/approve`、CrewAI `human_input`、Restate「等待审批不占算力」、task-orchestrator「review/accept 阶段」）。DESIGN §3.1/§3.2 把 `blocked` 列为终态、且 digest 里用 `blocked:` 行「请主会话/人裁」——**人裁之后如何继续这条 task 没有状态迁移定义**。建议二选一并写入状态机白名单：
   - 方案 A（推荐，改动小）：把 `blocked` 视为**非终态**（或终态但允许 `blocked → queued` 且要求 `actor=主会话/用户` 且写 audit 的 decision 字段），并给 task 增 `blocked: { needs: string, resumeSchema?: object }`，恢复时新 attempt 沿用 taskId（`<taskId>:a2`）；digest 里给出结构化 `needs`。
   - 方案 B：`blocked` 保持终态，人裁后由主会话新建后续 task（需在 digest 里明确「请新建 task tNN' 引用 tNN」），避免「终态不可逆」与「等裁」语义打架。
2. **并发槽是否把「已投递、等待 worker 中」计入**：Inngest/Restate 明确「等待/睡眠不占执行槽」。DESIGN 的 `slot()` 现算的是 hub 活会话/peer 进程/子代理并发，其中 hub 活会话与 peer 在 `delivered` 等待期**确实占着进程/配额**（peer 是真实进程、hub `MAX_LIVE` 按会话数），所以不宜照搬 Inngest；但 subagent 侧「已投递未完成」是否算活、`leased` 未投递是否占槽需要明确公式（建议在 `budget.mjs` 注释/文档写死：`hub 槽 = liveHubSessions`；`subagent 并发 = 本编排已 dispatched 且未终态（delivered 计、leased 不计）`）。
3. **幂等窗口差异**：本设计依赖 mailbox `--id` 读方 24h 去重 + attempt 新 id；Trigger.dev 默认幂等键保留 30 天、失败清键。长任务跨天重试（deadline 60min、但人工/重试链可能更久）时，**24h 之外重投同一 `--id` 会被 mailbox 当新件**。缓解：`--id` 含 `goalId` 前缀已保证不会与别的 goal 冲突；真正需要防的是「同一 attempt 在 24h 后重发」（DESIGN §3.5 说重试必换 attempt，所以同 attempt 重发只应出现在补投/恢复，建议补投路径在 audit 里记 `resend` 并在 `pi-orch recover` 时只补投 `delivered` 且未超 deadline 的，不补超时件），风险有限但应写明。
4. **`writeScope` 只是「互斥域提示」**：Claude Code/Codex/OpenCode 都强调权限与隔离由宿主强制（worktree/沙箱/权限规则）；DESIGN 的 `writeScope` 仅提示编排裁决，没有强制隔离。若两个 subagent 并行改同一仓库，仍可能冲突。建议：M0 文档明确「并行写任务须声明不相交 writeScope，否则编排器应串行/降级为单并发」；M1 可考虑给 `kind:subagent` 加 `isolation:"worktree"` 透传（若宿主支持）或要求同仓写任务串行。
5. **「输出校验失败」与「执行失败」的重试计数应分离**（CrewAI 把 guardrail 失败并入重试）：DESIGN 已有 `invalid_result` 错误类，建议 result 校验失败默认**不自动重试**（除分类型声明为可重试），且 `acceptance` 检查失败建议归入 `blocked`/`failed` 而非 `attempt` 重试（避免「结果格式不对」被当成重新干活）。可在 result 信封加 `checks.gate=fail` 时是否可重试的说明。
6. **结果信封建议增补两个可选字段**（均为加法、不改协议版本号之外的既有字段语义）：
   - `sideEffects: "none"|"idempotent"|"applied"`（参考 Trigger.dev「副作用幂等」警示）：让编排器判断该任务能否安全重派（`applied` 且非幂等 → 不自动重试，转 blocked）。
   - `needsResumeSchema?: object`（参考 LangGraph `response_schema`）：`blocked` 时告诉主会话/人需要回答什么，便于 digest 一行内给出结构化 `needs`。
7. **`auto-captured` 的语义风险**：OpenAI Agents SDK 文档明确「取消/超时可能留下有 tool call 无 result 的残缺历史」「审批等待期不要开另一个 run」。这支持本设计「auto-captured 用最后一段 assistant 文本 + `verification:auto-captured` + digest 标 `unverified`」的 conservative 做法；建议 digest 对 unverified 任务**强制前缀**（如 `- t03 done? (unverified): …`），并在 `orch_status --json` 里单列未复核计数，避免主会话误当已验证结论。
8. **超时分层可考虑 Heartbeat（M1）**：Temporal 有 Start-to-Close/Schedule-to-Close/Heartbeat；本设计只有 lease（投递前）与 deadline（投递后）。peer 任务 60min deadline 期间若 worker 已死（hub 会话消失）当前只能在 deadline 后判 `timed_out`；若 peer-agent 有 presence/`hub state`，可在 tick 中提前发现会话消失并标 `delivered → failed/timed_out`（DESIGN §3.5 仅在重试前检查 presence）。列为后续可选增强。
9. **任务的「上游产物作为输入」**：CrewAI `context=[Task]` 把上游输出喂给下游；本设计 `deps` 仅表依赖满足顺序。建议在 `plan` 时生成下游 brief 时允许引用 `taskIds` 的 result 指针路径（`ledger/tasks/<id>/result.json` + ≤600 字摘要），**只传指针不传全文**，以符合 §4 上下文约束。这是增补。

### 三、明确的「不建议照搬」

- 不要引入 LangGraph 式全量 state snapshot/checkpointer 或 Temporal 式确定性 replay：与「文件账本、按 task 独立 result、按需 show」相悖，且增长无界。
- 不要引入 Inngest/Restate 式常驻服务/事件总线：DESIGN 用 `tick` 扫盘 + mailbox 唤醒兜底已够，少一个进程。
- 不要为对齐 Inngest 的「等待不占槽」而把 peer 会话从 hub `MAX_LIVE` 预算里剔除：peer 是真实进程，hub 槽必须按会话数算。
- 不要把 `writeScope` 当安全边界；不要依赖模型自选委派（Claude Code/Codex/OpenCode 的共同弱点）。

### 结论：对本设计 API 与功能覆面的建议

- **与 DESIGN.md 是否冲突**：未发现与 DESIGN.md 既有冻结口径（协议版本、mailbox contractVersion 2、peer-agent SPAWN_API_VERSION 1、状态根归属）冲突的外部事实；外部参照整体**支持**「薄编排插件 + 本地文件账本 + 复用宿主通道」的选型。
- **值得增补/需裁定**（按优先级）：
  1. **P0**：`blocked` 终态与「人裁后恢复」的语义冲突——在状态机白名单/API 草案里明确「可恢复 pause」或「blocked=终态+新 task」二选一。
  2. **P0**：`slot()` 公式写死（leased 是否占槽 / delivered 是否占 subagent 槽），避免实现分歧。
  3. **P1**：`writeScope` 文档定性为「提示、非隔离」，并行写任务默认串行或要求不相交 scope；M1 评估 worktree 透传。
  4. **P1**：result 信封加法字段 `sideEffects` / `needsResumeSchema`；`checks.gate=fail` 的重试策略明确化。
  5. **P1**：digest 对 `verification:auto-captured` 强制 `unverified` 前缀；`orch_status --json` 单列未复核数。
  6. **P2**：长幂等窗口（24h 之外补投）在 audit 记 `resend`、recover 只补未超 deadline 的 delivered 件；peer 会话消失的提前探测（heartbeat/presence tick）。
  7. **P2**：`plan` 生成下游 brief 时支持引用上游 result 指针（只传指针+摘要）。

---

## 矛盾 / 缺失证据

- **未核实项（标注为 ? / 未查证）**：task-orchestrator 的并发/租约/隔离细节；CrewAI 持久化（checkpointing）细节；Trigger.dev waitpoint/HITL、payload schema、队列 TTL 具体数值；Inngest start timeout/幂等键 TTL 具体值；OpenCode prompt hook 的完整列表；Claude Code slash commands 单页（未单独抓取，仅 hooks 文档提到 `UserPromptExpansion`）；Aider 官方多代理能力的直接文档（仅第三方对比）；pi 生态其它插件（awesome-pi 条目）的 API 与成熟度；OpenAI Swarm（已被 Agents SDK 取代，本次未检索，报告中未使用）。
- **来源矛盾/差异**：Claude Code agent teams 的「已知限制」在搜索摘要与第三方博客中被反复提及（恢复/协调/关闭），但官方页只抓到搜索摘要，未逐条核对；Temporal 文档说「最大尝试=0 视为无限」同时又说「默认=0」，不同页面表述需以官方页为准（已引原页）。OpenCode 文档注明 V2 的 `request` 字段「会话运行器保留但尚未随模型请求发送」，说明其配置面存在未生效字段（提醒：不要拿参考产品的「配置字段存在」当作「能力已生效」）。
- **对本设计的事实性核查限制**：DESIGN.md 引用的本地包现状（`pi-mailbox` contractVersion 2 / `pi-peer-agent` `MAX_LIVE=3` 等）本轮未读源码，直接沿用 DESIGN.md 陈述，不作为独立验证。

## 后续建议（Next steps）

1. 由 DRAFT-API.md 的 owner 就「blocked 恢复语义」「slot() 公式」「writeScope 非隔离」三点给出裁决，写回 DESIGN.md §3.2/§3.4 或 API 草案。
2. 若要进一步核实，优先抓：task-orchestrator wiki 的 API/并发/恢复页、Trigger.dev 的 waitpoint（HITL）文档、Inngest 的 start timeout 文档。其余来源已足够支撑当前结论。
3. 无需照搬任何外部框架；M0 按 DESIGN §5 实施，仅在 result 信封留 `sideEffects`/`needsResumeSchema` 两个可选字段的扩展位（与 protocolVersion 1 兼容）。
