# LANE L2：pi-auto-state（状态根单一真源 + 信箱别名 + plan.json 前向兼容）

- lane lead：worker（独立 session）
- 文件边界：`pi-auto/**`（本 lane 独占该仓；未触碰 `pi-mailbox` / `pi-session-lock` / `pi-wechat-gateway` / `.pi/plans/**`）
- 依据：`PLAN.md` D1/D2/D3/D8 + `AUDIT §1.2 §1.3 §3.1`；gate：`bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L2`
- 版本/发布：不升版本号（0.11.1 不动）、不发 npm、不 commit（`git status` 只有 6 个已修改文件、0 个已暂存）；CHANGELOG 记 Unreleased。

## 结论

三处硬伤全部修到「单一真源 / 响亮失败」，`gate.sh --lane L2` 从红到 **exit 0**：

```
# 红基线（gate-baseline.txt 与派单时实跑一致）
FAIL contract(L2) FAIL C5 autoRoot() 行为 … FAIL C6 bash↔TS 三个路径逐字一致 … FAIL C7 plan.json version>2 拒写 …
SUMMARY pass=1 fail=1 skip=1

# 修复后
PASS bounds(L2) 所有改动在各仓白名单内
PASS contract(L2) 3 条 · log=/tmp/gate-contract-L2.log
PASS tests(L2) log=/tmp/gate-tests-L2.log
SUMMARY pass=3 fail=0 skip=0        exit=0
```

1. **`PI_AUTO_STATE_DIR` 双义（AUDIT §1.2 / D2）**：`src/state.ts:autoRoot()` 改为
   `PI_AUTO_AGENT_STATE || <agentDir>/state/auto`，与 `lib.sh:PI_AUTO_AGENT_STATE` 同名同义；
   `PI_AUTO_STATE_DIR` 只留给 CLI 运行态（`lib.sh` 的 `pi_state_file` / `sid.*` / `.locks` / `night` / `logs`
   **一行未改**）。`planFile()` / `timersReqDir()` / `statePath()` 都经 `autoRoot()`，因此 plan、`timers/req/<pid>`、
   `session-<pid>.json` 三处 bash↔TS 逐字一致（含 `PI_AUTO_STATE_DIR` 被设置的情形）。
2. **信箱根别名（AUDIT §1.1 / D1）**：`src/state.ts` 新增 `mailboxRoot(env)`：
   `PI_MAILBOX_DIR` > 旧名 `PI_AUTO_MAILBOX_DIR`（只读别名）> `~/.pi/agent/mailbox`（默认不变）；
   `enqueueMailbox()` 与 `extensions/pi-auto.ts` 的 `auto_switch off` 清场（`clearPendingForOff`）都走它。
   **不 import `pi-mailbox`**，依赖方向仍是单向（写方同式实现，与 D1 的“import 或同式实现”一致）。
3. **plan.json 前向兼容（AUDIT §1.3 / D3）**：`readPlan` 读 `version > 2` 的 plan 时**原样保留版本号**（不降级）；
   `updatePlan` 对 `version > 2` **拒写**并抛错（文案含 `version=N`、文件未改动、升级指引），原文件零字节改动；
   写回改为 `{...raw, ...mutated}`，本版本不认识的**顶层键原样保留**，`version` 不再被静默改写。
   `auto_schedule` / `auto_today` 的四个写入点都已把异常翻成 `isError` 文案（`auto_today clear` 补了 try/catch）。

## 改动文件（仅 `pi-auto/**`）

| 文件 | 变更 |
|---|---|
| `src/state.ts` | `autoRoot()` 改 D2；新增 `mailboxRoot(env)`；`enqueueMailbox()` 改走它；新增 `PLAN_VERSION`、内部 `readPlanRaw()`；`readPlan()` 保留盘上 version；`updatePlan()` 拒写 >2 + `{...raw, ...plan}` 写回；`planFile()` 注释改对（P3 §3.1） |
| `extensions/pi-auto.ts` | 头部状态注释同步（`PI_AUTO_AGENT_STATE` 才是状态根）；`clearPendingForOff()` 用 `mailboxRoot()`；`auto_today clear` 的 `updatePlan` 加 try/catch → `isError`；去掉已无用的 `node:os` import |
| `test/parity.test.mjs` | 新增 helper `withEnv` / `bashProbe`；**新格 A** 三处路径逐字对拍（3 个 env 场景）；**新格 B** `version:3` 拒写 + 原文件字节不变 + v2 未知顶层键保留；文件头注释补对拍项 |
| `test/pi-auto.test.mjs` | 新增 `mailboxRoot()` 优先级 + 投递落点回归；`createHost()` 先清宿主注入的 `PI_SUBAGENT_*`/`PI_ASYNC_NATIVE_RUNNER`；夹具改用 `PI_MAILBOX_DIR`、`host.inbox()` 走 `mailboxRoot()` |
| `README.md` | 新增「两个状态根：别把 override 名字串用」表（`PI_AUTO_AGENT_STATE` vs `PI_AUTO_STATE_DIR` vs `PI_AUTO_PLAN_FILE`）；信箱根优先级；plan.json 前向兼容口径；投递根说明 |
| `CHANGELOG.md` | 新增 `## Unreleased`（三条修复 + 回归 + 测试隔离，注明 57→60） |

`lib.sh` **未改**（D2 指定它就是 `PI_AUTO_AGENT_STATE` 的真源；`pi_state_file`/`sid.*`/`.locks` 保持不动）。

## 回归用例（每条硬伤都有）

| 用例 | 位置 | 断言 |
|---|---|---|
| 状态根三路径对拍（**新格 A**） | `test/parity.test.mjs` | 3 个 env 场景（只设 `PI_AUTO_STATE_DIR` / 设 `PI_AUTO_AGENT_STATE` / 只设 `PI_AUTO_PLAN_FILE`）下，bash 的 `$PI_AUTO_PLAN_FILE`、`$PI_AUTO_AGENT_STATE/timers/req/<pid>`、`$PI_AUTO_AGENT_STATE/session-<pid>.json` 与 TS 的 `planFile()`、`timersReqDir(pid)`、`statePath(pid)` **逐字相等**，且等于 D2 期望根 |
| plan 前向兼容（**新格 B**） | `test/parity.test.mjs` | `version:3` + `extraTop`/`futureFlag`：`readPlan().version === 3`（读可以）；`updatePlan` 抛 `/version=3/` 与 `/升级/`；**拒写后文件字节完全不变**；v2 写回时 `version` 仍为 2、未知顶层键保留、已认识字段照常更新 |
| 信箱别名 | `test/pi-auto.test.mjs` | `mailboxRoot()` 四种 env 优先级（含默认 `~/.pi/agent/mailbox` 不迁移）；两个都设时 `enqueueMailbox()` 只落 `PI_MAILBOX_DIR/inbox/<pid>/`，旧名目录不存在 |
| 子进程判据 | `test/pi-auto.test.mjs` | 原有「子代理 / async runner 进程不参与」仍保留（专测 `inChildProcess()` 判据本身） |

## 一处 L0 checker 口径 bug（已报裁定，L2 未越界改）

`contract-check.mjs` C6 初版把 bash 探针写成 `"$PI_AUTO_AGENT_STATE/timers/req"`（漏 pid），却拿
`timersReqDir(123)`（带 pid）对比 —— 按 D8 的 `timersReqDir(pid)` 语义不可能相等。已按裁定 **A** 处理：
L0 把探针改成 `"$PI_AUTO_AGENT_STATE/timers/req/123"`，L2 保持 `timersReqDir(pid)` 语义不动、parity 新格 A 用
`req/<pid>` 口径对拍。`contract-check.mjs` / `gate.sh` 均未由本 lane 修改。

## 复跑证据

```bash
bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L2
#   PASS bounds(L2) / PASS contract(L2) 3 条 / PASS tests(L2) / SUMMARY pass=3 fail=0 skip=0 / exit=0

node .pi/plans/plugin-interface-remediation-20261205/contract-check.mjs --lane L2
#   PASS C5 autoRoot() 行为 3 例
#   PASS C6 bash↔TS 三个路径逐字一致（PI_AUTO_STATE_DIR 已设）
#   PASS C7 plan.json version>2 拒写 updatePlan 抛出
#   SUMMARY pass=3 fail=0

npm --prefix pi-auto test
#   ℹ tests 60 / pass 60 / fail 0   （原 57 条全在，新增 3 条：parity A、parity B、mailboxRoot）

npm --prefix pi-auto run test:shell
#   lib.sh gate: OK / schedule gate: OK

npm --prefix pi-auto run validate     # test + test:shell + check + pack:dry
#   exit 0（pack:dry 18 文件，未生成 tarball）
```

## 诚实说明 / 残余风险

1. **测试隔离改动**：`createHost()` 现在先删 `PI_SUBAGENT_CHILD`/`PI_SUBAGENT_PARENT_SESSION`/`PI_SUBAGENT_DEPTH`/
   `PI_FABRIC_*`/`PI_ASYNC_NATIVE_RUNNER`。原因：本仓扩展在子代理进程里**按设计不注册**，而这些变量由编排宿主注入；
   不清掉时在编排 session 里跑 `npm test` 会 39 条全片误红（**与本 lane 改动无关**，基线 stash 复现同样 39 红）。
   `inChildProcess()` 判据本身仍有专测，未削弱覆盖面。
2. **旧版本 plan 的写入**：`version` 缺失或 `< 2` 的 plan 在 `updatePlan` 时仍会写成 `2`（沿用旧行为，属向上规范化，
   不是 D3 说的“静默降级”）；`version > 2` 一律拒写。若 L0 要求连“1→2”也报错，需要再改一处判据（当前无 v1 数据在跑）。
3. **`mailboxRoot()` 与 `pi-mailbox:mailboxRoot()` 是两份同式实现**（hide 依赖，不由本仓 import）。两边的
   优先级/默认值靠 L1 的契约用例 + 本 lane 的单测各自守住；若将来 D1 改优先顺序，两处需同改。
4. **未改 bash 侧 plan 写入**（`pi_plan_apply` 用 jq、本就保留未知键，AUDIT §1.3 明确“保持原样”）。

## 待裁定分歧

无阻塞项。唯一需要 L0 知晓的口径选择：上述残余风险 1（测试夹具清子进程 env）是**测试代码**改动，
目的是让 `gate.sh` 的 S 段在编排宿主（子代理）环境里也能给真信号；若 L0 要求“测试不得感知宿主形态”，
可回退这 3 行并改为在 gate 调用处 unset —— 但那需要改 L0 的 `gate.sh`，不在本 lane 边界内。

## 复现命令

```bash
cd ~/pi-plugins
bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L2
node .pi/plans/plugin-interface-remediation-20261205/contract-check.mjs --lane L2
npm --prefix pi-auto test
npm --prefix pi-auto run test:shell
cd pi-auto && git status --porcelain   # 6 个 M、0 暂存、无 tarball
```
