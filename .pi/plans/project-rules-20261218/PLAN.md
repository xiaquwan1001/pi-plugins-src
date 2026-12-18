# PLAN —— `pi-project-rules` 插件设计（2026-12-18，已并入 peer 评审）

> 状态：设计稿（先定形，未实现）。范围：项目自注册「规则」+ 高危/敏感/不可撤销操作前的准则阅读引导 +
> 规则撤下/放宽需用户显式批准；与 pi-hub、跨项目门禁（`~/cross-project-gate`）、pi-mailbox / pi-peer-agent 协同。
> 同类调研见 `RESEARCH.md`；peer 独立评审见 `PEER.md`（已采纳：磁盘 receipt 不当作授权、读文档证据取活跃上下文、
> 项目信任门、hub confirm 必带超时、子代理旁路如实登记）。

## 1. 联网调研：同类插件与缺口

| 项目 | 形态 | 覆盖 | 与本设计的缺口 |
|---|---|---|---|
| `@gotgenes/pi-permission-system`（原 `MasuRii/pi-permission-system`） | pi 扩展；allow/ask/deny 规则 + authorizer 链 + 审批 UI | 工具级权限、项目分层覆盖、deny 硬边界、无 UI 即 deny | 规则是「工具能不能调」，不是「项目自己的操作准则文档」；没有「执行前必须先读准则」；撤规则就是改配置，无人类批准门 |
| `pi-permission-classifier` / `pi-permission-model-judge` | 附着在 permission 扩展上的 ask 自动裁决 | 轻模型判 ask | 判的是 allow/deny，不引导阅读、不管规则撤下 |
| `BlaisedEstais/ai-agents-irreversible-guard` | PreToolUse hook（Claude/Codex/通用） | 两层：不可逆硬停 + 可恢复自确认（`# cg-ack`），衰减摩擦 | 危险类型是内置静态表，非项目可注册；无准则文档阅读门；无撤下审批 |
| `roboticforce/agent-guardrails` | Claude Code 策略模式 | terraform/db/k8s 硬块 | 同上，偏内置基础设施命令 |
| `governagents.io` | 代理/策略引擎 + 审批 + 临时凭据 + 审计 | 组织级审批闭环 | 不是 pi 插件、需外部服务/凭据面；项目「准则阅读」不在模型内 |
| Codex `guardian/policy_template.md` | 模型判不可逆风险 | 风险裁决 | 语义判断，不是确定性规则注册表 |
| `nanatsusaya/agent-project-rules` / `AGENTS.project.md` | 纯 Markdown 规范 | 项目约定 | 不可机检、不可拦截，靠模型自觉 |

**结论：缺口部分成立。** 没找到同时具备 ①项目内可注册的机械 matcher ②「先读准则再放行」状态机 ③规则撤下/放宽需
用户显式批准且可机检 ④pi-hub 审批通道 + mailbox/peer 协同 的 pi 插件。最接近的是 `pi-permission-system`
（工具权限与审批 UI），本插件复用其思路（无 UI 即 fail-closed、项目层配置、子代理 ask 转发）但判据放在
**项目规则 + 准则文档**上，不做成第二套权限系统。

## 2. 形态与边界（沿用 `cross-project-gate/docs/PROBLEM-SHAPE.md` 的口径）

- **规则与判据的单一真源 = 确定性 CLI/库 `project-rules`**（三态 0 PASS / 1 FAIL / 77 仅 SKIP / 2 用法或环境错，
  JSON receipt）；即使没装 pi 扩展，项目 verify/pre-push/CI 也能检查「规则没被悄悄撤下/放宽、准则没被改」。
- **pi 扩展 = 可选写前拦截层**：`tool_call` 匹配规则 → 输出「先读准则」/「需人工批准」；核心匹配/哈希在
  `src/engine.mjs` 纯函数，CLI 与扩展共用同一实现（防两份判据漂移）。
- **不做常驻服务**；不新增 pi-hub 协议端点（v1 复用既有扩展 UI confirm 通道）；mailbox 只做会话间通知，
  **不是审批权威通道**。
- **信任门**：项目规则只在 pi 原生项目信任成立时生效（加载前查项目信任，不自造 trust）；注册表/schema 校验失败
  整份 fail-closed。
- 依赖复用：`pi-plugin-kit`（atomic write/日志/agentDir）、`pi-file-write-guard`（写保护叠层）、
  `pi-mailbox`（`mailbox-send` / contract）、`pi-peer-agent`（拉 peer）、`pi-hub`（rpc UI 桥）。

## 3. 项目规则长什么样

项目内声明（随仓库走，可 review）：

```
<repo>/.pi/rules/registry.json       # 规则注册表（机器可读）
<repo>/.pi/rules/docs/*.md           # 每条的准则/操作手册（人工可读；允许仓内相对路径，须 realpath 在仓库内）
```

```jsonc
{
  "schema": "pi-project-rules/1",
  "version": 1,
  "revocation": { "policy": "human-required" },
  "rules": [{
    "id": "npm-publish",                  // ^[a-z][a-z0-9-]{1,63}$，仓内唯一
    "title": "npm 发布/回滚",
    "enabled": true,
    "doc": { "path": ".pi/rules/docs/npm-publish.md", "sha256": "<64hex>" },
    "match": [                            // OR；路径 realpath 规范化后匹配
      { "tool": "bash", "commandRegex": "(^|[;&|]\\s*)npm\\s+publish\\b" },
      { "tool": "write", "pathGlob": ".github/workflows/publish*.yml" },
      { "tool": "edit",  "pathGlob": ".pi/rules/**" }
    ],
    "action": "read_doc_then_confirm",    // read_doc | confirm | read_doc_then_confirm | block
    "approval": { "timeoutMs": 120000, "failClosed": true },
    "reason": "发布与回滚影响面大，先读 runbook"
  }]
}
```

- matcher 统一对象，`tool ∈ {bash, write, edit, read, *, <toolName>}`；bash 用 `commandRegex`（长度/复杂度上限，
  拒绝回溯灾难；`--help/--dry-run` 等放行）、路径类用 `pathGlob`、其他工具 `toolName`/`args` 精确键。
- `doc.sha256` 与现算不一致 ⇒ 视为规则变更（需重新批准/重读），不自动放行；文案给修法。
- **默认 meta 规则（不可撤下）**：对 `.pi/rules/**` 的 write/edit，及 bash 中 `rm/mv/重定向/sed -i` 改规则面的命令，
  一律按「规则变更需人类确认」处理。
- 未注册的危险命令**不**由本插件处理（避免与 `pi-permission-system` 重复）；可提供 opt-in 起始模板。
- 本机配置 `~/.pi/agent/project-rules/config.json` 只放开关注开关/超时/审批通道，不放项目规则（避免双真源）。

## 4. 撤下/放宽需用户显式批准（核心，采纳 peer 修正）

**单调性判据**（CLI 计算，扩展只读结果）：对比候选注册表与上次会话基线/审批台账，逐条 classify：
`add` / `strengthen`（新增规则、扩大 matcher、提高 risk、换更严 action）→ 自动生效；
`remove` / `disable` / `weaken`（删规则、缩 matcher、降 risk、放宽 action、改 doc 内容）→ **必须**人类确认。

**批准形态（诚实版）**：不把磁盘 receipt 当授权凭证（同 uid 可伪造）。授权只存在于**当前进程内存**：

1. 规则变更写入被 `tool_call` 拦下，经 `ctx.ui.confirm`（TUI 直接；RPC 走 hub 既有
   `POST /v1/sessions/:id/ui/:uiId`，**必带扩展侧 timeout，默认 120s，fail-closed**）展示
   `oldSha256 → newSha256`、diff 摘要、受影响 rule id；用户确认后仅本进程记
   `{registrySha, ruleIds, approvedBy:"ui-confirm", sessionId, ts, nonce}`，允许**这一次**写入，写完重读校验。
2. 每次命中前把当前 registry+doc 哈希与本进程基线比较；会话中出现未经本进程确认的变更（外部脚本/子进程改写）
   ⇒ 整份规则进入 `TAMPERED`，受保护动作 fail-closed + `ui.notify` + 落审计。
3. 跨会话：`session_start` 发现哈希变化且 `<agentDir>/state/project-rules/approval-ledger.jsonl` 无匹配哈希的
   人类批准行 ⇒ 要求重新确认（无 UI 则受保护动作 fail-closed）。台账只作**提示与审计**，不是唯一授权依据。
4. 双保险：扩展拦 `.pi/rules/**` 写入；`project-rules validate|snapshot|diff|audit` 接进项目 verify /
   cross-project-gate，绕过扩展的直接编辑在提交/收尾闸变红（只报读数与漂移，不构成授权边界）。

**诚实边界**：扩展与 agent 同 OS uid 同权限，能改状态/配置、能读 hub token 自答 confirm、能卸插件、能起不经扩展的
`pi -p`/子代理。**同 uid 不存在机械可检的「人类批准」**；本方案定位「防误撤/防静默撤/留痕」，不抗蓄意对抗；
真隔离需另 uid/服务端/只读挂载/沙箱，列为 P2。

## 5. 命中规则 → 自动引导读准则（状态机）

`IDLE → NEED_READ → READ_OK → NEED_CONFIRM → ALLOWED(单次) / BLOCKED`：

1. 无命中 → 放行。
2. 命中 `read_doc`：从**当前活跃上下文**（会话条目/树，apply compaction 后）找该 doc 的 `read` 调用与
   toolResult：路径 realpath 相等、结果含**完整**内容（扩展自己读文件算 sha256 与尾部比对，拒绝 offset/limit
   截断）。找不到 ⇒ `block: true`，reason 给规则 id/reason + 准则绝对路径 + 「用 read 读全文再重试」。
3. `confirm` / `read_doc_then_confirm`：读完后再过一次**单次**人工 confirm（绑定
   `actionFingerprint = sha256(ruleId, docSha, toolName, canonical(args), sessionId, nonce)`，只放行该次调用，
   不产生「本会话免确认」态）。有 UI（tui/rpc）→ confirm；**无 UI（`pi -p`/`json`）→ 直接 block**（fail-closed）。
   hub rpc 无客户端/断连/超时 ⇒ 扩展 timeout 后拒绝，不悬挂。
4. `block`：无条件拦，只可用户批准后改规则。
5. 压缩/重启/切会话：`session_compact`/`session_start` 后按活跃上下文**重算**读取证据；读取证据被压缩挤出 ⇒
   自动降级回 `NEED_READ`（不靠「曾经读过」的磁盘标记）；可 `pi.appendEntry` 只写审计。doc sha256 变化 ⇒ 重读。
6. 不设自动衰减（衰减摩擦是 irreversible-guard 的选择；准则未读≠可放行）。

## 6. 与 pi-hub / mailbox / peer / 门禁的接口

| 对端 | 接口 | 说明 |
|---|---|---|
| pi-hub | 既有扩展 UI confirm 通道（`/v1/sessions/:id/ui/:uiId`，端点数 80 不变） | 审批弹窗随会话到手机/网页；扩展侧必带 timeout；v1 **不改 hub 协议**。P2 可加只读面板（`project-rules audit/status --json`） |
| 门禁 | `project-rules validate|snapshot|diff|audit --cwd <dir>`（三态）+ `selftest` 阴控 | ①schema+doc 哈希 ②快照/基线 diff 无线索漂移 ③审批台账对应行 ④fail-closed 读数；挂进项目 verify / cross-project-gate leg |
| pi-mailbox | `mailbox-send --pid/--session-id/--to-role` | 规则变更/待批请求/拦截事件通知人工所在交互会话与同 cwd peer；**绝不把 mailbox 消息当批准依据** |
| pi-peer-agent | `spawn_peer_session` / `pi-peer-agent` | 撤下/新规则评审拉平级会话；本轮已拉 peer `337733d4…` 评审并回流 `PEER.md`；不参与审批 |
| pi-file-write-guard | 相邻写保护 | 两门各自独立：write-guard 管未读覆盖，本包管规则面/危险操作，不共享状态 |

## 7. 风险与不防守的点（采纳 peer 排序）

1. **同 uid 共权**：可自批、卸插件、改设置/规则；v1 只能 fail-closed + 审计 + 漂移检测。
2. **执行面绕过**：bash 正则可被脚本文件/`python -c`/eval/编码/软链绕过；path matcher 只覆盖 write/edit。
3. **子代理/子进程不加载 ambient 扩展**：真实旁路；P1 需把规则包显式装进子代理或限制危险动作只在受控父会话。
4. **读文档 ≠ 理解**：只证明内容进过上下文，不防误读；高风险动作叠加 confirm。
5. **审批疲劳**：默认只把高危/不可逆纳入 `read_doc_then_confirm`，文案含哈希与影响面。
6. **依赖 pi 内部结构**（活跃上下文/条目形状）：需版本适配测试、失败 fail-closed。
7. **hub 无客户端/断连**：只能等超时拒绝；无人值守批处理被拦，需交互会话或人工先改规则（不给 agent 绕过口）。
8. **文档/哈希漂移**：会误拦，错误文案给修法。
9. **不是沙箱**：放行后仍可做真实破坏；本插件只管「是否执行/先看什么」。

## 8. 落地分期与验收

- **P0（MVP）**：`pi-project-rules` 新 workspace 包（kit 依赖）；`src/engine.mjs`（schema 校验/matcher/sha256/
  actionFingerprint）+ `bin/project-rules`（validate/snapshot/diff/audit/selftest）；扩展：`tool_call` 读文档门
  （活跃上下文证据）+ 单次 confirm（带 timeout）+ 规则面写拦截 + TAMPERED 检测；测试夹具含阴控
  （未批准撤规则必红、未读准则必拦、改 doc 1 字节需重读/重确认、截断 read 不算、无 UI 必 block、
  hub 超时 fail-closed、空夹具 SKIP 非 PASS）。
- **P1**：mailbox 通知、peer 评审接入、cross-project-gate leg 接线、子代理旁路口径落地。
- **P2**：hub 只读面板/元数据透传、起始规则模板、同 uid 真隔离方案、与 pi-permission-system 共存实测。

验收口径：`npm test -w pi-project-rules` 全绿且含 ≥6 条阴控；`project-rules selftest` rc=0；
手工夹具证明：未批准删规则 → 扩展拦截 + `diff` rc=1；用户 confirm 后通过；读准则前 block、读后放行、改 doc 再 block。
