# LANE r1 — pi-taskboard R5 拆分 + pi-auto R6 契约漂移机检（2026-12-21）

分支：`pi-subagents/task-1-68d6db2-917f-s0-t0`；基线：`e796b40`

| # | 项 | 状态 | commit | diff 摘要 | 相关测试 |
|---|---|---|---|---|---|
| 1 | R5 `boot/run.mjs:runBoot` | 完成 | `175ad1a` | 抽 `resolveListPaths`/`readListSources`/`readHubSnapshot`/`readUsageCosts`/`waitForHubReady`/`openBootSession`/`persistBootKickoffs`/`buildBootSummary`；保留 R3 空配置/空名单击 hub 零请求与 JSON 形态；runBoot 422→231 行 | `boot*.test.mjs` 38/38（taskboard 全量 164/164） |
| 2 | R5 `cli.mjs:main` | 完成 | `f014cd1` | 命令执行 switch 改 `COMMANDS` handler 表 + `formatCommandResult` 提取；参数/输出/退出码不变（net -34 行） | `cli.test.mjs` + 相关 71/71（taskboard 全量 164/164） |
| 3 | R5 `pump.mjs:pumpOnce` | 完成 | `5929e51` | 抽 `planDryRun` / `pickReservations` / `dispatchOne`；保留每拍单次 spawn ledger 快照（配额/排除集/wake 共用）；pumpOnce 279→86 行 | pump/reuse/offline-queue/wake 68/68（taskboard 全量 164/164） |
| 4 | R5 `wake-offline.mjs:wakeOffline` | 完成 | `3364c49` | 抽 `createWakeRecorder` + 候选收集 `collectWakeCandidate` / 预检 `preflightWakeCandidate` / POST 落账 `postWakeResume` 三段；保持逐目标顺序与 events 即时可见语义 | `wake-offline.test.mjs` 27/27（taskboard 全量 164/164） |
| 5 | R6 pi-auto contract 导出漂移 | 完成 | `ededa02` | `contract.ts` 补 5 个 v3 waiting 导出（`WAITING_GRACE_MS`/`pruneWaiting`/`readWaitingBySessionEnvelope`/`waitingBySessionDir`/`waitingBySessionPath`）；新增 `pi-auto/test/contract-exports.test.mjs` 解析两份源码 export 名对拍 + 阴性控制 + 发布 ABI 不扩大 policy 出口；`registry.tsv` pi-auto 用例 141→143 | `pi-auto/test/*.test.mjs` 143/143（新增 2 条） |

最终代码 commit：`ededa02`（本报告随后单独提交，分支 tip 见 `git log -1`）。

## 最终验证（worktree 根实跑）

- `node --test pi-taskboard/test/*.test.mjs`：`tests 164 / pass 164 / fail 0 / skipped 0`
- `node --test pi-auto/test/*.test.mjs`：`tests 143 / pass 143 / fail 0 / skipped 0`
- `bash tools/verify.sh`：`SUMMARY pass=14 skip=0 fail=0 mode=fast`，rc=0（contract 34 pass、release-face 28 pass/4 skip offline、portability 28/28、typecheck pass）
- 仅改动允许路径：`pi-taskboard/src/{boot/run,cli,pump,wake-offline}.mjs`、`pi-auto/src/contract.ts`、`pi-auto/test/contract-exports.test.mjs`、`registry.tsv`（仅 pi-auto 用例计数）、本报告。

## 未决项 / 风险

- `pi-auto/src/contract.d.mts`（发布类型声明）仍未声明上述 5 个 v3 waiting 运行时导出；本轮按要求只补 `.ts` 侧，未动发布 ABI/类型面。
- 拆分均为同文件 helper 抽取，无行为变化；测试通过但未新增 taskboard 行为用例（沿用既有 164 条覆盖）。
