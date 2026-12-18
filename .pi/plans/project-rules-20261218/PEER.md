# PEER 设计评审：pi-project-rules（2026-12-18）

**Verdict（一句话）**：独特缺口**部分成立**——「命中规则先读准则文档（内容哈希绑定+压缩后重验）」与「规则撤下/降级需人类确认」在同类里确无现成等价物；但「审批后用后即焚 receipt 绑定规则 id+内容哈希」若落成**磁盘文件凭证**，在 agent 与插件同 uid、同可写盘的前提下**不可防伪**，只能降级为「进程内一次性授权 + 快照/漂移检测 + 审计台账」才诚实。

---

## A. 同类插件差异复核（联网核查 + 本地对照）

| 同类 | 已覆盖 | 我们不重复造 | 我们真有缺口 |
|---|---|---|---|
| `@gotgenes/pi-permission-system`（含 classifier / model-judge） | 工具/bash/MCP/skill 的确定性 allow/ask/deny；authorizer chain；每 agent 覆盖；ask 转发到父 UI；把 scope 导出给沙箱 | 规则匹配器形态、ask 流程、子代理 ask 转发 | 无「先读准则且读到的内容哈希要对」；无「规则/配置被撤下需人类确认」；ask 是一次性布尔，不绑定规则内容哈希 |
| `pi-permission-classifier` / `Codex guardian` | 轻量模型判风险，auto-approve/defer，失败偏保守 | 模型判风险层（我们不打模型牌，纯确定性） | 同上；模型判定不能替代「读准则」与「撤下审批」 |
| `ai-agents-irreversible-guard` | 两级停/自确认；不可逆操作要求用户下一条消息输解锁短语或自己敲命令；回放校验 | 不可逆动作分级与「用户亲手动作」思路 | 无项目内规则注册表、无准则文档读取门、无 hub/mailbox 协同；解锁短语不绑定规则 id/文档哈希 |
| `roboticforce/agent-guardrails` | PreToolUse 钩子硬拦 terraform/db/k8s 等危险命令 | 硬拦模式与事故样本 | 规则是脚本清单，无项目自注册/撤下审批/读文档流程 |
| `governagents`（SaaS） | 公司级 policy、人工审批、过期密钥、留证 | 审计与留证概念 | 不是本机 pi 插件；无本地确定性三态 CLI、无「项目内规则」与 hub 通道 |

**结论**：
1. 「项目内注册规则 + 三态确定性门禁」是本地集成位，不是新发明（upstream-gate 已是同形状）。
2. **真实缺口 A**：`tool_call` 拦截后强制「读准则文档」并可机检（读取结果覆盖全文、sha256 匹配、压缩/换会话后失效重读）——同类只到 allow/ask/deny。
3. **真实缺口 B**：规则的删除/禁用/放宽（loosening）必须人类批准，agent 不能自撤。同类均未把「规则文件变更」当受保护写操作。
4. **半真缺口 C**：「一次性 receipt 绑定 rule id + 内容哈希」作为文件机制**不成立**（见 B2/风险 1）；作为**进程内单次授权 + 审计记录**才是真价值。

---

## B. 设计草案评审与细化

### B1. 规则注册表 schema 与位置

- **位置（项目内，随仓版本化）**：`<repo>/.pi/rules/registry.json`；准则文档默认 `<repo>/.pi/rules/docs/*.md`，也允许仓内任意相对路径，但必须 realpath 在仓库根内、普通文件、≤256 KiB。
- **全局策略**：`~/.pi/agent/project-rules/config.json` 仅放「是否强制门禁/超时/审批通道」等本机开关，不放项目规则（避免两份真源）。
- **加载条件**：插件全局装载；项目规则只在 `ctx.isProjectTrusted()` 为真时生效（复用 pi 项目信任门，不要自己造 trust）。
- **schema（`schema: "pi-project-rules/1"`）**：

```json
{
  "schema": "pi-project-rules/1",
  "version": 1,
  "revocation": { "policy": "human-required" },
  "rules": [{
    "id": "npm-publish",                  // 仓内唯一，^[a-z][a-z0-9-]{1,63}$
    "title": "npm 发布/回滚",
    "enabled": true,
    "doc": { "path": ".pi/rules/docs/npm-publish.md", "sha256": "<64hex>" },
    "match": [
      { "tool": "bash", "commandRegex": "(^|[;&|]\\s*)npm\\s+publish\\b" },
      { "tool": "write", "pathGlob": ".github/workflows/publish*.yml" },
      { "tool": "edit",  "pathGlob": ".pi/rules/**" }
    ],
    "action": "read_doc_then_confirm",     // read_doc | confirm | read_doc_then_confirm | block
    "approval": { "timeoutMs": 120000, "failClosed": true },
    "reason": "发布与回滚影响面大，先读 runbook"
  }]
}
```

- **matcher 形态**：统一对象，`tool ∈ {bash, write, edit, read, *, <toolName>}`；`bash` 用 `commandRegex`（长度/复杂度上限，拒绝回溯灾难），路径类用 `pathGlob`（对 realpath 规范化后匹配，防 `..`/软链逃逸），其他工具用 `toolName`/`args` 精确键。多 matcher 是 OR；同一规则所有字段必须通过 schema 校验，**校验失败整份注册表 fail-closed**（受保护动作拦截并提示）。
- **校验双实现**：核心匹配/哈希逻辑放插件 `src/engine.mjs` 纯函数；CLI `project-rules`（Node，同仓 bin）只 import 它，避免 TS/Python 两份判据漂移。文档 `doc.sha256` 必须与文件现算一致，否则视为规则需重新审批（不自动放行）。

### B2. 撤下/禁用/放宽规则的批准流程（含防绕过与诚实边界）

**批准流程（推荐）**：
1. 规则注册表与文档路径纳入**受保护写操作**：插件在 `tool_call` 拦截 `write/edit` 命中 `.pi/rules/**` 以及 `bash` 命中路径/改写命令；命中即走「人类确认」——经 `ctx.ui.confirm`（TUI 直接；RPC 走 hub 现有 `/v1/sessions/:id/ui/:uiId`），文案必须列出 **oldSha256 → newSha256、具体 diff 摘要、影响的 rule id**。
2. 确认通过后，只在**本进程内存**记录 `{registrySha, ruleIds, approvedBy:"ui-confirm", sessionId, ts}`，允许这一次写入；写入完成后重读校验，记录审计日志。**不写「以后都允许」的磁盘 token**。
3. 会话启动/每次命中前，把当前 registry+doc 的哈希与**进程内基线**比较：会话中若出现未经本进程确认的变更（如外部/子进程/脚本改写），整份规则进入 `TAMPERED`：受保护动作 fail-closed、`ui.notify` 报错、写 `<state>/project-rules/audit.jsonl`。
4. 跨会话：上次退出后注册表被改，下次 `session_start` 发现哈希变化且无 `approval-ledger.jsonl` 中匹配哈希的人类批准记录 ⇒ 弹确认（无 UI 则对受保护动作 fail-closed）。批准记录用于**提示与审计**，不作为唯一授权依据。

**防绕过做不到的（必须写进 README）**：
- agent 与插件**同 uid**：可改规则、可改基线快照、可读 `~/.config/pi-hub/token` 自行 `POST /v1/sessions/:id/ui/:uiId` 回答确认、可写 mailbox、可改 `settings.json` 卸插件、可起 `pi -p`/子代理（子代理默认不加载 ambient 扩展）绕开。**同 uid 不存在机械可检的「人类批准」**；`TIOCSTI` 被禁也只是抬高门槛。
- 因此本方案定位是「**防误撤/防静默撤/留痕**」而非「防蓄意对抗」。要真隔离必须外置不同权限主体：root/另一 uid 的配置或 hub 服务、只读挂载、沙箱、或人工在 agent 之外执行变更；列为 P2，不在 v1 假装已解决。
- CLI 三态门（`project-rules validate|snapshot|diff|audit`，rc 0/1/77/2，与 `cross-project-gate` 同口径）能提供**确定性漂移/完整性读数**（供 CI/gate.sh 用），但 CLI 由同 uid 调用，也不构成授权边界。可检的是「哈希变没变、有没有对应审批行、是否 fail-closed」，不是「谁点的头」。

### B3. 命中规则后的「先读准则」状态机

状态：`IDLE → NEED_READ → READ_OK → NEED_CONFIRM → ALLOWED(单次) / BLOCKED`。

- 命中 `action` 含 `read_doc`：若当前有效上下文里**没有**该文档「完整读取」证据 ⇒ block，reason 给精确命令（`read <绝对路径>`，禁止 offset/limit 截断）与文档哈希。
- **如何机械判定读过**：在 `tool_call` 时从 `ctx.sessionManager.buildContextEntries()`（活跃分支、压缩已应用）找 `read` 工具的调用与对应 toolResult：路径 realpath 相等、结果含完整内容、长度/尾部与本地文件一致（扩展自己读文件算 sha256 比对，拒绝截断）。找不到 ⇒ 回到 `NEED_READ`。
- **上下文压缩/重启**：`session_compact` / `session_start`（resume/fork/new）后按上条重算；压缩把读取证据挤出活跃上下文 ⇒ 自动降级为 `NEED_READ`，不依赖「曾经读过」的磁盘标记。可 `pi.appendEntry("project-rules/read", {ruleId, docSha, ts})` 仅作审计，不作为放行唯一依据。
- 文档 sha256 变了 ⇒ `NEED_READ`。读完仍按规则要求过确认；确认是**单次**的：绑定 `actionFingerprint = sha256(ruleId, docSha, toolName, canonical(args), sessionId, nonce)`，只放行该次 `tool_call`，绝不产生「本会话内免确认」态。
- **无 UI / headless**：`ctx.hasUI === false`（`-p`/`json`）⇒ `confirm` 类规则直接 block（reason 说明需交互会话）；`read_doc` 类可凭读取证据放行。
- **hub rpc 但无客户端**：`ctx.hasUI` 仍为 true（pi 文档），必须**总是传 `timeout`**（如 120s）并 fail-closed；hub 侧 `uiPending` 无扩展 timeout 时保留 15 min（`pi-hub-server/src/pi-session.mjs:33-35`），超时后回答会 409 `unknown_ui_request`，扩展侧已按 timeout 拒绝，不会悬挂。客户端断连/hub 重启同样由扩展 timeout 收口。

### B4. 与 pi-hub / pi-mailbox / 门禁 CLI 的接口边界

- **pi-hub**：**不需要新端点**。确认/选择直接走 pi 原生 `ctx.ui.confirm/select` → RPC `extension_ui_request` → hub 已有 `ui_request` 事件与 `POST /v1/sessions/:id/ui/:uiId`（`pi-hub-server/src/pi-session.mjs:367-406`、`server.mjs:3149-3165`、`endpoints.json` id `session-ui-answer`）。P2 可选：在事件里透传 `ruleId/actionFingerprint/docPath` 元数据，便于手机端展示；当前先用 `title/message` 承载，不改协议。
- **pi-mailbox**：只做**通知与异步催办**（`mailbox-send --pid/--session-id` 给人类所在交互会话），**绝不作批准通道**——任何同 uid 进程都能写 inbox，mailbox 不是鉴权面。禁用把「收到某条 mailbox 消息」当批准依据。
- **pi-peer-agent**：不参与审批；仅当需要另起平级会话处理/复核规则变更时由人工或已授权的流程调用，不能作为 agent 自动自批的路径。
- **cross-project-gate CLI**：提供确定性 `project-rules` 子命令（`validate` 校验 schema+doc 哈希；`snapshot` 写哈希基线；`diff` 报漂移；`audit` 查审计/审批行；rc 0/1/77/2），供 `gate.sh`/CI 与 `shipcheck` 接线。它是读数与门禁，不是授权；插件与 CLI 共用同一 `engine.mjs` 判据并做对拍测试。

### B5. 主要风险与不可防守点（排序）

1. **同 uid 共权**：可自批（伪造 UI 回答/令牌/收据）、卸插件、改设置、改规则；v1 只能 fail-closed + 审计 + 漂移检测，不能声称防蓄意绕过。
2. **执行面绕过**：`bash` 正则可被脚本文件、`python -c`、`eval`、编码/别名、软链、`pi -p` 子进程绕过；文件写入路径 matcher 只覆盖 `write/edit` 工具，任意代码写盘不在内。
3. **子代理/子进程不加载 ambient 扩展**：guard 可能不在子会话里生效，是真实旁路；需要把同一规则包显式装进子代理或限制危险动作只能在受控父会话执行（P1 跟进）。
4. **读文档 ≠ 理解/遵守**：门禁只证明内容进过上下文；不防误读、不防「读了照做错」，也不替代沙箱。
5. **审批疲劳**：频繁 confirm 会训练用户盲点同意；默认只把高危/不可逆动作纳入 `read_doc_then_confirm`，并要求文案含哈希与影响面。
6. **状态重建依赖 pi 内部结构**：`buildContextEntries()`/entry 形状随上游版本变化；需版本适配测试与失败时 fail-closed。
7. **hub 无客户端/断连**：确认只能等到扩展 timeout 后拒绝；无人值守批处理会因此被拦，需显式交互会话或人工先改规则（不得给 agent 绕过口）。
8. **规则文档漂移**：doc 与 sha256 不一致时按「需重新确认」处理，避免静默放宽；但人改规则后忘记更新哈希会造成误拦，需要在错误文案里给修法。
9. **不是沙箱**：放行后的动作仍可做真实破坏（删库/发布）；本插件只控制「是否执行」与「先看什么」，不限制执行权限。

### B6. 建议落地顺序（供父会话参考）

1. `engine.mjs`：schema 校验 + matcher + sha256 + 三态 CLI，纯函数测试（坏值必红、空夹具 SKIP 非 PASS）。
2. 扩展：`tool_call` 读文档门 + 单次 confirm + 受保护路径写拦截（含 `TYPED` 状态重建）。
3. `project-rules` CLI + `cross-project-gate` 接线；审计 JSONL 与 `--check`。
4. 文档里明写 B5 不可防守点；与同类插件对照只宣称 A2/A3 两个真缺口。
