# 错误轻推：为什么先「逻辑拆」而不「物理拆」

> 状态（2026-12-18，6.0.0）：**idle 轻推已废弃，默认关闭**（显式 `PI_AUTO_IDLE_NUDGE` 才启用旧路径）。
> 本文是拆分错误轻推时的历史设计论证；结论「错误轻推独立于 idle 轻推」仍有效。
>
> 6.1.0 口径变更（降载）：**错误轻推只对 `gateway` 类错误推**（默认最多 1 次，`PI_AUTO_NUDGE_MAX` 可覆盖）；
> `generic` / `quota` 一律不推并落 `audit nudge-skip`（`reason=generic|quota`）；`aborted` 默认仍不推。
>
> 2026-12-19 口径：**`PI_ERROR_NUDGE` 默认 `auto`**（仅 keepAlive 会话推，手开会话不插话）；显式 `always`（人工会话也推）或 `off`（一律不推）可覆盖。
>
2026-12-07 定的口径。讨论对象：`agent_settled` 之后那条「上一轮因上游/工具错误结束，接着干」的注入
（`src/units/session/settle.ts` + `src/units/session/idle.ts` 的 `scheduleNudge`）。
问题：它该不该从 pi-auto 里拆成独立插件？

## 结论

**逻辑拆（已做），物理不拆（现在不拆）。**
判据纯函数搬到 `src/policy/error-class.ts`（无状态、只做正则与常量），启用口径改成独立 env
`PI_ERROR_NUDGE`（不再隐式由 `auto_switch on/off` 决定）；包边界不动。

**再拆的触发条件（满足任一条再动手）**：

1. 出现第二个消费者（例如工具级重试、自动换模型、pi-budget 接管 quota 类处置）；
2. 错误处置长出第三种动作（现在只有「推一次」与「不推」）；
3. 需要给**非 unattended** 的会话类型（宿主/子代理/RPC）复用这套策略。

## 为什么不现在拆

| 维度 | idle 轻推 | 错误轻推 | 是否必须拆 |
|---|---|---|---|
| 触发源 | 时间（沉默即触发） | 事件（失败即触发） | 不同，但共享 waker |
| 预算 | `idleNudges`（每天有界） | `nudgeAttempts`（有界，成功即清零） | 已各自独立 |
| 文案 | 现状检视 | 按错误分类（gateway/quota/generic） | 已各自独立 |
| 状态 | `idleNudges` / `idleDate` 落盘 `<agentDir>/state/auto/session-<pid>.json` | `nudgeAttempts` **只在进程内存**（`SessionRuntime`），`reload`/重启归 0，不落盘 | 不同 —— 不拆的理由不是「同一份状态」 |

> 路径口径：`<agentDir>` = pi 的 agent 目录，默认 `<agent dir>/`（`PI_CODING_AGENT_DIR` 可改），`<agentDir>/state/auto/` 是本包的状态根（会话状态、审计与等待件都在它下面）。

> **注（按代码更正，2026-12-12）**：`<agentDir>/state/auto/session-<pid>.json` 的字段表里**没有** `nudgeAttempts`
> （`pi-auto-core/src/state.mjs` / `index.d.mts` 的 `AutoState` 只有 `idleNudges`；`nudgeAttempts` 在 `src/units/session/runtime.ts:70,216`，
> `settle.ts:165,240` 只做清零）。所以下文「`off` 清场是一次原子动作」这个论据**只对 `idleNudges` 成立**：
> 错误轻推的预算本来就是「这个进程活着的这段时间里推了几次」，跨 `reload` 不存活，也就没有「清场」问题。
> 真要给错误轻推加持久预算，才是「双写 or 跨文件清场」第一次真正成立的时候。

真实的依赖不是「代码混在一个包」，而是**同一个 `pi.sendUserMessage` 出口、同一次 `agent_settled` 分发、
同一个 waker**（状态各管各的，见上表）。物理拆包会：

- 多一个进程内 waker（`deliverAs` 必填这条硬约束要在两处同时成立，仓级 gate 需覆盖两处）；
- 拆状态：要么双写 `<agentDir>/state/auto/session-<pid>.json`（引入并发写），要么各写一份（`off` 清场要跨文件做，
  现在 `off` 是一次原子动作）；
- 多一个 `settings.packages` 装载位（本仓已出现过「退役后忘记清 packages ⇒ 静默不装载」的事故）；
- 两个扩展都在 settle 注入时，执行顺序不确定（`pi-auto` 的交接注入已经是这个面）。

反过来，物理拆包此刻**不带来任何复用**：pi-auto 是唯一消费者，错误分类表刚成形（gateway/quota/generic
三个粗类），过早固化接口只会让第二次改动变成跨包重构。

## 已解除的耦合（这才是拆分的真正动机）

原来错误轻推挂在 `keepAlive` 后面：

```ts
if (!now.keepAlive) return;   // 人工会话出错 ⇒ 一句话都不说
```

`keepAlive` 同时管 idle 轻推、交接线、`off` 清场 —— 一个开关干三件事，导致「我只要出错自动续跑」
这个需求只能靠把整个会话设成无人值守来换。现在口径是 `PI_ERROR_NUDGE`：

- `auto`（默认）：与原来一致，只是显式化；
- `always`：人工会话也推（无人值守但忘了 `on` 的兜底）；
- `off`：一律不推（键盘前的人不需要 15s 后被打断）。

## 如果将来拆，接口长什么样

```
pi-error-recovery
  ├─ decision: (errorText, outcome, aborted, budget, now) -> {action: "push"|"skip", kind, delayMs, text}
  ├─ 端口: (text) -> void   // 由宿主注入，错误恢复不自己碰 pi.sendUserMessage
  └─ 自己的预算与审计文件（不写 `<agentDir>/state/auto/session-<pid>.json`）
```

`decision` 就是现在的 `classifyError` + `nudgeDelay` + `errorNudgeText` 三件套，已经是纯函数 ⇒
那时只是把文件搬出去、把端口传进来，不需要重写判据。
