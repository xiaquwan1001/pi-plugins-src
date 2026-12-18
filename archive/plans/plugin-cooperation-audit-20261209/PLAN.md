# PLAN — 插件间配合取证审计（2026-12-09）

用户口径：上一轮只是「检查 handoff 与 auto 之间的问题但没有具体证据」。本轮要**派子代理全面调查插件之间的配合**：
API 接口是否清晰、功能是否真的实现、是否会落到卡住不动的状态、是否有死分支、是否有隐式依赖耦合、是否有可化简的部分。
**本轮只取证，不改产品代码。**

判据（所有 lane 共用）：每条结论必须能指回 **file:line + 一条可复跑命令的输出**；跑不动就标「未验证」并写阻塞原因。
禁止把「读起来像」写成结论。

## L0 基线（本会话实测，2026-12-09T02:2xZ）

| 项 | 读数 | 命令 |
|---|---|---|
| 跨仓契约门 | **pass=20 fail=0** | `node pi-mailbox/bin/contract-check.mjs` |
| 包测试 | pi-auto 81/81 · handoff 76/76 · mailbox 57/57 · undo 14/14 · session-integrity 38/38 · reload-queue 17/17 · context-meter 13/13 · write-guard 72/72 | `node --test '<pkg>/test/*.test.mjs'`；write-guard 用 `npm run check -w pi-file-write-guard`（它的测试是 .ts，**不是 .mjs**） |
| typecheck | rc=0 | `npx tsc -p tsconfig.json --noEmit` |
| 第 6 轮审计门 `--lane all --fast` | **SUMMARY pass=45 fail=3 skip=13** | `.pi/plans/plugin-audit-20261208/gate.sh --lane all --fast` |
| 其中真 FAIL | ① `A:mono:fast rc=0`（monorepo 门：`B:registry drift README.md`）② `A:handoff 入口变薄`（400 行 > 380 的判据）③ `A:registry 与目录一致`（`python3 build.py --check` → `drift README.md`） | 同上门命令 |
| 运行时状态卫生 | `~/.pi/agent/state/auto/` 有 **947 个 session-*.json**（337,715 B），其中 **940 个 pid 已死**；phase 分布 start=678 / settled=265 / settle=3 / idle-wait=1；`audit.log` 725 KB 持续增长；`state/auto/bg/` 110 个目录 | 见 `lanes/L0-baseline/state-count.md` |
| 活跃会话 | 7 个 live pi 进程，状态文件 updatedAt 都在 15s 内 ⇒ 轮询在跑；无「due 已过 10 分钟还没被叫醒」样本 | 同上 |

> 读法：门 3 条红的都是**上一轮整改没收口**（D5.4 拆分判据/生成物漂移），不是新 bug；但它们说明「门绿」不可作为整体结论。

## Lane 表

| lane | 边界（只读） | 问题 | 产出 |
|---|---|---|---|
| L1 `seam` | pi-agent-handoff × pi-auto × pi-mailbox × 已装 pi-subagents | 交接状态机逐跳、卡住点枚举、e925021 是否真修、死分支、隐式耦合 | `lanes/L1-seam/FINDINGS.md` |
| L2 `auto` | pi-auto 单包 + pi-hub boot/systemd 衔接 | 状态 schema/GC、卡住/活锁、死分支、文档 vs 代码、外部依赖 | `lanes/L2-auto/FINDINGS.md` |
| L3 `api` | 全部包公共接口面 + contract-check + kit/mcp | 接口清单、契约门覆盖与假绿、跨包共享路径/env/协议副本、版本漂移、死导出、化简 | `lanes/L3-api/FINDINGS.md` |
| L4 `rest` | mailbox / session-integrity / reload-queue / context-meter / undo / write-guard | 功能真实性、卡住点、死分支、包间读写交集、files/exports 一致性、化简 | `lanes/L4-rest/FINDINGS.md` |

## L0 收口动作（lanes 回来后）

1. 汇总去重 → `REPORT.md`：按 P0/P1/P2/P3 分级，每条带证据锚点；
2. 对「互相矛盾/证据不足」的条目回查原始代码，不采信子代理自报；
3. 给出「该修 / 该删 / 该并」的最小动作清单（不在本轮实现）；
4. 明确「未验证清单」与需要的运行时构造。
