# LANE L1: mailbox-contract —— 信箱单一真源 + 契约 v1 + 契约自检

> L1（lane lead）唯一产物。L0 只读本文件的 `## 现状`，不读 L2 原始输出。

## 边界

- 本轮允许改：`pi-mailbox/**`（含新增 `contract.md`、`test/`）、`pi-session-lock/core.mjs`（仅 mailboxDir 解析 +
  `CORE_API_VERSION`）、`pi-session-lock/follow.mjs`（仅 mailbox 目录解析）、`pi-session-lock/test/`、
  `pi-session-lock/CHANGELOG.md`、`pi-wechat-gateway/src/config.ts`（仅 mailboxDir 解析）、
  `pi-wechat-gateway/test/config.test.mjs`
- 禁止改：`pi-auto/**`（L2）、`pi-wechat-gateway/{package.json,package-lock.json,src/gateway.ts,src/main.ts,src/vendor-probe.ts}`（L3）、
  `pi-session-lock/README.md`（L5）；不发 npm、不改版本号（CHANGELOG 只记 Unreleased）、不 git commit
- 资源：无（纯 Node/无编译，测试 <2min）

## 子单（L1 自身，非 L2）

| # | 任务 | 文件边界 | Verify 命令 | 状态 |
|---|---|---|---|---|
| 1 | `pi-mailbox/index.ts` 导出 `mailboxRoot(env)`（D1），四个路径常量与 `bin/mailbox-send` 都走它 | `pi-mailbox/index.ts`、`pi-mailbox/bin/mailbox-send` | `node .pi/plans/plugin-interface-remediation-20261205/contract-check.mjs --lane L1`（C1/C3/C4） | 完成 |
| 2 | session-lock：`core.mjs` 加 `CORE_API_VERSION=1` + `mailboxRoot(env)`；`follow.mjs` 同源解析 | `pi-session-lock/core.mjs`、`follow.mjs` | `npm --prefix pi-session-lock test` + C4b | 完成 |
| 3 | wechat：`mailboxDir` 走同一优先级（`PI_WECHAT_MAILBOX` 降级为别名） | `pi-wechat-gateway/src/config.ts` | `npm --prefix pi-wechat-gateway test` | 完成 |
| 4 | 新增 `pi-mailbox/contract.md`（`contractVersion: 1`、presence/inbox 字段表、5 写方、时间戳口径） | `pi-mailbox/contract.md` | C2 | 完成 |
| 5 | 读方 `session_start` 一次契约自检（目录可创建 + presence 可解析 + 版本一致），只 notify+记日志、绝不抛 | `pi-mailbox/index.ts`（`selfCheckMailbox`）、`test/presence.test.mjs` | `npm --prefix pi-mailbox test` | 完成 |
| 6 | 跨包用例：4 个写方真实 payload → `planDelivery()`，断言全额投递 / 去重 / 过期扣下 | `pi-mailbox/test/contract.test.mjs` | `npm --prefix pi-mailbox test` | 完成 |

## 现状

- lane gate：`bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L1` → **退出码 0**
  （`pass=3 fail=0 skip=0` / `SUMMARY`；contract 段 5/5：C1 C2 C3 C4 C4b；tests 段「子代理态 + 干净态 双绿」）
  —— 基线红记录见下「基线」段
- 产物：`/home/xuqianhui/pi-plugins/pi-mailbox/contract.md`（新建）+ `pi-mailbox/test/contract.test.mjs`（新建）
- 越界：`git status --porcelain` 三仓共 16 项属本 lane（A 段 `own=16 shared(其它 lane)=7 无主=0`）；
  `shared` 是 L3/L5 在 `pi-wechat-gateway`/`pi-session-lock` 的并行改动，不是本 lane 的
- 未决分歧：无（D1 的默认值/别名降级两条按 PLAN 实施；`pi-auto` 侧 `PI_MAILBOX_DIR` 由 L2 落地，本 lane 未碰）

### 基线（改前，同一命令）

```
FAIL contract(L1) FAIL C1 五方都认 PI_MAILBOX_DIR 缺: pi-mailbox/index.ts,pi-mailbox/bin/mailbox-send,pi-auto/src/state.ts,pi-wechat-gateway/src/config.ts
                  FAIL C2 pi-mailbox/contract.md 存在且含版本+两类文件字段 文件不存在
                  FAIL C3 mailboxRoot() 行为 未导出 mailboxRoot(env)
PASS bounds(L1) / PASS tests(L1)
SUMMARY pass=2 fail=1 skip=0      # 退出码 1
```

## 实现要点（给复核者对读用）

1. **根解析（D1）五处同式**：`PI_MAILBOX_DIR` > `PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`；
   空串/空白按「没设」；默认**不跟** `PI_CODING_AGENT_DIR`（不迁移数据）。
   `follow.mjs` 直接 `import { mailboxRoot } from "./core.mjs"`，不复制一份。
2. **契约自检**：`pi-mailbox/index.ts:selfCheckMailbox(root, version, isAlive)` 纯函数（可注入 `isAlive`，同
   `collectInboxGarbage` 的既有写法）→ `session_start` 里跑一次：失败则 `ui.notify` 一次 + `logs/error.log`
   （`where:"contract-selfcheck"`），**不抛**。只看活 pid 的名册条目（死 pid 残留算垃圾不算漂移）。
3. **新增 `isExpired(message, now)`**：只是把 `drainInbox` 里内联的过期判据抽成纯函数（语义不变），
   好让跨包用例断言「过期扣下」这条语义（`planDelivery` 本身不管过期）。
4. **presence 新增 `contractVersion: 1` 字段**；`bin/mailbox-send` 的 `ts` 由本地无时区改为 ISO-8601 UTC（`Z`）。
5. 用例位置：`pi-mailbox/test/contract.test.mjs`（新，6 条）、`pi-mailbox/test/presence.test.mjs`（+2 条自检）、
   `pi-session-lock/test/core.test.mjs`（+3 条根解析/`CORE_API_VERSION`/别名）、`pi-session-lock/test/follow.test.mjs`
   （+1 条 `sendToMailbox` 环境根）、`pi-wechat-gateway/test/config.test.mjs`（+1 条优先级/别名）。
   注：`pi-session-lock/package.json` 的 `test` 脚本是固定文件清单，且该文件不属本 lane 边界 ⇒ 新断言写进已有的
   `core.test.mjs` / `follow.test.mjs`，不新增文件。

## 交回 L0 的回报（≤20 行）

1. 结论一行：信箱根收敛为单一真源（`mailboxRoot()`，D1），新增 `contract.md`（`contractVersion: 1`）+ 5 个写方对读
   清单，读方 `session_start` 做一次不抛异常的契约自检，跨包用例覆盖 4 写方 payload 的三条投递语义。
2. gate 退出码：`bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L1` → **0**
   （基线 1：C1/C2/C3 全红）
3. 产物绝对路径：`/home/xuqianhui/pi-plugins/pi-mailbox/contract.md`、
   `/home/xuqianhui/pi-plugins/pi-mailbox/test/contract.test.mjs`
4. 改动文件清单：
   - `pi-mailbox/`：`index.ts`、`bin/mailbox-send`、`contract.md`(新)、`test/contract.test.mjs`(新)、
     `test/presence.test.mjs`、`README.md`（机制段加根解析 + 指向 contract.md）、`CHANGELOG.md`、
     `package.json`（`files` 加 `contract.md`，版本未动）
   - `pi-session-lock/`：`core.mjs`、`follow.mjs`、`test/core.test.mjs`、`test/follow.test.mjs`、`CHANGELOG.md`（Unreleased）
   - `pi-wechat-gateway/`：`src/config.ts`、`test/config.test.mjs`
5. 待裁定的分歧：**无**。两条附带说明（不阻塞验收）：①`pi-mailbox/package.json` 的 `files` 加了 `contract.md`
   （契约要随包发布才可查；未改版本号、未发布）；②自检只查活 pid 名册，避免死 pid 残留文件每次启动都报。
