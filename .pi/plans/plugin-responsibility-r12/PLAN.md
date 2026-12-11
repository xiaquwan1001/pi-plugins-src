# plugin-responsibility-r12：信箱寻址 + 插件职责切分（审计 → 草案 → 批次实施）

状态：**A 审计完成 / B 草案调查中**（2026-12-11 12:1x）
仓：`~/pi-plugins`（monorepo，各子目录独立 npm 包）

## 0. 触发事件（不是猜测，是本机日志）

`~/.pi/agent/mailbox/logs/delivered.log:401`：

```
ts 2026-12-11T04:08:06Z  pid 2492811  from mailbox-send  sha12 63fca00686ce
text 【pi-plugins → pi-hub】两条低风险通报…
```

- 收件会话 `2492811` 的 `state/auto/session-2492811.json` 记 `startedAt 2026-12-11T04:05:34Z` ⇒ **收件时这个会话才 2.5 分钟大**，与那条通报针对的上一批工作无关。
- 发件方是上一会话（`sessions/--home-xuqianhui-pi-plugins--/2026-12-11T03-59-39-251Z_5bdfc852….jsonl:146`），它跑的是：

```
mailbox-send -C /home/xuqianhui/pi-plugins "$(cat /tmp/pi-plugins-msg.txt)"
```

- 它自己的 pid 是 `2248892`（同一 cwd、同 repo）。`-C` 命中 `{2248892, 2492811}` → 自动跳过自己 → 只剩 1 个目标 ⇒ 现有的「同 cwd 多会话即拒绝」歧义门（`bin/mailbox-send:384-393`）**没有触发**，消息投给了刚开的新会话。

## 1. 问题清单（每条带位置）

| # | 问题 | 证据 |
|---|---|---|
| P1 | 寻址只有「pid / cwd / 全体」三种，**没有身份**（lane、role、sessionId）；`-C <repo>` 被当成「这个仓的通道」用，实际语义是「cwd 落在该目录下的所有会话」 | `bin/mailbox-send` 的 opts 只有 `all/dir/pid/includeBoot/includeSelf`；`-C` 匹配逻辑 `:277-285` |
| P2 | 防自投后只剩 1 个目标就投 → 「同 cwd 多会话」歧义门形同虚设；同 cwd 新开的会话会顶替收件 | 本次事故（§0） |
| P3 | 收件侧没有「这条件是不是给本会话实例的」校验：presence/inbox 只按 pid 分箱，`/new`、`/fork` 同 pid 换实例后旧件照投（`expiresAt` 是唯一闸，默认不写） | `presence/<pid>.json` 有 `sessionId`，但投递/认领路径不比对；`src/gc.ts` 只对 legacy `from: pi-auto` 的 handoff 件扣件 |
| P4 | pi-auto 仍持有交接语义（不是只留「何时」）：`handoff-bridge.ts`(104)、`policy/handoff-policy.ts`(87)、`units/session/settle.ts` 的 watch/submit 段、`auto_switch({action:"handoff"})` | 2026-12-10 的 `pi-auto-handoff-decoupling/AUDIT.md` 只做到「委派 provider」，brief/pending 走了，**阈值提醒 + 自动交棒 + 动作外壳仍在 pi-auto** |
| P5 | pi-auto 的等待件按 **pid** 存，不按会话存：`timers/<pid>.json` 的 `TimerEntry` 没有 `sessionId`；`/new`/`fork` 后 `rearmAfterStart` 见有 timer 就只 `timer-wait` 跳过，**新会话继承上一会话的计时器与说明** | `src/units/timer/store.ts:14-25`；`src/units/session/start.ts:46-58` |
| P6 | 换会话时只有「agent 显式 off/handoff」才清场，宿主 `/new`、`/fork` 不清；`rehydrateState` 重置 rounds/idleDueAt，但保留 `handoffStage/handoffReminders/lastHandoffAt/idleNudges/idleDate` | `src/kit/state.ts:106-124`；`clearPendingForOff` 只被 `switch.ts` 调 |

## 2. 职责矩阵（目标边界，待草案校准）

| 语义 | 应归谁 | 判据 |
|---|---|---|
| 邮件寻址、名册、投递、认领、幂等、过期 | **pi-mailbox** | 换任何发件方都成立 |
| 跨进程投递（微信/脚本/启动器） | pi-mailbox（唯一写方=各调用方脚本） | 已有契约 `contract.md` |
| 什么时候叫醒本会话（idle/nudge/timer/bg/收工） | **pi-auto** | 与交接实现无关 |
| 交接能力/判据/brief/换手/确认/提醒文案 | **pi-agent-handoff** | 换 hub 实现只改它 |
| 「到交接线」这个时机信号 | 二选一：pi-auto 只提供 `contextUsage` 事件 / 或 agent-handoff 自己挂 `agent_settled` | 草案裁定，不许两处各判一次 |
| 共享叶子（agentDir、pidAlive、procStart、原子写、mergeBatch、notifyTag） | **pi-plugin-kit** | 不许第三个副本 |
| hub 会话拉起/健康 | pi-hub-status / hub 侧，不看 pi-auto 状态文件 | — |

## 3. Lanes（B 批实施用；草案回来后再定稿）

| lane | 边界（改动文件） | gate | 依赖 | 资源 |
|---|---|---|---|---|
| **L1 mailbox-addressing** | `pi-mailbox/bin/mailbox-send`、`src/contract.mjs`、`src/delivery.ts`、`contract.md`、`test/*` | `node --test pi-mailbox/test/*.test.mjs` + `node pi-mailbox/bin/contract-check.mjs` | 无 | 无 |
| **L2 handoff-single-owner** | `pi-auto/src/policy/handoff-*.ts`、`units/session/{settle,switch,runtime}.ts`、`extensions/pi-auto.ts`；`pi-agent-handoff/{extensions,src}/**` | `npm test -w pi-auto-unattended` + `npm test -w pi-agent-handoff`（实测用例数写进 REPORT） | 无 | 无 |
| **L3 session-scoped-state** | `pi-auto/src/units/timer/store.ts`、`units/bg/store.ts`、`units/session/{start,runtime,idle}.ts`、`kit/state.ts`、`test/*` | 同上 + 新增「/new 后旧 timer 不得唤醒新会话」用例（带阴性控制） | **L2 之后**（同包，避免双 writer） | 无 |
| **L4 doc/contract** | `pi-mailbox/contract.md`、`AGENTS.md` 交接段、`~/.pi/agent/rules/session-loop.md` 指针 | `tools/verify.sh --tests` | L1+L2+L3 | 无 |

验收总闸：`bash tools/verify.sh --tests`（pass 13 fail 0 起，改动后不得少）+ 逐 lane 的 gate 行。

## 4. 本轮不做

- 不改 pi-hub 侧（另一仓，通报即可）。
- 不动 A/B 槽位、真机、发布面。
- 不新造「消息队列/守护进程」：信箱仍是文件契约。

## 5. B 批裁定（2026-12-11 12:5x，依据四份 DRAFT）

**L1（采纳）**：`presence.labels[]`（来源 `PI_MAILBOX_LABELS` > `<cwd>/.pi/mailbox-target`）+ `--to/--to-role/--session-id`；
`-C` 降级为范围；歧义门改为**自投过滤之前**计数（剩 1 个永不作为投递依据）；写方盖 `toPid/toSessionId/toLabel`，
读方 `wrongRecipientReason()` 校验并按 `.wrong-recipient` 扣件。DRAFT §5 接口 / §6 23 个用例（含两个阴性控制）为验收。

**L2（采纳方案 a，不删「时机」）**：交接实现今天已 100% 在 pi-agent-handoff，pi-auto 只剩「何时 + 说什么」——
阈值/冷却/stage 是**排程时机**，删掉就要让 handoff 反向依赖 pi-auto 才能停 idle，比现状更差。
本轮删的是**第二个入口** `auto_switch({action:"handoff"})`（迁 `session_handoff`，先给后者补 `done/todo/human`），
做 DRAFT §4 的 P1–P4；P6（删 alias）留下个 minor，按 14 天零 `handoff-deprecated-alias` 证据再动。

**L3（采纳 B：条目级 sessionId + 文件名仍按 pid）**：`TimerEntry.sessionId/origin`、`BgJob.sessionId/origin`、
文件信封带 `procStart`；策略矩阵 = startup 不继承 / new(无血缘) 丢弃 / new(parentSession) 与 fork 收养 / reload、resume 继承；
`off` 清本会话，`origin:"shared"` 保留并在文案/审计点名；`session_shutdown` 只在 `quit` 删 state。
判据：DRAFT §5 的 12 例（#1/#6/#7/#9/#12 是阴性控制），现有 `auto-wake` 与 `pi-auto.test.mjs:812` 作回归锚点。

**L4（分两拍）**：本轮只做**加法**——kit 新增 `inChildProcess/bootMarker/sessionIdentity/deliverAsOf` 叶子 +
注册面/职责矩阵机检脚本；删重复（≈172 行，mailbox log、handoff config、presence pidAlive 等）留到 L1/L2 落地后单独一拍，
避免同一文件双 writer。presence `procStart` 字段随 L1 契约升版一起做。

**执行顺序**：W1(L1) ∥ W2(L2) → W3(L3) → W4(L4 加法) → 每 lane 独立 reviewer 复核（不吃 worker 自报）。

**L3 实施裁定记录（2026-12-11，W3 worker 执行，父会话批准 A 方案）**：C16（`pi-mailbox/bin/contract-check.mjs`
的「pi-auto 会话状态回灌不变量」）原夹具预写 `sessionId:"old-session"`、ctx 报 `"new-session"`，却断言
`handoffStage/handoffPercent` 必须跨实例保留 —— 这正是 L3 要修的串味（新会话基线带着上一会话的交接 stage）。
经父会话裁定，**只**把该 C16 段改成按会话归属的两条不变式：同 sessionId（reload/resume）保留会话内的账；
换会话（new/fork）预算归零、开关回默认（盘上 off 不许沿用）。负例在旧实现上实测变红
（`状态文件被删 … handoffStage=undefined …`）。未改该文件其他 C 项、未动 pi-mailbox 的 src/index/bin/test、
未改 registry.tsv（用例数由父会话收口时统一改）。
