# PLAN: L2 剩余重复收口（复用判据下沉 L1 + 3 个小工具下沉 kit）+ 收尾发版 — 2026-12-19

> 父会话唯一产物。单 lane（改动文件少且跨包共享测试目录，串行）。

## 目标与验收

- 目标一句话：消除上轮盘点出的剩余重复：① 可复用会话判据（peer-agent `pickReusablePeer` vs taskboard `reusableSessionFor` + 本地 `isSubagentRunSessionFile`）下沉 L1 `pi-session-registry`；② `tokenizeCommandArgs` / `clampText` / `parseEnvPositiveMs` 下沉 `pi-plugin-kit`；③ 4 条新能力登记 G5 + docs/capabilities.md；④ 收尾（版本 bump / 发布 / registry 回填 / 推送）由父会话另做。
- 全局 gate：`.pi/plans/l2-sink2-20261219/gate.sh`（退出码 0 才算过）。
- 不改动声明：不 bump 版本 / 不发布 / 不改 `registry.tsv`、`README.md`、`sessions.md`、`catalog.json`/`package-lock.json`（父会话收口处理）；不并 `toolResult`（两边 isError 判定语义不同，有意保留）；不并 bash 变异面 vs rules-surface 判据。
- 行为保持：仅允许「把两份同判据合成一份」；若有细微差异（如返回形状）在交付里写明并让两边测试全过。

## 下沉清单

| # | 能力 | 现状重复（证据） | 目标 API | 消费方迁移 |
|---|---|---|---|---|
| R1 | 可复用会话判据 | `pi-peer-agent/src/state.mjs:183 pickReusablePeer`、`pi-taskboard/src/mailbox.mjs:179 reusableSessionFor`、`pi-taskboard/src/mailbox.mjs:163 isSubagentRunSessionFile`（本地第二份；registry 已有 `pi-session-registry/src/registry.mjs:195`） | `pi-session-registry` 导出 `pickReusablePeer(peers, { cwd, excludeSessionIds } = {})`（内部用 registry 的 `isSubagentRunSessionFile` + `canonPath`，返回统一对象 `{ pid, sessionId, cwd, labels }`；必要时加 `env` 参数） | peer-agent `pickReusablePeer` 改薄（保留导出名/形状兼容）；taskboard `reusableSessionFor` 改调 registry 并删本地 `isSubagentRunSessionFile`（`pi-taskboard/package.json` 加 `pi-session-registry` 依赖） |
| R2 | 命令 tokenizer | `pi-taskboard/extensions/pi-taskboard.ts:35`、`pi-peer-agent/extensions/pi-peer-agent.ts:91` 分词正则逐字相同 | kit `tokenizeCommandArgs(args): string[]` | 两处 extension 改 import（flag 解析留原处） |
| R3 | goal 截断 | `pi-agent-handoff/src/audit-log.ts:70 clampGoal`、`pi-peer-agent/src/env.mjs:98 clampGoal` | kit `clampText(value, max): string \| undefined` | 两处 `clampGoal` 改薄转出/委托，保留自身导出名与默认上限 |
| R4 | env 毫秒解析 | `pi-agent-handoff/src/wait.ts:22 waitTimeoutMs`、`pi-session-integrity/src/commands.mjs:15 waitTimeoutMs` | kit `parseEnvPositiveMs(env, key, fallbackMs): number` | 两处 `waitTimeoutMs` 改调 kit（保留自定义 env 来源与默认值） |

## G5 / 文档

- `tools/boundary-gates.mjs` 的 CAPABILITIES 新增 4 条（id 必须正好是 `reusable-peer` / `cli-tokenize` / `clamp-goal` / `env-positive-ms`；owner：reusable-peer = `pi-session-registry/src/registry.mjs`，其余 3 条 = `pi-plugin-kit/index.mjs`；legacy 空；pattern 按实现体，不误伤薄转出/薄包装）。
- `docs/capabilities.md` 能力表同步加 4 行（id 一一对应）。
- 阴性控制：扩展 `.pi/plans/l2-sink2-20261219/legs/a2-negative.sh`（可新建）：临时 root 注入旧实现（`git show HEAD:<file>` 片段）→ `node tools/boundary-gates.mjs g5 --root <tmp>` 必 rc=1 并命中这 4 个 capability；正常仓必绿；脚本 rc 0 = 阴控成立。

## lane 表

| lane | 角色 | 文件边界（glob/目录） | gate 命令 | 依赖 lane | 资源槽 |
|---|---|---|---|---|---|
| a | worker | 见 `expected-paths.txt` | `bash .pi/plans/l2-sink2-20261219/gate.sh` | — | 无（单线程） |

## 复核安排（规则 7）

| 产出 lane | 复核者 | 复核方式 | 必须回报 |
|---|---|---|---|
| a | reviewer（产出方之外） | 同 gate 独立重跑 + 审 diff（边界/语义/测试真实性）+ 阴控复验 | 退出码 + 日志 20 行 + 产物哈希 + verdict |

## 裁定记录

| 时间 | lane | 决定 | 依据（锚点） |
|---|---|---|---|
| | | | |
