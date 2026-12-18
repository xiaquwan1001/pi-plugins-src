# LANE L5 — docs-misc（文档与杂项）

- lane：**L5**（`pi-sessions-index/**`、`pi-review-chain/**`、`pi-undo/README.md`、`pi-session-lock/README.md`）
- 依据：`.pi/plans/plugin-interface-remediation-20261205/PLAN.md` §L5 + `.pi/plans/plugin-interface-audit-20261205/REPORT.md` §2.2 §2.4 §2.5 §3.3
- 结论：**4 条交付全部落地，gate 从红（`fail=1`）到 `exit 0`**。未升版本号、未 publish、未 commit、未越界。

## 现状（L0 复核后第 2 轮，2026-12-05）

L0 复核通过（`gate --lane L5` 完整跑 = `pass=3 fail=0`，含 S 段），并对 3 个待裁定项给了裁定：**1 项归本批修、1 项要补、1 项不动**。本轮只在前述白名单内改：

| # | 裁定 | 本轮动作 | 判据/证据 |
|---|---|---|---|
| 一 | `sessidx --path` 拼错 = **真 bug，归本批修** | `index.csv` 增 `root` 列（`path` 语义不变）；`sessidx` 抽 `session_path(row)` = `join(root or SESS_DIR, path)`；重建索引 | 全量 **6720** 行：旧拼法缺失 **1528（22.7%）** → 新拼法缺失 **0**；`sessidx --all --path -n 2000` 输出 2000 条、缺失 **0**（其中项目会话 659 条）；前 400 行：旧 67 缺 → 新 **0/400** |
| 二 | `verdict=ok` 但 `p0/p1` 非空 = **要补** | 生成脚本的 `verdictOf` 加一致性断言（两轮共用，`ok` + 非空 `p0/p1` ⇒ throw） | 新用例 `verdict=ok 但 p0/p1 非空: 自相矛盾的输出必须抛错，两轮都拦`（含阳性对照：`ok` + 只有 `p2` 仍合法） |
| 三 | README 前向引用 `CORE_API_VERSION` | **不动**（L1 已落地 `core.mjs` 导出，gate C21 按文本过） | `contract-check.mjs --lane L5` C21 PASS |

### 第 3 轮（复核发现文档与代码不符，已修）

复核指出 `pi-session-lock/README.md` 冻结面把 `describeActivity` 写成返回 `{ state: online-idle|online-busy|online-unknown|offline }`，
**实际 `core.mjs` 返回 `{ mailbox, fresh, busy, label }`**（`session-lock.ts:363` 用的也是 `busy`/`mailbox`）。
这正是本批要消灭的「文档比代码多一个字段」类问题，已按实测改写冻结面表格，并把
「`describeActivity` 返回形状属于冻结面：`{mailbox, fresh, busy, label}`，只增字段不改名」写成显式约束。
顺手把同表里其余 4 个导出的返回形状逐个对齐实测（见下「冻结面逐项核对记录」）：`claim` 原缺 `ok`/`warning`、
`waitForRelease` 原缺 `reason`、`peek` 原来的 `state` 没给枚举、`release` 没写返回 `void` —— 全部改成实测形状。

本轮 gate：`bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L5` → **exit 0**
（`PASS bounds(L5) own=10 shared(其它 lane)=5`、`PASS contract(L5) 4 条`、`PASS tests(L5)`，`SUMMARY pass=3 fail=0 skip=0`）。
测试条数：`pi-sessions-index` **24 tests OK**、`pi-review-chain` **14 pass / 0 fail**。

## gate 与验收

| 命令 | 基线（改前） | 第 1 轮 | 现在（第 2 轮） |
|---|---|---|---|
| `bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L5` | `SUMMARY pass=2 fail=1`（C18/C19/C20 FAIL） | `pass=3 fail=0`，exit 0 | `SUMMARY pass=3 fail=0 skip=0`，**exit 0** |
| `npm --prefix pi-sessions-index test` | 16 tests OK | 22 tests OK | **24 tests OK** |
| `npm --prefix pi-review-chain test` | 11 tests pass | 13 tests pass | **14 pass / 0 fail** |

gate 明细（`/tmp/gate-l5-final4.log`）：

```
PASS bounds(L5) own=10 shared(其它 lane)=5 无主=0
PASS contract(L5) 4 条 · log=/tmp/gate-contract-L5.log
PASS tests(L5) log=/tmp/gate-tests-L5.log
SUMMARY pass=3 fail=0 skip=0
```

契约段（`contract-check.mjs --lane L5`）四条全过：C18 / C19 / C20 / C21。

## 交付 1 — pi-sessions-index：去掉硬编码项目会话目录（AUDIT §2.5）

`build-index.py` 原先写死 `~/y700-elden/.pi/sessions`、`~/coolapk-desktop-dev/.pi/sessions`（本机知识进了产品代码）。
现在改为三级解析，**一级有值就不往后猜**：

| 级 | 来源 |
|---|---|
| ① | `PI_PROJECT_SESSION_DIRS`（冒号分隔）——显式清单，设了就只用它 |
| ② | `settings.json` 的 `sessionDir`：用户级 `<agentDir>/settings.json` + 每个已知 cwd 的 `<cwd>/.pi/settings.json`（相对路径按项目根解析；pi 的 `configuration.md` 明确项目 `sessionDir` 在信任判定之前读取） |
| ③ | 已扫描到的会话 cwd 反推：`<cwd>/.pi/sessions` 存在就补扫一轮 |

- 一条项目来源都没有 ⇒ **只扫全局目录**（`PI_SESSION_DIR`，默认 `<agentDir>/sessions`），不臆测任何仓库路径。
- `parse_session()` 现在同时写 `root`（该会话的扫描根）与 `path`（相对 root）；`collect()` 保持按 realpath 去重。
- 新增纯函数：`agent_dir(env)`、`settings_session_dir(path, base, env)`、`global_session_dir(env)`、`project_session_dirs(env, probe_cwds)`、`session_dirs(env, probe_cwds)`；`collect()` 改签名 `collect(bases, since=None)` 并按 `realpath` 去重（项目目录嵌在全局目录里不会重复计入）。
- 真机自检（本机，不改仓内产物，`--out` 指向 `/tmp`）：扫到的项目目录变成
  `~/.pi/sessions`、`~/coolapk-desktop-dev/.pi/sessions`、`~/limbus-auto/.pi/sessions`、`~/y700-elden/.pi/sessions`
  —— 前两条和第三条的 `limbus-auto` 以前从来没有被硬编码过、却也扫到了，证明它是**推导**出来的，不是常量。
- 用例：`test/test_session_dirs.py`（8 条，全部临时目录合成，`HOME`/`PI_CODING_AGENT_DIR` 隔离，不读本机数据）：
  ① env 清单覆盖；② 用户级 `settings.json`；② 项目级 `settings.json`（相对路径）;
  ③ `<cwd>/.pi/sessions` 反推；④ 无项目来源 ⇒ 只有全局目录（负向控制）；
  ⑤ 端到端跑 `main()`，断言 env 来源与 cwd 反推来源的会话**都进 `index.csv`**、`index.md` 的扫描目录列表含项目目录。

## 交付 2 — pi-review-chain：使用 verdict 前显式校验（AUDIT §3.3）

生成的 workflow 脚本原来写 `const v1 = review1.structuredOutput || {}` —— 上游字段改名或子代理没提交
structuredOutput 时得到 `{}` ⇒ `blockers = 0` ⇒ 父会话看到 `verdict: "ok"`（判定悄悄变通过）。

现在脚本里有一个 `verdictOf(key, child)`，两个 review 调用之后都用它取 verdict：

```js
function verdictOf(key, child) {
  if (!child || !child.structuredOutput) throw new Error(key + ": structuredOutput missing (reviewer must submit verdict)");
  const out = child.structuredOutput;
  const verdict = out.verdict;
  if (!["ok", "blocked"].includes(verdict)) throw new Error(key + ": verdict must be ok|blocked, got " + JSON.stringify(verdict));
  const findings = [].concat(out.p0 || [], out.p1 || []);
  if (verdict === "ok" && findings.length > 0) throw new Error(key + ": verdict=ok contradicts " + findings.length + " p0/p1 finding(s)");
  return out;
}
```

- `review2`（`rounds: 2`）同样校验，不会"第二轮没输出就按第一轮收场"。
- `verdict: "ok"` 却带非空 `p0`/`p1` 属自相矛盾的输出：不信 verdict，直接 `throw`（`verdictOf` 内一处，两轮都覆盖）。
- 用例（`test/review-chain.test.mjs` +3 条，共 14 条）：
  - 假 `runs` 返回 `{ok:true}` / `structuredOutput: null` / `{}` / `{verdict:"pass"}` ⇒ 断言脚本 `throw`（数据驱动）；
  - `rounds: 2` 第二轮返回缺 `structuredOutput` ⇒ 断言 `throw`（且已派过 fix）；
  - `verdict=ok` + 非空 `p0`/`p1` ⇒ 断言 `throw`（含 `rounds: 2` 的第二轮；阳性对照 `ok` + 只有 `p2` 合法通过）。
- **负向控制**：临时把两条 guard 改成 `if (false) throw`，同一套测试立刻 `fail 2`；恢复后文件 sha256 未变、`pass 13 fail 0` ⇒ 用例确实在测这条守卫，不是空转。

## 交付 3 — pi-undo/README.md：`resetLeaf()` 标 best-effort（AUDIT §2.4）

- 行为列表里那条改为「…（这条是 **best-effort / 契约外**，见下节）」。
- 新增一节「硬撤销是 best-effort（`resetLeaf()` 在扩展契约之外）」：写明 `ctx.sessionManager` 在扩展里的类型是
  `ReadonlySessionManager`（`dist/core/extensions/types.d.ts` 的 Pick 里没有 `resetLeaf`，它只在完整
  `SessionManager` 上），因此是契约外能力；表格列「宿主提供 ⇒ 清空 leaf + 落哨兵」「缺失 ⇒ notify
  `Hard undo unavailable here` 后直接返回、不改会话树」；并说明只有「撤到空分支」这一级会降级，
  其余撤销（`navigateTree` + 哨兵 + 草稿守卫）在契约内不受影响，降级是可诊断提示而**不是静默无操作**。

## 交付 4 — pi-session-lock/README.md：列冻结面（AUDIT §4 / PLAN §L5）

在「三个消费者」表后新增「## 冻结面（外部消费者的 API 契约，`CORE_API_VERSION = 1`）」：

- 冻结导出：`CORE_API_VERSION`（当前 **1**）+ `claim` / `peek` / `release` / `waitForRelease` / `describeActivity`，
  每个都写清返回形态与 fail-open 口径（`unknown` 一律 fail-open、`release` 按 `instanceId` 只释放自己的、`waitForRelease` 超时不是异常、`describeActivity` 名册缺失退化为进程存活）。
- 语义：**只增不改** —— 加导出/加可选参数/加返回字段不升版本；删/改名/改签名/改字段含义必须
  `CORE_API_VERSION += 1` 并写迁移。`owner.json` 的 `v: 1` 是**文件格式**版本，与 import API 版本分开演进。
- 消费者：pi-hub 等进程外服务直接 `import` `core.mjs`，可用 `assert(CORE_API_VERSION === 1)` 先判兼容。
- 范围如实写明：README 其余章节的 **fork / 只读跟随 / paseo 让锁** 属于 **0.5.0** 的能力面
  （扩展 / `follow.mjs` / `bin/session-follow` 的行为，需要 TUI/命令/环境配合），**不在 `core.mjs` 冻结面内**。
- 常量本体由 **L1** 落地（`pi-session-lock/core.mjs`），本 lane 只引用约定名 `CORE_API_VERSION`，未碰 `core.mjs`/`follow.mjs`。

### 冻结面逐项核对记录（6 个导出，全部按**行为实测**，不是读注释）

方法：临时 `mkdtemp` 沙箱（`PI_CODING_AGENT_DIR`/`PI_MAILBOX_DIR` 指向临时目录）里 `import core.mjs`，
逐个调用并打印 `Object.keys(返回对象)` 与 JSON；脚本一次跑完全部 6 项：

```bash
CORE_PATH=$PWD/pi-session-lock/core.mjs node /tmp/probe-core.mjs   # claim → peek → claim(again) → release → peek → describeActivity(3 态) → waitForRelease
```

| 导出 | 核过的命令/调用 | 实测返回 | README 改前 | 结论 |
|---|---|---|---|---|
| `CORE_API_VERSION` | `grep -n "CORE_API_VERSION" core.mjs` + `show(CORE_API_VERSION)` | `1`（number） | `当前 1` | 一致 |
| `claim` | `claim(sf,{source})` / 再 `claim` 一次（self 分支） | keys `ok,state,dir,reason,owner`（冲突时 +`warning`） | `{state,reason,owner,dir}` | **缺 `ok`/`warning`** → 已补 |
| `peek` | `peek(sf)` 三次（刚 claim / release 后 / 无锁） | keys `state,dir,owner,reason`；state 实测 `self`/`none`，源码枚举 `off,none,unknown,self,live,dead` | `state/reason/owner`（无枚举） | **enum 未写** → 已补全 |
| `release` | `release(dir)` | `undefined` | 只写语义，未写返回 | **已补 `void`** |
| `waitForRelease` | `await waitForRelease(sf,{timeoutMs:50,pollMs:10})` | keys `ok,state,dir,reason,owner`（= 最后一次 claim 结果） | `{ok,state,owner,dir}` | **缺 `reason`** → 已补 |
| `describeActivity` | 3 态：无名册 / 名册 fresh+busy / 名册心跳过期 | keys 恒为 `mailbox,fresh,busy,label` | `{state: online-idle\|…}` | **整条错** → 已按实测重写 + 写进冻结面「只增不改名」 |

结论：README 里**这一类**（返回形状写得比代码多/少一个字段）的错共 **4 处**（claim/peek/release/waitForRelease 的字段细节 + describeActivity 的整条形状），已全部改为实测形状；`CORE_API_VERSION` 与代码一致。

## 改动文件清单

| 仓 | 文件 | 说明 |
|---|---|---|
| pi-sessions-index | `build-index.py` | 三级目录解析 + `root` 列（+148/−29） |
| pi-sessions-index | `sessidx` | `session_path(row)`：按 `root` 拼，缺列退回全局根（+10/−2） |
| pi-sessions-index | `test/test_session_dirs.py` | **新增**，8 条用例（含 2 条 `--path` 判据） |
| pi-sessions-index | `README.md` | 新增「## 扫哪些目录」+ `root` 列/`path` 语义 |
| pi-sessions-index | `CHANGELOG.md` | `## Unreleased` |
| pi-review-chain | `extensions/pi-review-chain.ts` | `verdictOf` 守卫（缺失/越界/自相矛盾）（+22/−6） |
| pi-review-chain | `test/review-chain.test.mjs` | +3 条用例 |
| pi-review-chain | `CHANGELOG.md` | `## Unreleased` |
| pi-undo | `README.md` | best-effort 标注 + 新节 |
| pi-session-lock | `README.md` | 冻结面新节（+26） |

`index.csv` / `index.md` / `stats.md` 已用 `sessidx --rebuild` 重建（三者被 `.gitignore` 忽略，属可再生产物，不在 diff 里）。

未碰：`pi-session-lock/core.mjs`、`pi-session-lock/follow.mjs`、`pi-session-lock/CHANGELOG.md`（留给 L1）、
`pi-auto/**`、`pi-sub-view/**`、`pi-wechat-gateway/**`、`pi-mailbox/**`；未升版本、未 publish、未 `git commit`、无暂存（`git status` 只有 ` M`/`??`）。

## 待裁定 / 已裁定结果

| 项 | 裁定 | 结果 |
|---|---|---|
| ① `sessidx --path` 拼错 | 真 bug，归本批修 | **已修**：`root` 列 + `session_path()`；6720 行新拼法 0 缺失（旧 1528 缺失），`--path` 2000 条 0 缺失 |
| ② `verdict=ok` 但 p0/p1 非空 | 要补 | **已补**：`verdictOf` 一致性断言（两轮），新用例 1 条（含阳性对照） |
| ③ README 前向引用 `CORE_API_VERSION` | 不需动 | L1 已导出，C21 PASS，README 保持 |

残留风险（本轮已大幅收窄）：

1. `sessidx --path` 依赖 `root` 列存在；旧 CSV（升级后没重建）仍退回全局根 —— 符合「缺列退回旧行为」的裁定，
   但用户看到的方向是**需要重建一次索引**（`sessidx --rebuild`），README/CHANGELOG 已写明。
2. 若有人手工删掉 `index.csv` 的 `root` 列或第三方脚本按**列序号**读 CSV（而非列名），会拿不到根；
   `path` 语义本身未变，按列名读的脚本不受影响。
3. `pi-session-lock/README.md` 仍前向引用 `CORE_API_VERSION = 1`：L1 若改名/改值需同步（gate C21 只做文本检查）。

## 遗留（已登记，本批不修）

1. **目录来源反推的已知漏点：`cwd` 位于仓库子目录的项目会漏扫**。③ 级反推的判据是
   `<cwd>/.pi/sessions` 存在，所以会话 cwd 若在子目录（如 `<repo>/pkg-a`），而会话实际存在
   `<repo>/.pi/sessions`，就推不出来。本机现在没露这个洞，是因为三个项目会话的 `cwd` 恰好都是**仓库根**：
   y700-elden / coolapk-desktop-dev 的 `.pi/settings.json` 里写了 `sessionDir: ".pi/sessions"`（②级命中；
   同时根上确实有 `.pi/sessions`，③级也会命中），limbus-auto 既无 settings 也无 env，**只靠 ③ 级**命中
   （`~/.pi/agent/settings.json` 无 `sessionDir`、`PI_PROJECT_SESSION_DIRS` 未设，均实测确认）。
   换机时若新项目的会话 cwd 是子目录、又没配 `sessionDir` / 没设 env，就会漏扫 —— 届时补一条 env，
   或给 ③ 级加「向上找 `.pi/sessions`」的祖先回溯（会改判据与去重语义，故不在本批动）。
