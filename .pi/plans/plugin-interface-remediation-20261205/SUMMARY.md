# 整改总结：自研插件接口/契约硬化（2026-12-05）

依据 = `.pi/plans/plugin-interface-audit-20261205/REPORT.md`（下称 AUDIT）；执行 = `.pi/plans/plugin-interface-remediation-20261205/PLAN.md`（5 lane 并行）。
**状态：5/5 lane 产出完成，5 路独立复核全部回，5/5 放行（L1/L3/L4/L5 各退回修过一次）。最终全量 gate 见 `gate-final.txt`。**

## 0. 数字

| 项 | 数 | 可复核命令 |
|---|---|---|
| 改动仓 | 11 / 13 | `for d in pi-*; do git -C $d status --porcelain; done` |
| 改动文件 | 64（0 staged / 0 commit） | 各仓 `git status --porcelain | wc -l` 合计 |
| 全量 gate | `pass=15 fail=0 skip=0`（A5 + B5 + S5） | `bash .pi/plans/plugin-interface-remediation-20261205/gate.sh` |
| 基线（改动前） | `pass=5 fail=5 skip=1` | `gate-baseline.txt` |
| 逐仓测试 | mailbox 23 / session-lock 52 / wechat 52 / pi-auto 61 + 2 shell suites / handoff 24 / write-guard tsc+55 / web-search 18 / sub-view 33 + 仓内 gate 0 FAIL/0 SKIP / sessions-index 24 / review-chain 14 | 各 `npm test`（gate S 段已含，双态各跑一遍） |
| 未提交 | 全部（63 文件 0 commit、0 staged） | `git -C <repo> status` |

## 1. AUDIT 六条 P1 的处置

| # | 硬伤 | lane | 改前（锚点） | 改后（行为） | 验证 |
|---|---|---|---|---|---|
| 1 | 信箱根 4 个 env 名、读方硬编码 | L1 | `pi-mailbox/index.ts:28` 硬编码 `~/.pi/agent/mailbox`；写方各用 `PI_AUTO_MAILBOX_DIR`/`PI_MAILBOX_DIR`/`PI_WECHAT_MAILBOX` | 单一真源 `mailboxRoot(env)`，优先级 `PI_MAILBOX_DIR > PI_AUTO_MAILBOX_DIR > PI_WECHAT_MAILBOX > 默认`；**默认不变、不迁移数据**；读方 `session_start` 自检（只 notify 一次、不抛） | gate C1–C4b + `contract.md` + 跨包投递用例；reviewer 逐组对拍 TS↔Python 6 组 |
| 2 | `PI_AUTO_STATE_DIR` 同仓两义 | L2 | `src/state.ts:73` `autoRoot()` 读 `PI_AUTO_STATE_DIR`；bash 侧同变量=XDG 运行态 ⇒ plan/timers/session 三处分裂 | `autoRoot() = PI_AUTO_AGENT_STATE \|\| <agentDir>/state/auto`；`PI_AUTO_STATE_DIR` 只留 CLI 运行态 | gate C5/C6（bash↔TS 三路径逐字对拍）+ parity 新格 A |
| 3 | `plan.json` 无版本校验、TS 静默降级丢键 | L2 | `src/state.ts:496` 只取四键、`updatePlan` 无条件 `version=2` | `version>2` 抛错拒写（原文件字节不变）；写回 `{...raw,...plan}` 保留未知顶层键 | gate C7 + parity 新格 B（含 v3 拒写后 sha256 不变） |
| 4 | handoff 依赖给第三方 bundle 打文本补丁 | L3 | `bin/pi-agent-handoff-patch` 改 `node_modules` chunk；失效只 `session_start` warn 一次 | `handoffAutoReadiness(patchState)` 纯函数；`PI_AUTO_HANDOFF=auto` 时补丁不在位 ⇒ tool `isError` / 命令 error 通知 / **不发起 session swap、不烧额度**；`validate` 接 `--check`（rc=2 未装放行、rc=1 必挂）；`--revert` 校验 bundle 文件集合（多/少 rc=4） | gate C11/C12；reviewer 自造未打补丁 bundle，实测 `newSession` 调用 0 次 |
| 5 | wechat 深引第三方 `dist/**`，`^2.4.10`、`as never`、无冒烟 | L3 | `src/gateway.ts:310-323`；`package.json:35` `^2.4.10` | 精确锁 `2.4.10`；`src/vendor-probe.ts` 4 符号 typeof 检查，缺则 exit 4（**在 `ensureDirs` 之前**，不留心跳）；版本漂移只 warning 不阻断；`validate` 加 import 冒烟 | gate C9/C10；reviewer 自造只含 2 符号的 stub，实测 exit 4 且 state 目录只剩 credentials.json |
| 6 | pi-sub-view：gate 在仓外、与上游内部通道耦合、仓内零覆盖 | L4 | `.pi/plans/pi-sub-view/gate.sh`（675 行，仓外）；`lib/steer.mjs` 静默 `undefined` | gate 收进 `pi-sub-view/tests/gate.sh`（26 项一一对应、无删减）+ `npm run gate`；`reclaimed` / `layout` 两类错误分开（后者列期望字段，单点三路径全硬失败，列表只跳过该 run）；`test/` + `tests/` 都进包 | gate C14–C17；reviewer `diff` 逐 hunk 归类（6 hunk：5 路径 + 1 已声明 A7）、`cp -a` 到 /tmp 可跑 |

## 2. AUDIT 六条 P2 的处置

| # | 硬伤 | lane | 处置 |
|---|---|---|---|
| 7 | 5 写 1 读的文件契约无 schema 版本 | L1 | `contract.md`（字段表 + 必填/可选/未知策略 + `contractVersion: 1` + 5 写方清单 + 时间戳口径）；presence 增 `contractVersion`，自检对旧文件宽容 |
| 8 | 共享逻辑多副本（`inChildProcess` / `agentDir` / jsonl tail） | — | **部分未做**：`inChildProcess` 仍未统一（见 §4）。本批改为「有行为后果的先修」：一律经 parity/gate 断言锁住口径 |
| 9 | write-guard 依赖契约外的 `details.truncation`，缺失即 fail-open | L3 | 抽 `src/readkind.ts`（零依赖，`readKindOf` 五分支），**缺失/不可判定 ⇒ `truncated`（fail-closed）**；replay/extension 去副本；缺 details 时进程内报一次 | gate C13 行为断言（4 例）+ 11 格真值表 |
| 10 | pi-undo 用契约外 `sessionManager.resetLeaf()` | L5 | 保留 typeof 守卫（降级为提示），README 标 **best-effort / 契约外** 并给出 `ReadonlySessionManager` 的 Pick 依据 |
| 11 | pi-sessions-index 硬编码项目会话目录 | L5 | 三级解析（`PI_PROJECT_SESSION_DIRS` → `settings.json` 的 `sessionDir` → 已扫描 cwd 反推），找不到只扫全局；6 条临时目录用例 |
| 12 | web-search keyring 负结果永久缓存 | L3 | 只缓存命中值；`keyringLookup(..., lookup)` 可注入；CHANGELOG 记下代价（每次 miss 同步 fork `secret-tool`，≈8ms；keyring 锁住每格 ≤5s） |

## 3. 额外修掉的一个真 bug（AUDIT 未列，L5 报 + L0 实测确认）

`sessidx --path` 用 `join(SESS_DIR, row.path)` 拼**项目会话**路径 ⇒ 拼错。实测（L0 独立复算）：

```
rows=6720  new_miss=0   old_miss=1528 (22.7%)
roots: 全局 5192 / y700-elden 1523 / coolapk 4 / limbus-auto 1
```

修法：CSV 增 `root` 列（`path` 仍相对 root，不破坏外部 grep），`sessidx --path` 用 `join(root or SESS_DIR, path)`，旧 CSV 回退；新增 2 条用例（项目根+全局根都真实存在、旧 CSV 兼容）。

## 3.5 复核驱动的第 4 个 P1（用户现场命中）

用户 reload 时看到 `pi-mailbox 契约自检未通过（contractVersion=1）：presence 契约版本 缺失 ≠ 1: <pid>.json …`。查明：

- 不是契约 bug，是**迁移窗口**：那 3 个 pid 全是活着的旧 pi 进程（跑旧代码），它们的 presence 由旧版 `writePresence` 写，天然没有 `contractVersion`；旧进程每 15s 重写名册仍是旧代码 ⇒ 不重启就永远缺。
- **但判据是 bug**：`got !== version` 把「缺字段」和「版本漂移」混为一谈 ⇒ `ok:false` ⇒ 每次 `session_start`（含 reload）弹一次，且永不消失。**响亮失败变成噪声**。

修法（三分类，`SelfCheckResult` 拆 `problems` / `notes` 两通道，notify 只看 `problems`）：

| 情形 | 归类 | 行为 |
|---|---|---|
| 缺 `contractVersion` | notes（兼容期/旧写方） | 不弹；记 `contract-selfcheck-note`；不计入 `ok:false` |
| 整数版本 ≠ 1（v>1 未来写方 / v<1 旧写方） | notes | 不弹；提示「有会话在跑更新版本的插件」 |
| presence 不可解析 / 缺 `pid\|cwd\|heartbeatAt` / 版本非数字 | problems | 保持 `ok:false` + notify 一次 |

**L0 现场验证**（用本机 3 个真实旧进程名册）：`{"ok":true,"problems":[],"notes":3}` ⇒ reload 不再警告。

## 4. 判据层的四次硬化（本批最重要的产出，比代码更值钱）

审计暴露的问题里有三条**不是产品 bug，而是判据本身不可信**。修法都记在 PLAN「判据硬化」段：

1. **bounds 按文件归属判，不按整仓 `git status` 判**。多 lane 并行改同一仓时，旧写法把别人的改动算成本 lane 越界（L3 被 L1 的 `wechat/src/config.ts` 撞、L5 被 L1 的 `pi-session-lock/*` 撞）。新语义：`own` / `shared(其它 lane)` / **`无主=FAIL`**（真越界）。副产品：`pi-wechat-gateway/test/` 目录级白名单曾把 L1 的 `config.test.mjs` 记成 L3 的 `own`（掩盖归属）⇒ 已收窄到具体文件。
2. **S 段双态测试**：同一测试命令必须分别在「注入 `PI_SUBAGENT_CHILD=1` 等 8 个 env」与「剥净这些 env」下都绿，只有一态绿 = `FAIL 环境敏感`。根因：`pi-agent-handoff` 的 extension 在子代理里按设计不注册（`inChildProcess()` 早退），测试恰在那种 env 下跑就 13 条红 ⇒ **同一条 gate 在编排宿主里红、在人手终端里绿**。判据不可复现 ≈ 没有判据。
3. **A7 从「SKIP 而非 PASS」改成「静态副本 + 自带反向控制」**：旧写法在渲染期间会话被写入时只 `continue`，3 个候选全变即 SKIP —— 于是**待检不变量被打穿时检查器沉默**（view 真写了会话 + runner 同时 append，同样落 SKIP）。新写法在副本上比 sha+mtime（变化只可能来自 view）、删掉全部 SKIP 分支、并内置 stub 自测（注入写必须红、恢复真 view 必须绿）。

L0 的独立阴性控制（不采信子代理自述）：

```
A7_VIEW_CMD="printf 'x' >> %s" bash pi-sub-view/tests/gate.sh  → 3 FAIL / 0 SKIP / exit 1
bash pi-sub-view/tests/gate.sh                                 → 0 FAIL / 0 SKIP / exit 0
PI_SUBAGENT_CHILD=1 PI_SUBAGENT_DEPTH=1 bash gate.sh --lane L3 → pass=3 fail=0（与干净宿主同判定）
```

## 4.5 五方信箱根一致性（L0 独立对拍，本批核心契约）

同一个 env 组合下，4 个 TS/MJS 实现（读方 / pi-auto / wechat / session-lock）+ Python（`bin/mailbox-send`，由 L1 reviewer 与 L1 各自对拍）必须算出**逐字相同**的路径。L0 跑 7 组：

```
SAME 只设主名 / 只设 auto 别名 / 只设 wechat 别名 / 三设 / 空串 / ~ 展开 / 只设 CODING_AGENT_DIR
```

（`~` 展开与空串两处曾在 L1/L2 之间不一致，已统一：`~`/`~/` 展开成 home，`~user` 原样；空串按未设。）

## 5. 未做 / 遗留（明确登记，不夹带）

1. **`inChildProcess` 仍有两份**（pi-auto 6 个 env 判据 / pi-agent-handoff 4 个）。本批只把它变成 gate 可检（双态测试），没有统一实现——拆分需要动两个仓的加载语义，风险大于收益。
2. **两套 jsonl 增量 tail + 渲染**（`pi-sub-view/lib/sessions.mjs`+`view.mjs` / `pi-session-lock/follow.mjs`）仍在。AUDIT 已列，本批未动（属重构，不是契约硬化）。
3. **`sessidx` 目录反推的已知漏点**：cwd 位于仓库**子目录**的项目不会被反推到（判据是 `<cwd>/.pi/sessions` 存在）。本机被 y700/coolapk 的 `settings.json` 与 limbus-auto 的 env 兜住。
4. **`pi-session-lock` 的 fork / 只读跟随 / paseo 让锁** 与名字「建议锁」不匹配——本批按 AUDIT 结论只做「如实画像」（README + registry 摘要），未拆分。
5. **发版与提交一律没做**（纪律要求）：63 个文件 0 commit、0 staged、未升版本、未 `npm publish`，各仓只在 CHANGELOG 记 `## Unreleased`。**需要人决定何时提交/发版**。

## 6. 复核台账（规则 7：复核不压 L0）

| lane | 复核者 | 结论 | 关键证据 |
|---|---|---|---|
| L2 | reviewer（`dsf2`，非产出方） | 放行 | 三处硬伤逐条实测；阴性控制：副本改回 `state.ts:79` ⇒ `FAIL C5/C6` + parity 1 红 |
| L3 | reviewer | 放行（退回 1 次） | 4 套自造坏样本；三份 CHANGELOG 声称逐条相符；退回修「环境敏感」P1 |
| L4 | reviewer | 放行（退回 1 次） | diff 6 hunk 无路径外改动、26 项检查项无删减；退回修 A7 的 P1（删 FAIL 分支） |
| L5 | reviewer | 放行（退回 1 次） | root 推导 3 场景、`--path` 3 模式、verdict 两轮都拦；退回修 README 编造的 `state` 枚举（4 处字段级不符） |
| L1 | reviewer | 放行（退回 1 次，BLOCK） | 跨语言 6 组对拍 SAME×6；4 个真实写方 dump 逐字段与 `contract.md` 对读一致；阴性控制：只设别名 ⇒ 落别名根、双设 ⇒ 别名目录 `existsSync=false`。**退回修的 P1**：`selfCheckMailbox` 把「缺 `contractVersion`」判成失败 ⇒ 滚动升级期每次 reload 对每个活着的旧进程报一次（本机 5 条实测），已按三分类改（problems/notes 两通道）；跨 lane P1（pi-auto 缺 `PI_WECHAT_MAILBOX` 别名）交 L2 补齐 |

## 7. 收口

- 最终 gate：`pass=15 fail=0 skip=0`（`gate-final.txt`），A/B/S 三段全绿，S 段为**双态**（子代理态 + 干净态）。
- 改动：11 个仓 / 64 个文件，**0 staged、0 commit、未升版本、未 publish**；各仓只在 CHANGELOG 记 `## Unreleased`。
- 现场验证（人可见的收益）：
  1. `reload` 不再弹 `pi-mailbox 契约自检未通过 … 契约版本 缺失`（`selfCheckMailbox()` → `ok:true, problems:0, notes:3`）。
  2. `sessidx --path` 对项目会话从 22.7% 拼错 → **0 缺失**（6720 行）。
  3. `pi-auto timer set` 与 `auto_schedule` 在设了 `PI_AUTO_STATE_DIR` 的环境下不再分裂。
- 需要人决定：**何时提交、何时发版**（本批按纪律未动版本与提交）。

## 8. 发版（2026-12-05 晚，用户批准后执行）

### 8.1 先发现的一个问题：`pi-undo` 这个 npm 名不属于我们

```
npm view pi-undo maintainers → richardanaya <richard.anaya@gmail.com>（2026-07-18 发布）
npm-pub publish → 403 Forbidden（无发布权限）
```

⇒ `registry.tsv`/README 里「npm:pi-undo@0.1.0 已发布」是**错的**；`pi install npm:pi-undo` 会装到陌生人的代码（本机走本地路径，未受影响）。

处置（用户裁定「包和 GitHub 仓都换不重名的名」）：

| 项 | 旧 | 新 |
|---|---|---|
| npm 包 | `pi-undo`（第三方） | `pi-undo-stack` |
| GitHub 仓 | `xiaquwan1001/pi-undo` | `xiaquwan1001/pi-undo-stack`（`gh repo rename`，历史/star 保留、旧 URL redirect） |
| 本地目录 | `~/pi-plugins/pi-undo` | **不变**（同 `context-meter`→`pi-context-readout` 之例；settings.json/软链零改动） |
| 会话条目 `customType` | `pi-undo-pin` | **不变**（改名会让已有会话的哨兵失效） |

### 8.2 npm 发布机制的两条实测结论（写进 publish-one.sh）

1. **`npm publish` 返回 0 ≠ 已发出**：npm 11 会异步处理（"being processed and may take a few minutes"），registry 可见延迟实测 **1–8 分钟**（新包首发还要过审核，占位版本 `0.0.0-stage` + "awaiting review"）。第一次误判导致对同一版本重复 publish（409），现改为**发布后轮询 registry 直到该版本 HTTP 200（上限 10 分钟）**，否则判 FAIL。
2. **凭据真源是 keyring**：直接 `npm publish` 读到 `~/.npmrc` 的 `${NPM_TOKEN}` 模板而为空（401/404），必须走 `npm-pub publish`（调用时从 keyring 注入）。

现在 `publish-one.sh` 幂等（目标版本已在 registry 就跳过），`publish-batch.sh` 可安全重跑。

### 8.3 发布状态

| 包 | 版本 | 状态 |
|---|---|---|
| pi-mailbox | 0.3.0 | ✅ registry 200 |
| pi-session-lock | 0.6.0 | ✅ registry 200 |
| pi-wechat-gateway | 0.3.1 | ✅ registry 200 |
| pi-auto-unattended | 0.11.2 | 后台 batch 进行中 |
| pi-agent-handoff | 0.2.0 | 排队 |
| pi-file-write-guard | 0.3.2 | 排队 |
| pi-web-search-local | 0.2.1 | 排队 |
| pi-sub-view | 0.6.0 | 排队 |
| pi-sessions-index | 0.2.1 | 排队 |
| pi-review-chain | 0.1.1 | 排队 |
| pi-undo-stack | 0.1.2 | ⏳ 新包首发审核中（GitHub 侧 commit+tag+push 已完成） |

版本策略：新增公开导出/契约面用 **minor**（pi-mailbox、pi-session-lock、pi-agent-handoff、pi-sub-view），行为修复用 **patch**（其余）。
