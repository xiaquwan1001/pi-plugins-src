# capability-ownership-20261218 PLAN —— 先定义能力归属 + 收敛第一批基础基元（不动编排）

**最后核实**：2026-12-18｜**状态**：active
**BASE** = `064d52d`｜**扁平**：1 层（lane 直接列在下面，不设 lane-lead）

## 本轮目标

用户裁定：按「行为 + 所有权」重构，但**先收敛基础能力、逻辑编排往后放**。本轮只做两件事：

1. 把「哪些是最基础能力、各自唯一 owner 是谁、现在散在哪些文件」写成可人读的 `docs/capabilities.md`，并加一条机器检查腿 **G5（能力单一实现棘轮）**——白名单外再出现第二份实现即红。
2. 把**最低风险、最高频**的基础基元收进 `pi-plugin-kit` 并迁移第一批调用方：
   - 时间/调度句柄：`parseAfter`（时长解析）、`every`/`cancel`/`unref`/`guard`（定时句柄）
   - 审计落盘：`appendAuditLine`（建目录 + `rotateLogUnique` 轮转 + 追加 JSONL + `ts`）

不在本轮：`pi-session-inject` / `pi-session-registry` / `pi-hub-client` / `pi-source-gate` 的实现、`renameSync` 全量迁移、auto↔handoff 合并、发版（版本 bump / registry 版本 / npm publish 均不动）。

## 能力归属口径（本轮锁定的分类，`docs/capabilities.md` 按此展开）

- **L0 基元（函数，归 `pi-plugin-kit`）**：原子写/状态 IO、日志轮转、审计落盘、路径解析、pid/proc 判活、时长解析、定时句柄、来源标签/合批、settle 派发仲裁。
- **L1 toolkit（库，目标包，本轮只定义不实现）**：`pi-session-inject`（向会话注入消息的唯一实现）、`pi-session-registry`（判活/名册/项目会话枚举的唯一实现，presence 写方归属待定）、`pi-hub-client`（hub 端点解析 + HTTP 唯一实现）、`pi-source-gate`（`takeover/allow.json` 判据）。
- **L2 插件 = 只留编排**：auto / handoff / mailbox / peer-agent / taskboard / reload-queue / undo / file-write-guard / session-integrity / context-meter / web-search；负责「何时、对谁、做什么」。
- **L3 服务/CLI**：wechat-gateway、taskboard CLI、mailbox-send。
- 规则：① 一个行为只有一个定义文件；② 插件之间不 import 对方实现，只 import toolkit；③ toolkit 只导出函数，不注册工具/命令/事件（唯一待定：`pi-session-registry` 的 presence 心跳扩展）；④ 跨进程边界（文件/CLI/HTTP）才允许契约+版本对拍。

## lane 表（文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | `docs/capabilities.md`（新）、`tools/boundary-gates.mjs`、`tools/verify.sh` | 写能力归属文档；在 boundary-gates 加 **G5**（CAPABILITIES 表：id/patterns/owners/legacy，`--root` 支持）；verify.sh 接入 G5 并把头注释「四条腿」改「五条腿」 | `A1` `node tools/boundary-gates.mjs g5` 绿；`A2` 阴性控制：临时 root 注入白名单外第二份实现必红、干净 root 必绿；`A3` 文档含分层/规则/能力表且与 G5 表一致 |
| **B** | `pi-plugin-kit/**`、`pi-auto/**`（`src/kit/{duration,schedule,paths}.ts` 与 import 改动）、`pi-agent-handoff/src/audit-log.ts`、`pi-peer-agent/src/state.mjs`、`pi-reload-queue/extensions/pi-reload-queue.ts`、`registry.tsv`（仅 pi-plugin-kit 行的「用例 N」） | kit 新增并导出 `parseAfter` / `every` / `cancel` / `unref` / `guard(fn, onError?)` / `appendAuditLine(file, fields, opts?)` + 单测；pi-auto 的 duration/schedule 改薄（实现归 kit，`guard` 的 onError 由 pi-auto 注审计）；4 处 audit 包装（auto `kit/paths.ts`、handoff `appendHandoffAudit`、peer `state.mjs`、reload-queue `appendAudit`）内部改走 kit，**对外函数签名与 JSONL 字段保持不变**；README/CHANGELOG（pi-plugin-kit）同步；若 kit 用例数变化同步 registry 该行「用例 N」 | `B1` pi-plugin-kit / pi-auto / pi-agent-handoff / pi-peer-agent / pi-reload-queue 的 `npm test -w <pkg>` 全绿；`B2` `npm run typecheck` 绿；`B3` `bash tools/verify.sh` 绿；`B4` 结构断言：kit 导出 6 个新名字、pi-auto 不再有 `parseAfter/every/cancel/guard` 的本地实现体 |
| **S** | `gate.sh`、`legs/**`、`LANE.md`、`REPORT.md`、`expected-paths.txt`、`docs/capabilities.md`（仅收紧 legacy 表）、`tools/boundary-gates.mjs`（仅收紧 legacy 表） | 父会话收口：跑 gate + verify、派 reviewer 独立复核、按 B 迁移结果收紧 G5 legacy、commit | `S1` `bash gate.sh` 退出 0；`S2` `bash tools/verify.sh` 全绿；`S3` reviewer PASS |

## 硬约束

- 并发写面零重叠：A 只碰 `docs/capabilities.md` + `tools/*`；B 只碰包目录 + registry 的 kit 行。
- 不改行为语义、不改默认值、不 bump 版本、不动 `pi-plugins-ecosystem/catalog.json`、不 commit / 不 push / 不 publish。
- 腿一律 `legs/<域><n>-<名>.sh`；`gate.sh` 只 `source` `~/.pi/agent/bin/gatekit.sh`，不自抄计数。
- 阴性控制：A 的 G5 必须有「注入第二份实现 ⇒ 红」「干净 ⇒ 绿」两侧；B 的 `appendAuditLine` 必须有轮转与字段断言测试。

## 验收

1. `bash .pi/plans/capability-ownership-20261218/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/capability-ownership-20261218` 无 FAIL。
3. `bash tools/verify.sh` 全绿（G5 已接入）。
