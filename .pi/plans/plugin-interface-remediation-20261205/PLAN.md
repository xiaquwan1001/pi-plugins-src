# PLAN: 自研插件接口/契约整改 — 2026-12-05

> L0（父会话，`~/pi-plugins`）唯一产物。整改依据 = `.pi/plans/plugin-interface-audit-20261205/REPORT.md`（下称 AUDIT）。
> 每条 lane 有文件边界、gate、交付物；**边界相交的 lane 不许同批派**（本表已按文件互斥切分，见 §3 的相交说明）。

## 目标与验收

- 目标一句话：把 AUDIT 的 P1/P2 六条硬伤修到「静默退化 → 响亮失败 / 单一真源」，每仓门禁不回退。
- 全局 gate：`bash .pi/plans/plugin-interface-remediation-20261205/gate.sh [--lane L1..L5|all] [--fast]`（0 过 / 1 挂 / 77 诚实 SKIP）
- 不改动声明：
  - 不迁移已有运行数据（`~/.pi/agent/mailbox`、`~/.pi/agent/state/auto` 的**默认路径保持原样**，只统一 override 名与解析函数）；
  - 不改 `pi-archimedes`（上游 fork）、不改 `registry.tsv`/README 生成物（本批不跑 `pi-plugins refresh`）；
  - 不碰 `.pi/plans/**` 下别的 slug；
  - 版本号不升级、不发 npm（发布由人决定，改完只在 CHANGELOG 记 Unreleased）。

## 0. L0 已定死的接口约定（各 lane 不许各自发明）

| # | 约定 | 落点 |
|---|---|---|
| D1 | 信箱根 = `PI_MAILBOX_DIR`（唯一），默认 `<home>/.pi/agent/mailbox`（**不跟 `PI_CODING_AGENT_DIR`，保持现状不迁移数据**）；旧名 `PI_AUTO_MAILBOX_DIR` / `PI_WECHAT_MAILBOX` 降级为**只读别名**，优先级 `PI_MAILBOX_DIR` > 旧名 | pi-mailbox 导出 `mailboxRoot(env)`；4 个写方 import 或同式实现 |
| D2 | pi-auto 状态根 = `PI_AUTO_AGENT_STATE` \|\| `<agentDir>/state/auto`；**`PI_AUTO_STATE_DIR` 不再参与**（它是 CLI 运行态/日志根，两义已确认有害） | `pi-auto/src/state.ts:autoRoot()` + `lib.sh:20` |
| D3 | `plan.json`：`version > 2` ⇒ **拒写并报错**（读可以）；写回时**保留未知顶层键** | `pi-auto/src/state.ts:readPlan/updatePlan` |
| D4 | 读不到上游布局（`status.json`/`steering.recent`）时，必须区分「run 已回收」与「上游布局变了」，后者带字段清单报错 | `pi-sub-view/lib/steer.mjs`、`lib/runs.mjs` |
| D5 | 「补丁不在位」在 `PI_AUTO_HANDOFF=auto` / `PI_AUTO_SWITCH=*` 时是**硬前置失败**，不再只 warn 一次 | `pi-agent-handoff/extensions/pi-agent-handoff.ts` |
| D6 | 跨包契约检查脚本只许读源码与 import 模块，**不许改产品代码** | `.pi/plans/plugin-interface-remediation-20261205/contract-check.mjs` |
| D7 | 纯判据函数必须可被 node 直接 import（不许落在带 `constructor(private x)` 参数属性的模块里）：write-guard 的 read-kind 判定抽到 `src/readkind.ts`，replay/extension 共用 | `pi-file-write-guard/src/readkind.ts` |
| D8 | 可被契约检查 import 的纯函数，签名固定：`mailboxRoot(env)`、`autoRoot()`、`planFile(env)`、`timersReqDir(pid)`、`statePath(pid)`、`handoffAutoReadiness(patchState)`、`readKindOf(arguments, details)` | 各 lane 交付物 |

## 1. lane 表

| lane | 角色 | 文件边界（glob，相对 `~/pi-plugins`） | gate 命令 | 依赖 | 资源槽 |
|---|---|---|---|---|---|
| **L1** mailbox-contract | worker（lane lead） | `pi-mailbox/**`、`pi-session-lock/core.mjs`（**仅** mailboxDir/CORE_API_VERSION 相关行）、`pi-session-lock/follow.mjs`（仅 mailboxDir 相关）、`pi-wechat-gateway/src/config.ts`（仅 mailboxDir 解析） | `bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L1` | — | 无（无编译，测试 <2min） |
| **L2** pi-auto-state | worker（lane lead） | `pi-auto/**`（含 `extensions/`、`src/`、`lib.sh`、`test/`、CHANGELOG） | `gate.sh --lane L2` | — | 无 |
| **L3** loud-failure | worker（lane lead） | `pi-agent-handoff/**`、`pi-wechat-gateway/{package.json,package-lock.json,CHANGELOG.md,src/gateway.ts,src/main.ts,src/vendor-probe.ts,test/vendor-probe.test.mjs,test/fixtures/}`、`pi-file-write-guard/{extensions/write-guard.ts,src/,test/,CHANGELOG.md}`、`web-search/{config.ts,test/,CHANGELOG.md}` | `gate.sh --lane L3`（含**双态测试**） | — | 无 |
| **L4** sub-view-gate | worker（lane lead） | `pi-sub-view/**` | `gate.sh --lane L4` | — | 无 |
| **L5** docs-misc | worker（lane lead） | `pi-sessions-index/**`、`pi-review-chain/**`、`pi-undo/README.md`、`pi-session-lock/README.md` | `gate.sh --lane L5` | L1（README 要写 L1 落地的常量名）→ **可并行，README 用约定名** | 无 |

### 各 lane 交付物（验收逐条对）

**L1 — 信箱单一真源（AUDIT §1.1 + §2.1）**
1. `pi-mailbox/index.ts` 导出 `mailboxRoot(env = process.env)`（D1），读方与 `bin/mailbox-send` 都用它；`PI_AUTO_MAILBOX_DIR`/`PI_WECHAT_MAILBOX` 作为别名可读。
2. `pi-session-lock/follow.mjs` 的 `sendToMailbox`/`readPresence` 与 `core.mjs` 的 `readPresence` 走同一解析（优先 `PI_MAILBOX_DIR`）；core.mjs 加 `export const CORE_API_VERSION = 1`。
3. `pi-wechat-gateway/src/config.ts` 的 `mailboxDir` 走 `PI_MAILBOX_DIR` 优先、`PI_WECHAT_MAILBOX` 别名。
4. 新增 `pi-mailbox/contract.md`：presence / inbox 字段表（必填、可选、未知字段策略）、`contractVersion: 1`、5 个写方清单、时间戳口径（ISO-Z 为准，无时区件按本地解释）。
5. 读方 `session_start` 做**一次**契约自检（目录可创建 + presence 可解析 → 否则 `ui.notify` 一次，绝不抛）。
6. 跨包用例：4 个写方 payload（mailbox-send / pi-auto / wechat / session-lock）→ `planDelivery()` 全额投递（放 `pi-mailbox/test/`）。

**L2 — pi-auto 状态根 + plan 前向兼容（AUDIT §1.2 + §1.3）**
1. `state.ts:autoRoot()` 按 D2；头部注释同步；`lib.sh` 的 `PI_AUTO_AGENT_STATE` 语义不变（它就是 D2 的真源）。
2. `PI_AUTO_MAILBOX_DIR` 改为别名读 `PI_MAILBOX_DIR`（D1 同式，不 import pi-mailbox）。
3. `readPlan`/`updatePlan` 按 D3（含 `schedules` 未知字段不动）。
4. `test/parity.test.mjs` 加两格：① 同一 env 下 bash `PI_AUTO_PLAN_FILE`/`timers/req`/`session-<pid>.json` 与 TS 解析结果**逐字相同**（含 `PI_AUTO_STATE_DIR` 被设置的情形）；② `version:3` 的 plan 被拒写、未知顶层键保留。
5. 现有 57 条 + 2 shell suite 全绿。

**L3 — 静默退化改响亮失败（AUDIT §1.4 §1.5 §2.3 §2.6）**
1. handoff：`PI_AUTO_HANDOFF=auto` 时 `subagentsPatchState() !== "patched"` ⇒ 退回 remind 且 tool/命令结果写明原因（D5）；`package.json` 的 `validate` 追加 `bin/pi-agent-handoff-patch --check`（rc=2「未装 pi-subagents」允许，rc=1 必须失败）；`--revert` 后校验 bundle 文件集合。
2. wechat：依赖锁成精确版本 `2.4.10`；新增 `src/vendor-probe.ts`（4 个符号 typeof 检查 + 明确错误文案），`main.ts`/`gateway.ts` 启动时调用；`validate` 加 import 冒烟。
3. write-guard：`details.truncation` 缺失时按 `"truncated"`（保守）并在 debug 日志报一次；按 D7 抽出 `src/readkind.ts`（`readKindOf(arguments, details)`，无依赖），`src/replay.ts` 与 `extensions/write-guard.ts` 都 import 它；加一条 vitest 用例（合成无 details 的 read 结果，断言 `not_read` 仍会拦）。
4. web-search：`keyringCache` 不再缓存 `undefined`（或 60s TTL）；加单测（用注入的 lookup 假实现）。

**L4 — 把 gate 收进仓（AUDIT §1.6）**
1. `.pi/plans/pi-sub-view/gate.sh`（675 行）搬成 `pi-sub-view/tests/gate.sh`，路径根从 `<repo>/../..` 改为仓内相对；`package.json` 加 `"gate": "bash tests/gate.sh"`、`files` 加 `tests/`（或 `.npmignore` 排除，二选一并说明）。
2. `lib/steer.mjs`/`lib/runs.mjs` 按 D4 区分「已回收」/「布局变了」。
3. README「验收」段改成仓内命令；CHANGELOG 记 Unreleased。
4. `npm test` + `npm run gate` 绿（gate 的 SKIP 必须是诚实 SKIP，不许把缺依赖写成 PASS）。

**L5 — 文档与杂项（AUDIT §2.2 §2.4 §2.5 §3.3）**
1. `pi-sessions-index/build-index.py`：去掉硬编码 `~/y700-elden`/`~/coolapk-desktop-dev`，改为 env → `~/.pi/agent/settings.json` 的 `sessionDir`/项目配置 → 「已扫描到的 cwd」推导；加 `test/` 用例（临时目录合成）。
2. `pi-review-chain/extensions/pi-review-chain.ts`：生成的 workflow 脚本里对 `structuredOutput` 形状做断言（缺 `verdict` 或字段越界 ⇒ throw，而不是当 ok）；补一条 `test/` 用例（假 `runs` 返回缺 verdict）。
3. `pi-undo/README.md`：把 `resetLeaf()` 硬撤销分支标注 best-effort（契约外，缺失时降级）。
4. `pi-session-lock/README.md`：把 `claim/peek/release/waitForRelease/describeActivity` + `CORE_API_VERSION` 列为冻结面（供 pi-hub 等外部消费者）。

## 2. 复核安排（规则 7：复核不压 L0）

| 产出 lane | 复核者 | 复核方式 | 必须回报 |
|---|---|---|---|
| L1 | reviewer（非产出方，独立 session） | `gate.sh --lane L1` 独立重跑 + 手读 `contract.md` 与 5 个写方对读 | 退出码 + 日志尾 20 行 + 改动文件清单 |
| L2 | reviewer | 同上 `--lane L2` + 亲自复跑 `node --test test/parity.test.mjs` | 同上 |
| L3 | reviewer | `--lane L3` + 抽查 4 处「响亮失败」是否真能触发（构造失败样本） | 同上 + 阴性控制记录 |
| L4 | reviewer | `--lane L4` + 在**干净克隆**（`git clone <repo> /tmp/x`）里跑 `npm run gate` | 同上 |
| L5 | 兄弟 lane（L1/L2 之一）自复核 | `--lane L5` | 退出码 + 产物路径 |

L0 只核 4 个廉价锚点：越界 diff、gate 退出码、产物路径+哈希、抽查一条改动的反面（阴性控制）。

## 3. 边界相交检查（已核对，无相交）

- `pi-wechat-gateway`：L1 只碰 `src/config.ts`；L3 只碰 `package.json`/`src/gateway.ts`/`src/vendor-probe.ts`（新增）。**同仓不同文件，可并行**。
- `pi-session-lock`：L1 碰 `core.mjs`/`follow.mjs`；L5 只碰 `README.md`。**可并行**（README 引用 `CORE_API_VERSION` 为约定名）。
- `pi-auto` 整体归 L2（含 mailbox 别名），L1 **不碰** `pi-auto/**`。

## 4. 裁定记录

| 时间 | lane | 决定 | 依据（锚点） |
|---|---|---|---|
| 2026-12-05 | — | 派单（5 lane 并行） | 本文件 §1；gate 红基线见 `gate-baseline.txt` |

### 裁决（复核回填）

| 时间 | lane | 决定 | 依据（锚点） |
|---|---|---|---|
| 21:0x | L2 | **放行** | reviewer 独立重跑 `--lane L2` exit 0（bounds own=6 / contract 3 条 / tests 60+2 suites）；三处硬伤逐条实测闭环；阴性控制：副本 `state.ts:79` 改回旧行为 ⇒ `FAIL C5/C6` + parity 1 红（判据有判别力）；越界 0；`PI_AUTO_STATE_DIR` 全仓只剩 CLI 运行态 |
| 22:0x | L3 | **放行**：reviewer 自造 4 套坏样本独立验证（handoff `newSession` 0 次且额度未烧 / wechat exit 4 时 state 只剩 credentials.json / write-guard 11 格真值表逐格相符且 `rg readKindOf` 无第二副本 / web-search lookup 命中两次）；三份 CHANGELOG 声称逐条与实测相符。**退回修的 P1**：gate 在子代理宿主里红（handoff extension 按设计不注册 ⇒ 测试 13 红）→ 已改 gate S 段为**双态固定注入/剥离**，并让 handoff harness + npm test 各剥 8 个 env（产品语义未动）。L0 复验：干净宿主与 `PI_SUBAGENT_CHILD=1` 宿主下 `--lane L3` 均 `pass=3 fail=0` | reviewer 全文 + 我实跑两种宿主 |
| 21:4x | L4 | **放行**：A7 改静态副本（synth + real 各一例）+ gate 内自测（stub 必须判写入、恢复真 view 必须判未变）；SKIP 归零。**L0 独立阴性控制**：`A7_VIEW_CMD="printf 'x' >> %s" bash tests/gate.sh` ⇒ `3 FAIL / 0 SKIP / exit 1`；真 view ⇒ `0 FAIL / 0 SKIP / exit 0` | reviewer §3 + 我实跑两次 |
| 21:2x | L4（前一轮） | 退回修 P1：A7 删掉了 FAIL 分支，渲染期间被写入只 `continue`⇒3 候选全变即 SKIP；若 view 真写会话而 runner 同时 append，同样 SKIP ⇒ 待检不变量被打穿时沉默。裁定改「静态副本上比对 sha+mtime」+ 删 SKIP + 加 stub 反向控制。旁证：diff 6 hunk 无 c 类改动、26 项检查项一一对应无删减、/tmp 副本可跑、D4 两类错误互不重叠 | reviewer 报告 §2/§3/§5 + 我读 `tests/gate.sh:154-186` 复核 |
| 21:5x | L5 | **放行**：reviewer 独立重跑 exit 0 并自算 `root+path` missing=0；root 推导三场景（嵌套同名 / cwd 反推 / 目录不存在）实测正确；`--path` 三模式正确；`verdict` 断言两轮都拦。**退回修的那处**：README 冻结面 4 处字段级不符（`describeActivity` 编造了 `state` 枚举）已按 `mkdtemp` 沙箱实测改齐，6 个导出逐个核过；L0 抽核 `core.mjs:349-361` 与 README 表格一致 | reviewer §2–§5 + 我读 core.mjs |
| 21:0x | L1 | 待完成 | 产出已落：contract.md / contract.test.mjs / index.ts / bin / package.json / session-lock core+follow |

### 判据硬化（复核驱动，2026-12-05 晚）

1. **S 段改双态**：同一测试命令必须分别在「注入 `PI_SUBAGENT_CHILD=1` 等子代理 env」与「剥净这些 env」两态下都绿；只有一态绿 = `FAIL 环境敏感`。根因：`pi-agent-handoff` 的 extension 在子代理进程里按设计不注册（`inChildProcess()` 早退），测试恰在那种 env 下跑就 13 条红 ⇒ 同一条 gate 在编排宿主里红、在人手终端里绿，判据不可复现。
2. **bounds 归属语义**：`own` / `shared(其它 lane)` / `无主=FAIL`。多 lane 并行改同一仓时按文件归属判，不再按整仓 `git status` 判。
3. **A 段白名单收窄**：`pi-wechat-gateway/test/` 曾被 L3 白名单整目录覆盖，把 L1 的 `config.test.mjs` 记成 L3 的 `own`（掩盖归属）。现收窄为 `test/vendor-probe.test.mjs` + `test/fixtures/`；L3 边界文字已与 gate 白名单对齐（漂移消除）。
