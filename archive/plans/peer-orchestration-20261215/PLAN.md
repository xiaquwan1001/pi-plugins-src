# PLAN —— pi-orchestrator M0（编排插件）落地

> 输入：同目录 `DESIGN.md`（设计 SSOT，2026-12-15 用户裁定见其 §6）。
> 目标：先补齐「同类产品联网调研 + 具体 API/功能覆盖草案」，随后实现新包 `pi-orchestrator@0.1.0`（M0，不动既有包代码）。

## 批次 B1 —— 调研与草案（并行，只写指定文件）

| lane | 角色/agent | 文件边界（唯一可写） | gate | 依赖 |
|---|---|---|---|---|
| B1-1 | researcher | `.pi/plans/peer-orchestration-20261215/RESEARCH-PRODUCTS.md` | 文件非空且含「来源 URL / 形态 / API 面 / 功能覆盖 / 对本设计的启示」章节 | 无 |
| B1-2 | worker | `.pi/plans/peer-orchestration-20261215/DRAFT-API.md` | 文件非空且含「工具 API / CLI / 模块导出 / 账本 schema / 功能覆盖矩阵 / 待裁问题」章节 | 无（读 DESIGN.md + 本仓既有包契约） |

- 资源槽：无构建/无重内存；不占 build-slot/mem-slot。
- 复核：B1 为调研/草案产物，父会话按 `DRAFT-API.md` 与 `RESEARCH-PRODUCTS.md` 对照 DESIGN.md 做一致性核对（不跑全量测试）。
- 边界：两 lane 只写各自绝对路径文件；不改任何包源码、不提交。

## 批次 B2 —— 实现 `pi-orchestrator` M0（草案核对后启动）

- 文件边界：`pi-orchestrator/**`（新包）；`docs/ownership.md`、`tools/boundary-gates.mjs`、`package.json` 的接入改动待父会话确认后做。
- gate：`cd pi-orchestrator && npm test && npm run typecheck`；仓根 `npm run typecheck` + `node pi-mailbox/bin/contract-check.mjs`。
- 依赖：B1-1/B1-2 产物 + 父会话对 API 草案的裁决。
- 资源槽：无重构建；Node 测试单线程。
