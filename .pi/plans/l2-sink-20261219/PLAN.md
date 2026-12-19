# PLAN: L2 插件层剩余可下沉项 → pi-plugin-kit — 2026-12-19

> 父会话唯一产物。单 lane（4 项都改 `pi-plugin-kit/index.mjs`，串行不可并行）。

## 目标与验收

- 目标一句话：把 L2 插件层剩余 4 处跨包/包内重复实现下沉到 `pi-plugin-kit`（L0），消费方改薄，并登记 G5 能力棘轮与 `docs/capabilities.md`。
- 全局 gate：`.pi/plans/l2-sink-20261219/gate.sh`（退出码 0 才算过；非 0 一律未验收）。
- 不改动声明：不 bump 任何 package.json 版本 / 不发布 / 不改 `registry.tsv`、`README.md`、`sessions.md`（父会话收口处理）；不改 L1/L3 包与其它 L2 包除下表边界外文件；不改领域逻辑语义（唯一允许的行为对齐 = 统一 glob 语义并在交付里写明）。

## 下沉清单（lane a）

| # | 能力 | 现状重复（证据） | 目标 kit API | 消费方迁移 |
|---|---|---|---|---|
| S1 | glob→regex | `pi-file-write-guard/src/glob.ts:18`、`pi-project-rules/src/engine.mjs:163` 两份独立实现（`**/` 展开不一致） | `globToRegExp(pattern): RegExp` | file-write-guard 删本地实现改 import；project-rules 删本地实现改 import；两边测试全过 |
| S2 | sha256 + 规范化 JSON | `pi-taskboard/src/core.mjs:51`、`pi-project-rules/src/engine.mjs:27`、`pi-auto/src/kit/paths.ts#cwdTag`、`pi-project-rules/src/engine.mjs:33` canonicalJson | `sha256Hex(value: string\|Uint8Array): string`、`canonicalJson(value): string` | 三处消费方改 import（`cwdTag` 保留导出名） |
| S3 | sessionIdOf(ctx) | `pi-auto/src/units/bg/index.ts:37`、`pi-auto/src/units/timer/index.ts:53`、`pi-project-rules/src/gate.mjs:59` | `sessionIdOf(ctx): string`（不可用返回 `""`，不抛） | 三处改 import；auto 调用点若测试依赖 `"unknown"` 在调用点保留兜底 |
| S4 | 每小时 spawn 计数判据 | `pi-peer-agent/src/state.mjs:101`（对 records 过滤）、`pi-taskboard/src/pump.mjs:72`（读目录后自算同一判据） | `countSpawnsThisHour(records, now): number`（纯函数，口径：`reused===true` 不算、`at ∈ [now-3600e3, now]`） | peer-agent 内部改调用；taskboard 保留读目录、计数委托 kit |

## lane 表

| lane | 角色 | 文件边界（glob/目录） | gate 命令 | 依赖 lane | 资源槽 |
|---|---|---|---|---|---|
| a | worker | 见 `expected-paths.txt`（kit、6 个消费方包源码+测试、`docs/capabilities.md`、`tools/boundary-gates.mjs`、本目录 legs/a2-negative.sh） | `bash .pi/plans/l2-sink-20261219/gate.sh` | — | 无（单线程） |

## 复核安排（规则 7）

| 产出 lane | 复核者 | 复核方式 | 必须回报 |
|---|---|---|---|
| a | reviewer（产出方之外） | 同 gate 独立重跑 + 审 diff（边界/语义/测试真实性）+ 阴控注入复验 | 退出码 + 日志 20 行 + 产物哈希 + verdict |

## 裁定记录

| 时间 | lane | 决定 | 依据（锚点） |
|---|---|---|---|
| | | | |
