# refactor-loop-layers-20261219 PLAN —— 继续拆分 + 分层整理 + 最简 loop 回归

**最后核实**：2026-12-19｜**状态**：active
**BASE** = `0a0aafc`｜**扁平**：1 层（lane 直接列在下面，不设 lane-lead）；波次：wave1（A/B/D 并行）→ reviewer → wave2（C 文档/分层收口）→ reviewer → 父会话 E 收口

## 本轮目标

| 项 | 本轮 | 判据（腿） |
|---|---|---|
| ① **最简 loop 回归**（用户口径：一轮汇报完进入空闲时自动补一条消息；**不得做成 nudge/系统消息唤醒形式**）：在 pi-auto 的 session 单元 `beforeSettle` 里，`keepAlive`（`auto_switch on`）且 outcome=completed、无等待件、未触发交接线时，返回 `agent_before_settle` 边界结果 `{entries:[...(event.entries??[]), {type:"custom_message", customType:"pi-auto-continuation", display:true, content: loopText(round)}], continue:true}` + `phase:"continue"` + 审计（参考旧 pi-auto 0.x `git 2d2af17^:extensions/pi-auto.ts:184-189/1682-1697`）；**不走** `rt.wake`/`sendUserMessage`/`【pi:auto:loop】` 标签（那是 nudge 形式，违背初衷）。**不做**倒计时/工具/单独状态机/多轮上限。`PI_AUTO_LOOP=off` 可关；loop 关时保持现状（idle 轻推已废弃默认关）。纯文案/开关判据放 `pi-auto/src/policy/loop.ts`（policy 只依赖 kit），驱动放 `settle.ts`；同步 README/工具描述与测试（含 off/等待件/默认开/aborted 阴性） | 做（lane A 重做） | `A1` |
| ② 剩余拆分（继续 split-units 审计 C4）：`pi-mailbox/src/delivery.ts`（730 行）拆 `src/delivery/plan.ts`（纯决策 `planDelivery`/类型/常量）+ `src/delivery/drain.ts`（台账/`drainInbox` 副作用），`delivery.ts` 留纯 re-export barrel；公开导出/行为/用例不变 | 做（lane B） | `B1` |
| ③ 剩余拆分（审计 C6）：`pi-agent-handoff/extensions/pi-agent-handoff.ts`（470 行）拆 `extensions/parts/*.ts`（工具面/命令面/事件面），入口只留装配与 `export default`；同步依赖入口源码文本的用例与契约 C14/C15 读取面（可读 `entry + parts`，判据不放宽）；行为/导出/用例不变 | 做（lane D） | `D1` |
| ④ 分层整理与文档收口：① plugin-review structure 余下 5 条 P2/P1 清零（4 个 L1 包 README 补 `install/env/troubleshoot` 主题；`pi-hub-client/index.mjs:resolveHubEndpoint` 是 G5 唯一 owner 被误报为重复候选 ⇒ `scripts/plugin-review.mjs` 白名单加 `pi-hub-client` 并说明理由）；② `docs/ownership.md`/`docs/capabilities.md` 同步 loop 归属、拆分后路径/行号（A/B/D 落盘后按实际改）；③ 修 `pi-session-integrity/README.md` 版本漂移（写 0.6.0 未发布，实际 0.10.7） | 做（lane C，wave2） | `C1` |
| ⑤ 版本/CHANGELOG/registry/catalog/lock/README 回填、commit、tag、双推、发版、`verify --content`、快照 | 父会话收口（lane E） | `E1` |

## lane 表（文件互斥）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | `pi-auto/src/policy/loop.ts`(新)、`pi-auto/src/units/session/settle.ts`、`pi-auto/src/units/session/switch.ts`、`pi-auto/test/{helpers,loop.test,pi-auto.test}.mjs`、`pi-auto/README.md`（不改版本/CHANGELOG/其他包） | 最简 loop 回归（policy 纯函数 + settle 驱动 + 测试 + README/工具文案） | `A1` |
| **B** | `pi-mailbox/src/delivery.ts`、`pi-mailbox/src/delivery/**`(新)、`pi-mailbox/test/**`（不改版本/CHANGELOG/其他包） | delivery.ts 拆 plan/drain + barrel，导出/行为保持 | `B1` |
| **D** | `pi-agent-handoff/extensions/pi-agent-handoff.ts`、`pi-agent-handoff/extensions/parts/**`(新)、`pi-agent-handoff/test/{handoff-api,support}.test.mjs`、`tests/contracts/contract-check.mjs`（后者仅在 C14/C15 读取面必须同步时改，判据不得放宽） | handoff 扩展装配拆子模块 + 源码文本用例/契约读取面对齐 | `D1` |
| **C** | `docs/ownership.md`、`docs/capabilities.md`、`scripts/plugin-review.mjs`、`pi-session-inject/README.md`、`pi-hub-client/README.md`、`pi-source-gate/README.md`、`pi-project-rules/README.md`、`pi-session-integrity/README.md` | 文档/分层收口：ownership/capabilities 同步（含 loop/拆分后锚点）+ 4 README 补主题 + plugin-review 误报修正 + 版本漂移修正 | `C1` |
| **E** | 父会话收口：`package.json`、`package-lock.json`、`registry.tsv`、`sessions.md`、`README.md`、`pi-plugins-ecosystem/{catalog.json,test/**}`、`*/package.json`、`*/CHANGELOG.md` | 版本/CHANGELOG/台账/README 回填 + commit/tag/双推/发版/verify --content/快照 | `E1` |

## loop 语义（lane A 按此实现，C 按此写文档）

- 触发点：`agent_before_settle`（`settle.ts` 的 `beforeSettle`）里 `event.outcome === "completed"`、`keepAlive === true`、交接线未命中、`pending().timers+jobs === 0` 之后。
- 动作（旧 loop 正形，非 nudge）：`rt.clearIdle(); rt.touch(ctx, { phase: "continue" }); rt.nudgeAttempts = 0; audit({ kind: "continue", round, cwd })`，并 return `{ entries: [...(event.entries ?? []), { type: "custom_message" as const, customType: "pi-auto-continuation", display: true, content: loopText(round) }], continue: true }`。**不调用** `rt.wake` / `sendUserMessage`，不写 `kind:"loop"`，不加 `【pi:auto:loop】` 标签（`WakeKind` 也不需要新枚举）。
- 文案：`pi-auto/src/policy/loop.ts` 导出 `loopText(round): string`（普通续轮草稿文本，参考旧 `continuationText`；无 notifyTag、≤2 行、一个下一步）+ `loopEnabled(env = process.env): boolean`（`PI_AUTO_LOOP` 为 `0/off/false/no` ⇒ false，默认 true）。
- 负向：`auto_switch off`（keepAlive=false）不 loop；有等待件（timer/bg）走 `timer-wait` 不 loop；`PI_AUTO_LOOP=off` 不 loop（走原 idle 分支，默认仍不排）；`outcome!=completed` 走既有错误轻推路径不 loop；交接线命中仍优先交接提醒。
- 不做：倒计时、grow_loop/loop 工具、计数上限、独立状态文件、定时器、nudge/wake 形式系统消息。

## 硬约束

- 腿一律 `legs/<域><n>-<名>.sh` 一个文件，不在 `gate.sh` 里内联长脚本。
- 不自抄 PASS/FAIL 计数：`gate.sh` 只 `source` `~/.pi/agent/bin/gatekit.sh`。
- 写面已声明在 `expected-paths.txt`；不碰别的 lane 的文件；同一时刻只让无文件交叉的 lane 并行。
- 行为保持：拆分只搬不改语义；公开导出与 CLI/入口行为不变；A/B/D 各自包用例必须绿；全量 `bash tools/verify.sh` 在 E 收口前必须绿。
- A/B/D 不 bump 版本号、不写 CHANGELOG（归 E）；C 不改产品代码（`scripts/plugin-review.mjs` 只加白名单并保持其余判据）。
- 复核下沉：wave1 产出后派产出方之外的 `reviewer` 独立重跑同 gate + 抽核（必须自己跑，不采信自报）；C 落盘后再派第二轮 reviewer。
- 数字/锚点必须可复算；不改 `.pi/plans/` 下其他轮次文件。

## 验收

1. `bash .pi/plans/refactor-loop-layers-20261219/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/refactor-loop-layers-20261219` 无 FAIL（WARN 要能说出理由）。
3. 发版后 `bash tools/verify.sh --content` 全绿，快照一致，`shipcheck` 全绿。
