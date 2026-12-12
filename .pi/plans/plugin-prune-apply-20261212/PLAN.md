# 插件精简落地 — 2026-12-12（第二批）

依据：`.pi/plans/plugin-prune-20261212/REPORT.md`（用户已允许派发）。只做低风险、可机检的三条线；`pi-reload-queue` 等「明确不动」。

## lane 表

| lane | 互斥文件 | 任务 | gate | 依赖 |
|---|---|---|---|---|
| W1 | `pi-session-integrity/src/proc.mjs`、`pi-agent-handoff/extensions/pi-subagents-support.ts`、`pi-file-write-guard/src/config.ts`、`pi-wechat-gateway/src/state-file.ts`（+ 各自包内 import/调用点） | 纯副本收回 `pi-plugin-kit`（pidAlive/procStart/agentDir/writeJsonAtomic）；mailbox 的零依赖例外不动 | `gate.sh W1` | 无 |
| W2 | `pi-wechat-gateway/src/slug.ts`、`pi-wechat-gateway/test/router.test.mjs`、`registry.tsv` | slug 假同源修复（改注释、删动态对拍、留固定向量）；registry 里 wechat skip 上限 +2→+1、pi-hub-status group→仅参考 | `gate.sh W2` | 无 |
| W3 | `tools/verify.sh`、`docs/ownership.md`（新建） | 新增 G1 工具名唯一 / G2 状态根唯一 / G3 skip 上限一致 + OWNERSHIP 三张表；带阴性控制 | `gate.sh W3` | 无 |

父会话自己做（不入 lane）：`~/.pi/agent/mcp.json` 删 web-search 条目；三 lane 收口后统一 `pi-plugins refresh`、全仓 `verify.sh`、提交。

## 纪律

- worker 不改本 lane 以外的文件；不 commit（父会话统一提交，避免 index 竞争）。
- 每 lane 必须跑自己包的 `npm test` 并贴数字；门禁 SKIP 不算绿。
- 不新增依赖；不动 `package.json` 版本（本批不发布）。
