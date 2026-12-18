# LANE: deliverAs 合并口径（保守 followUp）— 2026-12-07

> 用户 2026-12-06 晚决定：`pi-mailbox` 合并批「取最新一条」会把 followUp 的交接提醒抬成 steer（插当前轮），
> 延期到 2026-12-07 07:40 一次性任务处理。真源：`pi-mailbox/contract.md` §2 读方语义 6。

## 边界

- 可写：`pi-mailbox/index.ts`、`pi-mailbox/contract.md`、`pi-mailbox/README.md`、`pi-mailbox/CHANGELOG.md`、
  `pi-mailbox/test/presence.test.mjs`、本 lane 文件。
- 禁写：其他包、`pi-mailbox/package.json`（版本 bump 是发版门）、`bin/contract-check.mjs`（除非 gate 要求，本轮不改）。

## 目标语义

合并批（同一轮扫描里 ≥2 条 `from==="pi-auto"`）的投递时机：**只要批里有一条解析为 `followUp`，整批 `followUp`**；
全是 `steer` 才 `steer`。单条件行为不变（各自 `resolveDeliverAs`）。`followUp` 只来自消息自带字段或
`PI_MAILBOX_DELIVER`（两者都已解析进逐条 `resolveDeliverAs`）。

## 实现要点（worker 自定，但须满足）

1. `planDelivery()` 的 `merged` 带出该批时机（纯函数，可离线断言）；`drainInbox()` 直接用它，
   删掉「取最新一条（reverse/find）」那段。
2. 注释说明为什么保守：pi-auto 用 `followUp` 的只有 handoff（`pi-auto/src/session/handoff.ts:128`），
   同批晚到的 timer/bg/idle 是 `steer`，不得把「等本轮收尾」抬成「插进当前轮」。
3. `contract.md` §2 第 6 条改写 + §6 变更记录一行（兼容变更，`contractVersion` 不变）。
4. 用例（`pi-mailbox/test/presence.test.mjs`）：
   - (a) 同批 handoff(followUp) + 晚到 timer(steer)（文件顺序 handoff 在前）⇒ 整批 followUp；
   - (b) 全 steer ⇒ steer；
   - (c) 两种文件顺序都覆盖（steer 先到、followUp 后到 ⇒ 仍 followUp）；
   - (d) 单条 followUp 不受影响；单条 steer 仍 steer。
5. `pi-mailbox/README.md` 与 CHANGELOG（`## Unreleased`）同步改口径；`pi-auto` 侧有「最新一条」注释/文档
   （`grep -rn deliverAs pi-auto`）一并改。

## gate

- `bash .pi/plans/handoff-auto-mailbox-seam-20261206/gate.sh --lane mailbox`
- `node pi-mailbox/bin/contract-check.mjs`（`SUMMARY pass=17 fail=0`）
- `node --test 'pi-mailbox/test/*.test.mjs'`

## 台账

**2026-12-07 worker 填。**

改了哪些文件（全部在 lane 边界内，未提交、未 bump 版本、未动其它包）：

1. `pi-mailbox/index.ts`
   - `DeliveryPlan.merged` 改为 `{ text, files, deliverAs: DeliverAs }`；`planDelivery(items, env = process.env)`
     多带了一个 `env` 形参（便于纯函数断言 / 跨包用例不读真实环境）。
   - 合并批时机：`auto.some(it => resolveDeliverAs(it.message, env) === "followUp") ? "followUp" : "steer"`，
     并在源码注释里写明保守理由（pi-auto 只有 handoff 用 followUp，`pi-auto/src/session/handoff.ts:128`；
     同批晚到的 timer/bg/idle 是 steer，不得把「等本轮收尾」抬成「插当前轮」）。
   - `drainInbox()` 删掉 `[...plan.merged.files].reverse().map(f => messageByFile.get(f)).find(Boolean)` +
     `resolveDeliverAs(newest ?? {})`，直接用 `plan.merged.deliverAs`；顺带删掉只服务于那段查找的
     `messageByFile`（已无读者）。
2. `pi-mailbox/contract.md`：§2 第 6 条末句「取**最新一条**的时机」→ 保守口径段（含理由）+ 单条不受影响；
   §6 加 `2026-12-07 | 1 | …（兼容变更，版本不变）` 一行。
3. `pi-mailbox/README.md`（第 78 行附近，「投递时机」节末）：改口径为「有一条 followUp ⇒ 整批 followUp」。
4. `pi-mailbox/CHANGELOG.md`：顶部新增 `## Unreleased` 一条（含理由 + `contractVersion` 不变）。
   历史版本条目正文不动（0.4.0 那条「取最新一条」是当时事实）。
5. `pi-mailbox/test/presence.test.mjs`：新增「合并批的 deliverAs」小节 5 条用例 ——
   (a) handoff(followUp) 在前 + 晚到 timer(steer) ⇒ 整批 followUp（真实 `boot` + `session_start`，断言
   `sentOptions[0].deliverAs`）；(b) 全 steer ⇒ steer（同上，行为级）；(c) 反向文件顺序 ⇒ 仍 followUp（行为级）；
   (d) 单条 followUp / 单条 steer 各一条（行为级，含 `PI_MAILBOX_DELIVER` 隔离）；外加一条纯函数用例
   （`planDelivery` 两种顺序 + 全 steer + `PI_MAILBOX_DELIVER` 批级回退 + 单条不合并）。
6. `pi-auto` 侧**无改动**：`grep -rn 'deliverAs' pi-auto` 只有 `src/session/handoff.ts:128`（写 `followUp`）、
   `src/contract/mailbox.ts`（字段类型/落盘）与 `CHANGELOG.md:101`（0.11.3 历史条目，未提「合并取最新」），
   没有需要改的注释/文档。

命令与 rc：

| 命令 | rc | 结果 |
|---|---|---|
| `node --test 'pi-mailbox/test/*.test.mjs'` | 0 | `tests 45 / pass 45 / fail 0`（新增 5 条） |
| `node pi-mailbox/bin/contract-check.mjs` | 0 | `SUMMARY pass=17 fail=0` |
| `bash .pi/plans/handoff-auto-mailbox-seam-20261206/gate.sh --lane mailbox` | 0 | `PASS=8 FAIL=0 SKIP=0` |

阴性控制（临时把「只要一条 followUp」改回「取最新」= `resolveDeliverAs(auto[auto.length - 1].message, env)`）：

- 全量：`node --test 'pi-mailbox/test/*.test.mjs'` rc=1，`pass 43 / fail 2` ——
  红的正是 `(a) 同批 handoff(followUp) 在前 + 晚到 timer(steer) ⇒ 整批 followUp`
  （`actual: 'steer'` vs `expected: 'followUp'`）与纯函数用例「合并批 deliverAs 是 planDelivery() 的纯函数输出」。
- `(c)` 反向顺序在阴性控制下仍是绿的 —— 这是语义使然（最后一条就是 followUp），(c) 守的是「结论与顺序无关」，
  真正区分新旧口径的是 (a) + 纯函数用例；两者都真红，已确认不是空跑。
- 还原（`cp /tmp/index.ts.good pi-mailbox/index.ts`）后重跑 rc=0、`pass 45 / fail 0`，contract-check 与 gate 同样 rc=0。

偏离：无。测试全部用 `mkdtemp`（`boot()` 里 `mkdtempSync` + `HOME` 重定向），未动 `~/.pi/agent/state`；
未改 `package.json` / `bin/contract-check.mjs` / `gate.sh` / 其它包；`git diff --cached` 为空（无 staged）。

---

## L0 复核 + 非产出方 review（2026-12-07）

**VERDICT: APPROVE-WITH-NITS**（P1=0；非产出方 reviewer 独立重跑 4 条命令全 rc=0，阴性控制真红）。

| 命令（reviewer 自跑） | rc | 末行 |
|---|---|---|
| `node pi-mailbox/bin/contract-check.mjs` | 0 | `SUMMARY pass=17 fail=0` |
| `node --test 'pi-mailbox/test/*.test.mjs'` | 0 | `tests 45 / pass 45 / fail 0` |
| `gate.sh --lane mailbox` | 0 | `PASS=8 FAIL=0 SKIP=0` |
| `gate.sh --lane all` | 0 | `PASS=22 FAIL=0 SKIP=0` |

阴性控制：改回「取最后一条」⇒ (a) 与纯函数用例真红（`actual 'steer' expected 'followUp'`）；
`PI_MAILBOX_DELIVER=followUp` 全量跑确认新用例不受 env 泄漏影响（隔离有效）。

### NITS 处置（本批一并修，已重跑 gate）

| 来源 | 项 | 处置 |
|---|---|---|
| review P2 | `pi_cleanup()` 重写零测试覆盖 | `pi-auto/test/lib.test.sh` 加五态用例（live / dead-fresh 保留；dead-old / 缺 pid / 坏 JSON 删）；阴性控制：让「缺 pid」不删 ⇒ `FAIL: 缺 pid 的状态文件要删`，还原 45/45 绿 |
| review P3 | `contract.md` 「只是晚一个窗口」与下文「followUp 会排一整轮」措辞矛盾 | 改为「至多晚到本轮收尾」 |
| review P3 | `pi_trim_logs` 把注入的 `PI_AUTO_TODAY` 与文件 mtime（墙钟）比 ⇒ 测试态全轮转 | 活动日改回系统日期，marker 仍走 `pi_today`；用例 mtime 改挂墙钟日 |
| review P3 | `PI_AUTO_TODAY` 生产导出会让 shell/TS 两侧判不同日 | lib.sh 注释标「生产勿导出」 |
| L0 额外 | `pi_launch_lock_acquire` 的 `exec 9>"$f" 2>/dev/null` 把**整个进程 stderr 永久接 /dev/null**（lock 之后所有 fail()/报错静默，只看到 rc=1） | 改 `{ exec 9>"$f"; } 2>/dev/null` 限定作用域；阴性控制现在能直接看到 `FAIL:` 原因 |

复跑（修完 NITS 后，L0 自跑）：`gate.sh --lane all` rc=0 `PASS=22 FAIL=0`；`contract-check` 17/17。
