# 可选的 pi-subagents 工作流：Codemode 发起，workflow 编排

单项工作直接在当前会话完成。需要派发时，先确认授权、写入范围、预算、检查点和验收标准，再选通道：

| 需求 | 选择 | 跟踪依据 |
|---|---|---|
| 跨会话跟踪依赖、租约和验收 | [任务板](../pi-taskboard/docs/DISPATCH.md)；只允许本地独立进程时显式选 `headless` | 工单 ID、attempt、实际 worker |
| 需要独立项目上下文的平级会话 | [pi-peer-agent](../pi-peer-agent/README.md) | 会话 ID、回报、产物 |
| 同一父会话内，按前一步结果分支或并行复核 | 已启用 `pi-subagents` 且当前会话可调用 `subagent_workflow` 时用工作流 | 父会话 ID、workflow run ID、各步 key 和子 run ID |

工具不可用时，在当前会话分步做。必须隔离执行或由独立角色复核时，说明缺少的能力，不把自查当成独立验收。

## Codemode 和 workflow 分别做什么

以下按 [pi-subagents 0.91.0 工具契约](https://github.com/nicobailon/pi-subagents/blob/v0.91.0/docs/tool-reference.md)说明。

- **Codemode** 可以发起后台任务、收集 `runIds` 或查状态。`await tools.subagent_workflow(...)` 等到的是启动回执，不是子任务结果。发起时提供 `script` 或 `file`，不要传 `async:false`，也不能从脚本调用 `subagent_wait`。
- **workflow 脚本**可以等子任务结束，检查结果后再决定下一步。使用顶层 `await` 和显式 `return`，不嵌套 `async` 函数。普通脚本不能直接调用任意 Pi 工具、文件系统或 shell。
- **父会话**负责验收。后台任务等完成通知，或由父会话直接调用可用的 `subagent_wait`，再核对返回状态和产物。直接调用工具时才可用 `async:false` 前台等待。

| 编排目标 | workflow 写法 |
|---|---|
| 串行依赖 | `const a = await runs.run("scan", { agent, task })`，检查 `a` 再启动下一步 |
| 并行复核 | `await runs.all([{ key, agent, task }, …])`，传有序数组，每步用独立 key |
| 多条串行流水线 | `await runs.lanes([{ key, stages: […] }, …])` |
| 按结果分支 | 声明 `outputSchema`，检查 `structuredOutput`；字段缺失不算通过 |
| 有限验证 | 获准执行命令时用 `gate: { command, output: "json" }`，由宿主执行一次，不做轮询 |
| 限制开销 | 按任务设 `timeoutMs`、`toolBudget`、`usageBudget`，并约定中途回报；预算不能代替验收 |

只想检查脚本时用 `validate:true`。例如在已提供该工具的 Codemode 中：

```js
return await tools.subagent_workflow({ script: "return 1;", validate: true })
```

这只校验脚本，不启动子任务，也不验证角色权限、运行归属或后续结果。

## 中断后先查哪一条记录

1. **只读核查**：从工单、回执、日志和当前工作树确认是否已有后续 run 或在途写者。工具可用时按最新 run ID 查 `subagent_status({id})`。在途等待，完成验收，失败先检查部分产出和副作用，不整批重派。
2. **核对归属**：[父会话交接](../pi-agent-handoff/README.md#the-pi-subagents-bridge)不自动授予子任务控制权。只有原发起会话或实际继承该 run 的会话才能按 ID 控制它。换进程、同目录、`parentSession` 或能读状态都不能证明继承。
3. **区分续接目标**：继续原会话的工作时，先确认原写者已退出且没有接管者，再按原会话 ID 或文件恢复。若目标是给支持续接的子任务追加工作，才由有权会话调用 `subagent_resume({id, message})`。后者会返回**新 run ID**，即使沿用子会话文件，原失败卡仍保留。后续跟踪新 ID，按同一文件核算时不要累加多次累计值。

### 工作流停止不等于子任务全停

- 先看 `workflow.stopCause` 和回执。`runtime-replaced` 或 `owner-exited` 后，后台子任务可能还在运行。默认开启的 [`autoResume`](https://github.com/nicobailon/pi-subagents/blob/v0.91.0/docs/configuration.md#autoresume) 可在重新打开或重载原会话时，对 24 小时内符合条件的后台工作流自动续接一次。只核查历史时不要为了看状态而启动或重载原会话。
- 确认没有后续运行且获准继续后，拥有该工作流的会话可对符合条件的已保存启动记录调用 `subagent_resume({id})`，不传 `message`。这与给单个子任务追加工作不同。
- 另一个获准执行的会话可按[工作流复用规则](https://github.com/nicobailon/pi-subagents/blob/v0.91.0/docs/workflows.md)在原 `cwd` 用相同脚本和 `options.reuseFrom` 指向停止的 run。匹配 key 和参数的成功后台步骤可复用，运行中的步骤会等待；失败步骤可能重跑，`runs.host` 和 `runs.steer` 会再次执行。先检查这些操作能否安全重复。复用结果不等于接管旧 run。

## 已启用插件但找不到工具

在 Pi 1.12 中，分支历史的 `message.toolsRemoved` 可能影响恢复后的工具集。先确认当前工具声明、Codemode 可见性和项目限制；`subagent_wait` 本来就不向 Codemode 开放。注册、激活、拥有某个 run 是三件不同的事。

若工具集是有意限制的，保持原状。确认授权和自动续接风险后，才在原会话空闲时重载并检查下一次请求的工具声明。不要通过真实派发或续跑来测试可用性。
