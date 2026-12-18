# 同类插件调研（2026-12-18，联网搜索）

检索词：AI coding agent 不可逆操作护栏 / pi extension permission guard / project rules agent。
后端：Brave（Firecrawl 配额用尽 402）。来源 URL 与要点如下。

## pi 生态

- **@gotgenes/pi-permission-system**（原 MasuRii/pi-permission-system）
  - https://github.com/MasuRii/pi-permission-system
  - https://pi.dev/packages/@gotgenes/pi-permission-system
  - https://agenticcontrolplane.com/blog/pi-permissions-reference
  - allow/ask/deny 规则（工具、bash、MCP、skill、external directory），项目层可加 deny、authorizer 链（模型裁决链）、
    交互审批 UI；`hasUI=false`（pi -p/json）时 ask 直接 deny（fail-closed）；决策事件/审计。
  - 缺口：规则是权限允许/拒绝；没有项目「准则文档」与「先读准则」门；撤规则=改配置，无人类批准绑定。
- **pi-permission-classifier / pi-permission-model-judge**：附着在 permission 扩展的 ask 自动裁决，仍是 allow/deny。
- **awesome-pi.site extensions**（https://awesome-pi.site/extensions/）：同页还有「零 key 运行时护栏：拦破坏性命令/
  外泄，enforce project rules」类扩展，但为模式表、非项目注册+撤下审批；Claude Code 风格 auto mode 护栏同。
- **pi-mail / pi-agent-mail / pi-ext-agent-comms**：pi 会话间信箱/peer 通信，不含规则审批。
- **pi-peer-agent / pi-mailbox（本机）**：跨项目拉平级会话 + 文件信箱，可作本插件通知/协作面。

## 跨宿主/Hook 类

- **BlaisedEstais/ai-agents-irreversible-guard**（https://github.com/BlaisedEstais/ai-agents-irreversible-guard）
  - 两层护栏：不可逆硬停（rm -rf / DROP DATABASE / 删云项目）+ 可恢复项自确认（`# cg-ack: 理由`，摩擦随链式调用递减）；
    PreToolUse hook（Claude Code / Codex / OpenClaw）。危险类型内置静态表，非项目注册；无准则阅读；无撤下审批。
- **roboticforce/agent-guardrails**（https://github.com/roboticforce/agent-guardrails）
  - terraform/db/k8s/cloud 命令硬策略，Claude Code 向，真实事故样例；内置模式。
- **governagents.io**：代理式策略引擎 + 人工审批（Slack/邮件/电话）+ 短时凭据 + 离线可验证据链；外部服务/凭据面。
- **openai/codex guardian policy_template.md**（https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/guardian/policy_template.md）
  - 模型判「是否不可逆损害」+ 用户授权度；语义判断，非确定性注册表。
- 博客/清单（MEHADI.ME、DEV、Magellan Security）：只给 allow/ask/deny + 不可逆操作人工批准 + 沙箱/最小权限的通用控制项；
  提到 compaction 洗白审批、插件/仓库内技能可代答审批等风险（与本设计把批准 receipt 绑定哈希/单次/项目外状态一致）。

## 纯文档规则

- nanatsusaya/agent-project-rules、AGENTS.project.md 模板：项目约定文档，靠模型自觉，不可机检。

## 结论

同类覆盖「工具权限 allow/ask/deny」「内置危险命令硬停」「组织级审批服务」「纯文档规则」；
**没找到** pi 插件同时做到：项目内注册机械 matcher 规则 + 命中后强制先读准则 + 撤下/放宽需用户显式批准
（receipt 绑定内容哈希、项目外快照、门禁可检）+ hub 审批 UI + mailbox/peer 协同。设计见 PLAN.md。
