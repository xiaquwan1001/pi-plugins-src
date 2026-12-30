# 项目派单与独立复核：用任务板跟踪本地 worker

单项工作留在当前会话。需要独立执行或复核时，**由获授权的派发方**用[任务板](../pi-taskboard/docs/DISPATCH.md)显式选择本地 `headless`。本机 Pi 不可用就报告缺口，不改走 `auto` 或其他通道，不把自查当成独立复核。受派 worker 不再派单。

## 派发前：核对范围和版本

1. 在项目根用 `taskboard inbox` 找回派出的工单，用 `taskboard list --cwd .` 查队列。对相关 ID 查 `taskboard show <id> --json`，确认没有在途写者、后续尝试或待验收产物。新会话、空收件箱、通知缺失都不证明旧工作已停。
2. 在实际任务仓核对 `git rev-parse HEAD` 和 `git status --short`。把基线提交、已有差异、读写边界、预算、中途检查点和可执行的验收标准写入工单；复核指定提交或明确的差异范围。`--scope-dir` 只在 brief 中指定子目录，不自动切目录；`--role reviewer` 也不强制只读。
3. 确认该板未开启自动补槽，且有权运行候选任务的约束探针（预览也会执行）。开启时，创建工单或完成前置任务等写操作就可能派发，单次指定 `headless` 不约束后续补槽。无法确认时先停，不擅改板配置。

## 派发：先看候选，再决定是否启动

独立复核可用 `taskboard create "复核指定提交" --role reviewer --spec-file review.md --acceptance "列出核对的提交、命令、结果和未覆盖项"`（`review.md` 为已准备好的只读任务说明）。并行复核分单，写入互斥用 `--lock`。`--dep` 只等前置单 `done`，不验证证据；需要依据结果分支的工作，等验收后再建单。

```bash
taskboard dispatch --cwd . --transport headless --limit 1 --dry-run --json
```

检查 `wouldDispatch` 中的工单 ID、预计 attempt 和通道。预览不预留任务，也不验证启动能力。**派发按板选取，`--limit 1` 不指定 ID。** 只有候选与预期一致且所有可能被选中的任务都获准时，才执行 `taskboard dispatch --cwd . --transport headless --limit 1 --json`。保存实际 `dispatched` 回执，不把预览、退出码或启动成功当作验收。

## 换手或中断：按本次回执验收

- **找对 worker**：用 `taskboard show <id> --json` 比对工单、attempt、通道和保存的本次派发回执。headless 的 `runId` 是实际 worker 会话 ID，应与 `task.report.session` 对上；`dispatch.spawned` 事件里的 `detail.sessionId` 是派发方。`retry` 后 attempt 数字可能重复，不能套用旧回执。
- **在途或不明**：`reserved`（含 `unknown`）、`doing` 或归属不清时只核查，不重复派发。worker 只在原运行内按 [brief 契约](../pi-taskboard/docs/DISPATCH.md#5-worker-契约与-brief-模板)回报；换手不转移租约。
- **已完成**：用 `taskboard report <id>` 查该 worker 的正式回报，对照工单的 gate、证据、实际提交及工作树差异逐项验收。缺报或版本不符先查证，不能用上一次的报告补齐。`ack` 只是确认已核对回执。
- **失败或中断**：先查部分产物、外部副作用和后续尝试。确认原写者已停、无接管者且仍获授权后，只派未完成部分，不重跑整批。

## 历史记录：pi-subagents

旧 Codemode / workflow 示例仅供追溯，在本仓查看 `git show e06e2c7a:docs/subagent-scheduling-codemode-vs-workflow.md`。历史记录按原父会话、workflow run、步骤 key 和子 run ID 对账，不把它们当工单或 Pi worker 会话 ID。

工作流停止不代表后台子任务停止，重开或重载原会话还可能自动续跑。只读复核用已保存的回执和产物。只有原发起会话或同进程中实际继承该 run 的会话才有控制权；同目录、`parentSession`、可读状态或收到 brief 都不能证明继承。已有续接按新 run ID 跟踪，旧卡状态不变，共用会话文件时累计用量不重复相加。
