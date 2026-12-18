# REPORT — 插件间协作与兼容性审计（2026-12-16）

## 0. 结论（数字）

| 项 | 读数 / 命令 |
|---|---|
| 跨插件兼容修复 | **4 处**：orchestrator presence 活/死判据、子代理 run 配额误占、spawn provider 版本失配静默退 CLI、pi-auto 根出口 `export *` 泄漏 |
| 新增机检 | **3 条**：C30（spawn provider key/版本失配）、C31（orchestrator 配额 ↔ peer-agent ledger）、C32（发布面无 `export *`）；C1 扩到 4 份根解析、C28 扩到全 16 workspace + 独立读方白名单 |
| 新增/加强用例 | pi-orchestrator **+2 条**（presence/配额过滤）+ provider `version:2` 失配断言；套件 **31/31** |
| 契约门 | `SUMMARY pass=34 fail=0`（原 33 条，C1–C32） |
| 仓根门 | `bash tools/verify.sh --tests` → **13 PASS / 0 FAIL / 0 skip**（含用例数↔registry 16/16） |
| 文档/台账 | `docs/ownership.md` §1/§2/§3/§4 更新（补 pi-orchestrator、独立读方理由、8 个状态根、注册行号）；`registration.tsv` 重生（97 行/16 包）；registry 用例数对齐（SI 72、auto 182、peer-agent 56、orchestrator 31） |

## 1. 三条原则的判定

### ① 只对外暴露有意义的 API

**已收口**
- `pi-auto-unattended` 包根（`"."` → `extensions/pi-auto.ts`）此前仍 `export * from "../src/contract.ts"`，
  把 48 个内部名字漏到 npm 根出口；子路径 `./contract` 在 12-14 已摘，但根出口漏了。已删该行，
  C32 改为全仓机检「运行时代码禁止 `export *`」，防止同类回流。
- 对外契约面仍按 `docs/ownership.md` §4 收敛为：`pi-plugin-kit`、`pi-mailbox/contract|addressing`、
  `pi-session-integrity/core`、`pi-plugins-ecosystem/catalog`、两个 `globalThis` provider（handoff/spawn）。

**审计后仍留的出口债（未改，需版本决策）**
- `pi-agent-handoff` 入口还导出 `readConfig/saveBrief/isBootSession/notifySwitchBridge/buildKickoff/switchBridgeHint`，
  `context-meter` 入口导出 `THRESHOLDS/crossed/verdict/report`，`pi-wechat-gateway` `"."` 导出 CLI 内部 helper
  （`renderUnit/parseExecStart/...`）——都被用例直接使用、外部消费方未证实；`docs/ownership.md` §4 未登记。
  建议：后续把测试改 import 内部模块，入口只留 `default`（破坏性 ⇒ 抬 minor）。
- `pi-session-integrity` 的 `exports["."]` 与 `./core` 指向同一文件（冗余 alias）；`pi-mailbox` 根出口仍带
  0.6.x legacy 名（已登记 1.0.0 移除）。均属兼容窗保留，不在本轮破坏。

### ② 一个功能不要耦合太多插件

**依赖图**仍为叶子（`pi-plugin-kit` / `mcp-stdio-server`）+ 单层消费，无横向 import、无环；跨包交互全部走
CLI / 文件状态只读 / `globalThis` provider，不新增包间 npm 依赖。

**修复的误耦合**
- `pi-orchestrator` 自己实现 presence 读取时把 **死 pid 的心跳件** 与 **子代理 run 归档会话**
  （`subagent-artifacts/<runId>/run-0/session.jsonl`）当成同 cwd 活 peer，会无谓占满 `budget:peer_cwd`；
  现在 `readPresence` 用 `pidAlive` 判活、`livePeersInCwd` 排除子代理归档会话（与 peer-agent 判据同式）。
- `pi-orchestrator` 读 `state/session-spawn/spawns/*.json` 现算小时配额、硬编码阈值与计数逻辑，
  和 `pi-peer-agent` 有漂移风险；保持两包不互相 import（可选插件独立安装），新增 **C31 行为对拍**：
  默认/env 覆盖下 `maxPerHour/maxPeersPerCwd/maxDepth` 与 `spawnsLastHour` 必须和 peer-agent 的
  `thresholds()` / `countSpawnsThisHour(readLedger())` 一致。
- `pi-orchestrator` 对 spawn provider 原只检查 `version === 1 && spawn`，不匹配就静默走 CLI；
  已改为结构化 `no-provider / version-mismatch:<got>:<want> / invalid-provider`，失配时显式失败
  （不再把诊断指成「没装」）；**C30** 对拍 key 与注册侧版本常量并真构造 `version:2` 阴性控制。
- presence 根/名册读取独立实现从 3 份（mailbox/wechat + 漏登记的 peer-agent/orchestrator）收口为
  **登记在案的 4 份**：C1 对拍 4 份 `mailboxRoot()` 行为；C28 从只看 7 个目录 + 窄正则改为扫描全部 16
  workspace 且识别 `path.join(..., "presence")`，白名单逐文件写理由（optional 插件不能强依赖 pi-mailbox）。

**仍然存在的设计性耦合（已登记，不在本轮改）**
- 各插件仍保留独立 `mailboxRoot()`（wechat / peer-agent / orchestrator）与 hub endpoint 解析
  （handoff / peer-agent）：有意独立发布 + 机检对拍，属已知取舍。

**补记：orchestrator 来源继承裁定（A-lite，2026-12-16）**
- `pi-orchestrator` 原在 3 处固定传 `source:"tool"`（`ops.mjs` / `extensions/pi-orchestrator.ts` / `dispatch.mjs` 默认值），
  会在无人值守入口下绕过 `pi-peer-agent` 的 `UNATTENDED_SOURCES` allowlist。裁定采用 **A-lite 继承**：
  `budget.mjs#ownSource({sessionId, env})` 只读反查 peer-agent 已写的 `state/session-spawn/spawns/<sessionId>.json` 的 `source`
  （缺失/坏 JSON/未知值回落 `env.PI_SESSION_SPAWN_SOURCE`，仍无回落 `"tool"`，不抛），解析值贯穿三处 spawn 调用；
  `spawnPeerFromProvider` 取消内置 `"tool"` 默认值（漏传 ⇒ `invalid_input`，避免再漏）。
- **不新增 `UNATTENDED_SOURCES` 词**：两包独立发布，不改冻结词表可避免版本偏斜；行为对拍用例证明
  `source:"auto"` + 无 allow.json ⇒ peer-agent `cwd_not_allowed` 且 orchestrator 归类不可重试。
- 残余风险：`source` 仍是调用方自报串；未经 peer-agent 拉起的会话没有 spawn ledger，只能回落 `tool`。
- 文档：`pi-peer-agent/README.md` provenance 段已明确 `--source` 参与来源闸；本裁定未动版本/CHANGELOG/registry/catalog。

### ③ 职责按语义分摊

- `docs/ownership.md` 更新到当前代码：
  - §1 补 `agent_start` / `tool_execution_start` / `pi-orchestrator` 的 `session_start|session_shutdown|agent_end`，
    修正全部 `path:line`（与 `registration.tsv` 对齐）；
  - §1/§4 更正 spawn provider 消费方：`pi-orchestrator/src/dispatch.mjs` 已是仓内真消费方（原表仍写「仓内无消费者」）；
  - §2 状态根表补回 `state/orchestrator` 到 8 行（与 `STATE_ROOTS` 同序），写清独立读方白名单与 C1/C27/C31/C28 判据；
  - §3 补齐 `delegate_goal/orch_*`、`orch`、`timer`、`ecosystem` 等注册名。
- 语义归属结论：presence/roster 归 `pi-mailbox`、拉起平级会话与配额账本归 `pi-peer-agent`、
  编排调度/预算现算/账本归 `pi-orchestrator`、交接 provider 归 `pi-agent-handoff`、会话唤醒/开关归 `pi-auto`；
  orchestrator 不重造 mailbox 写面/peer 拉起面，全部走 CLI 或 provider。

## 2. 改动文件

| 文件 | 改动 |
|---|---|
| `pi-orchestrator/src/budget.mjs` | `readPresence` 过滤缺字段/坏件、`fresh = 心跳新 && pidAlive`；`livePeersInCwd` 排除死 pid 与 subagent 归档会话 |
| `pi-orchestrator/src/dispatch.mjs` | provider 查找改结构化结果；`version-mismatch:<got>:<want>` / `invalid-provider` 显式失败，`provider:null` 仍供测试强制 CLI 回退 |
| `pi-orchestrator/test/budget.test.mjs` | +2 用例（死 pid / 子代理归档会话 / 缺字段坏件）；活 peer 用真实存活 pid 阴性对照 |
| `pi-orchestrator/test/dispatch-idempotency.test.mjs` | +version=2 provider 失配断言（`must not be called` 阴性控制） |
| `pi-mailbox/bin/contract-check.mjs` | C1 扩 4 份根解析；C28 扫描 16 workspace + 白名单；新增 C30/C31/C32 |
| `pi-auto/extensions/pi-auto.ts` | 删除 `export * from "../src/contract.ts"`（根出口不再泄漏 48 个内部名） |
| `docs/ownership.md` | §1/§2/§3/§4 更新（见上） |
| `.pi/responsibility/registration.tsv` | `--write` 重生（pi-auto 行号 -1 等，97 行） |
| `registry.tsv` / `README.md` | 用例数对齐（SI 72、auto 182、peer-agent 56、orchestrator 31）；`build.py` 重生成 README |
| `tools/verify.sh` | contract 腿标签 `C1-C28` → `C1-C32` |

## 3. 验收读数

- `node pi-mailbox/bin/contract-check.mjs`：`SUMMARY pass=34 fail=0`（PASS C30/C31/C32 实跑）
- `bash tools/verify.sh --tests`：`SUMMARY pass=13 skip=0 fail=0 mode=full`
- `cd pi-orchestrator && npm test`：`tests 31 pass 31 fail 0`
- `python3 build.py --check`：rc=0（README/sessions 无漂移；sessions.md 已还原以免无关会话快照进入 diff）

## 4. 未做 / 人工门

- **未 bump 版本、未 commit、未 push、未发 npm**：网络提示当前无热点；改动涉及 `pi-orchestrator`（0.1.0）、
  `pi-mailbox`（0.11.1，contract-check 随包）、`pi-auto`（4.1.4，根出口收窄是破坏性变化 ⇒ 抬 minor/major 由发布批决定）。
  发布批需同步 `catalog.json`（`check-catalog --write`）与 registry 的 `npm:` 段。
- 入口 named exports 收窄（handoff/context-meter/wechat）与 `pi-session-integrity` `.` alias 退役：
  需更新测试 import 与对外兼容说明，留待下一批。
- orchestrator `source:"tool"` 与无人值守 allowlist 的语义已裁定为 **A-lite 继承**（见 §1②「补记」），
  修复已落地；未动版本/registry/catalog，随下一发布批一并处理。
