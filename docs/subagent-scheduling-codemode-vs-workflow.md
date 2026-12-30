# 用 pi-subagents 排布调度顺序：codemode 沙箱 vs workflow 脚本

> 记录日期：2026-12-26。结论基于 vendored 的 pi-subagents（`../external/pi-subagents`，docs/workflows.md、docs/tool-reference.md、src/extension/typed-tools.ts）。
> 升级 pi-subagents 后若行为存疑，按文末「复核方法」再验一次。

**2026-12-30 续接事故**：一次 worker 在 `400 stream_interrupted` 后通过 `subagent_resume` 继续。续接沿用子会话文件和模型，却另建 run ID 和卡片；原失败卡没有变成成功。随后直接续接原会话，session ID 未变、未新增子任务卡。平台是否合并统计尚未证实。

## 一句话结论

想「用 code mode 排布调度顺序、串行等待条件、不借助 pi-taskboard」：**把编排逻辑写进 `subagent_workflow` 的 workflow 脚本，而不是写在 codemode 脚本里**。
codemode 只能负责一次调用发起 / 汇总 runIds；它不是编排循环。

## codemode 沙箱的能力边界（已实测 + 源码确认）

- 从 codemode 脚本发起的 `subagent` / `subagent_workflow` launch **强制 async**；传 `async: false` 被拒绝：
  `subagent_workflow launches from a codemode script must be async: omit async or pass async:true...`
  （例外：`validate: true` 的纯校验调用不触发该校验）
  源码：`src/extension/typed-tools.ts` 的 `scriptRequest()`，`request.async === false` 分支。
- `subagent_wait` 是唯一**禁止** codemode 脚本调用的工具（docs/tool-reference.md 顶部规则）。
- 脚本内无 fs、shell、network、timer：不能 sleep、不能轮询外部条件。
- `tools.subagent_workflow({ script })` 返回 `{ runIds, background, text }` 后脚本就结束（后台跑，完成唤醒会话）。
- 因此「`await tools.subagent(...)` 再按结果 launch 下一步」在 codemode 里走不通。

## 恢复父会话后找不到 subagent_status

Pi 1.12.0 + pi-subagents 0.91.0 离线复验：如果某一轮只加载了四个基础工具，Pi 会把其余工具的移除记在当前分支的 `message.toolsRemoved` 中。普通恢复会重放这次移除；**已注册不等于已激活**。此时 `tool_search` 仍能找到 `subagent_mission` 等延迟工具，但不能激活已停用的 `direct` 工具。`subagent_wait` 只供模型直接调用，不能用它在 Codemode 中是否可见判断插件是否正常。

1. 确认不是有意限制工具、扩展已启用。在原会话空闲时执行 `/reload`，随后发送一次只读查询，让下一次请求把恢复的工具声明写入分支。只重启或只重载后立即退出不等效。
2. 若只想补回四项，先退出旧实例，再从原项目运行 `pi --session <会话ID> --tools +subagent,+subagent_status,+subagent_resume,+subagent_wait`。每项都带 `+`，避免替换其他工具。不要并开两个写者。
3. 用 Codemode 执行 `return ["subagent_status" in tools, "subagent_resume" in tools, await tools.subagent_status({})]`。前两项应为 `true`，第三项应返回状态；没有活跃任务也算查询成功。**工具可用不代表拥有旧 run**，参见[交接后的权限边界](../pi-auto-unified/pi-auto/docs/model-policy.md#交接后在哪个会话继续)。不要用实际续跑来测试工具。

## 能编排的地方：workflow 脚本（`subagent_workflow` 的 script / file）

脚本是宿主侧独立 JS 编排层（Node 权限受限进程 / Bun worker，无 fs/shell/host globals），支持：

| 能力 | 写法 |
|---|---|
| 串行等待 | `const a = await runs.run("scan", { agent, task });` 再启动下一步 |
| 并行 fanout | `await runs.all([{key, agent, task}, ...])`（有序数组，不是 key map） |
| 多条串行 lane | `await runs.lanes([{ key, stages: [...] }, ...])` |
| 条件分支/重试 | 普通 `if` / `for` / 递归/循环（避免嵌套 `async` 箭头/方法，用普通函数返回 `runs.run(...)` 或 Promise 链） |
| 滚动调度 | `Promise.race` 先完成者 + `runs.steer(key, msg)` + `Promise.all` 收尾 |
| 结构化判定 | 子 agent 传 `outputSchema`，脚本读 `result.structuredOutput` |
| 命令型 gate | `gate: { command, output: "json" }`：子 agent 结束后在 Pi 侧跑该命令，JSON stdout 进 `structuredOutput` 供分支 |
| 预算/超时 | `options.toolBudget`、`usageBudget`、`timeoutMs` |

**条件来源限制**：脚本自己读不到文件、跑不了 shell、联网不了；判定只能来自
1. 子 agent 的 `output` / `structuredOutput`；
2. `gate` 命令的 JSON 输出（跑一次，不是轮询）；
3. 父会话在 workflow 之间决策，或用 `subagent_schedule`（`+10m` 等）延迟触发；
4. 若真需要等外部状态（CI、文件出现），让子 agent（有 bash）去等，或拆多段 workflow / schedule。

**父会话发起的调用**（非 codemode）可用 `async: false` 阻塞等结果；codemode 内只能异步，完成靠唤醒或后续 `subagent_status`。

## 与 pi-taskboard 的分界

| 需求 | 选 workflow 脚本 | 选 taskboard |
|---|---|---|
| 单会话内串行等待前置结果、条件分支、并行 fanout、重试、lane | ✅ | 过重 |
| 跨会话 / 跨 agent 共享领取、持久化进度、多写者协作 | ❌（单父会话、内存中、一次性） | ✅ |
| 中断后续跑 | 仅靠 resume（24h 内同会话 / `options.reuseFrom`） | ✅ 持久化 |
| 人工门 / 跨天等待 | 需 schedule 或拆段 | ✅ 适合 |

## 复核方法

```ts
// codemode 里验证 async:false 仍被拒（应抛错）
await tools.subagent_workflow({ script: "return 1;", async: false })
// validate:true 不走 launch 校验，会返回 { ok: true }
await tools.subagent_workflow({ script: "return 1;", validate: true, async: false })
```

另见上游文档：`../external/pi-subagents/docs/workflows.md`、`../external/pi-subagents/docs/tool-reference.md`。
