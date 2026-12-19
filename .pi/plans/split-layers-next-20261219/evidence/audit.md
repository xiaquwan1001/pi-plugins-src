# 下一轮插件功能性拆分 + 分层精简审计（盘上实测）

- **审计对象**：`/home/xuqianhui/pi-plugins` @ HEAD **`46533e3`**（`git rev-parse --short HEAD`；工作树干净：`git status --porcelain -uall` 输出 0 行）
- **日期**：2026-12-19｜**性质**：只读审计；未改任何产品源码/配置/其他计划文件；未写仓内文件
- **实测只读运行**：
  - `node tests/contracts/contract-check.mjs` → `SUMMARY pass=34 fail=0`（rc=0；运行前后 `git status --porcelain -uall` 均为空）
  - `node tools/boundary-gates.mjs g5` → `G5 capabilities=21 violations=0 root=/home/xuqianhui/pi-plugins`
- **LOC 口径**：单文件用 `wc -l`；包合计用 `find <pkg> -type f \( -name '*.ts' -o -name '*.mjs' -o -name '*.cjs' -o -name '*.js' \) -not -path '*/test/*' -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path '*/archive/*' -not -name '*.d.*' -not -name '*.d.mts' -not -name '*.d.ts' -print0 | xargs -0 cat | wc -l`。与旧报告 a-split 的 `split("\n").length` 口径每个文件差 1 行（旧口径多算行尾空行）。
- **函数/导出口径**：顶层声明 `grep -cE '^(export )?(async )?function '` + `grep -cE '^(export )?const [A-Za-z_$][A-Za-z0-9_$]* = '`；运行时导出名用 `node -e "import(...).then(m=>console.log(Object.keys(m)))"` 实取。

---

## 0. 结论摘要

1. **C1–C7 全部已落地（7/7）**：C1/C2/C3/C5/C7 在 commit `0401a1d`，C4/C6 在 commit `b96324d`。盘上文件、行数、barrel 导出集与契约门均复核通过（contract 34/0、G5 21/0）。
2. **C2 只完成了「从 core.mjs 剥出三小块」，最大的尾巴是 `pi-taskboard/src/core/lifecycle.mjs` 1518 行**（原 `core.mjs` 1752 wc 行的 **86.6%**），它是全仓第二大、也是最大的「仍在单文件承载产品逻辑」的文件（仅次于 1051 行的 L0 `pi-plugin-kit/index.mjs`）。
3. 下一批建议 **3 个文件互斥、可并行/逐个验收的 lane**：
   - **L1**：`pi-taskboard/src/core/lifecycle.mjs`（1518 行）→ `state.mjs` / `tx.mjs` / `tasks.mjs` / `board.mjs` + barrel；顺带把 `pump.mjs:556-560` 的动态 `await import("./core.mjs")` 改成静态导入。
   - **L2**：`pi-plugin-kit/index.mjs`（1051 行，39 个导出）→ `src/*.mjs` 分域模块 + `index.mjs` barrel；同步 G5 的 15 条 owners 行、`docs/capabilities.md` 19 行、`docs/ownership.md:146`、`package.json` files。
   - **L3**：`web-search/src/providers.ts`（515 行）→ 按 provider 拆 `src/providers/*.ts` + barrel；同步 `web-search/tsconfig.json:5` 与 README 布局行，修正 `bin/browserfetch.mjs` 相对路径。
4. 不建议本轮做的包括：`pi-session-integrity/src/guard.mjs`（571）大拆、`owner.mjs`（510）、`pi-taskboard/src/cli.mjs`（634）/`pump.mjs`（560）继续拆、`pi-auto` session 单元再拆、`pi-mailbox/index.ts` 弃用重导出清理（等 1.0.0）、新建 L1 包。

---

## 1. 已完成项核对（a-split-audit.md C1–C7）

| 项 | 状态 | 实证锚点（当前 HEAD 盘上） | 对应 commit |
|---|---|---|---|
| **C1** 移出 `pi-mailbox/bin/contract-check.mjs` | **已做** | 契约门/判据/快照已在仓级：`tests/contracts/contract-check.mjs`（`wc -l`=**1894**）、`tests/contracts/contract-c29.mjs`（**36**）、`tests/contracts/core-exports.snapshot.txt`（**60**）；`pi-mailbox/bin/` 只剩 `mailbox-send`（`ls pi-mailbox/bin` = 1 文件）。契约文档迁 `docs/contract-mailbox.md`（**395** 行）。发布面 `pi-mailbox/package.json:39-47` 的 `files` 已无 `"bin"`，只有 `"bin/mailbox-send"`（`:42`）。入口同步：根 `package.json:39` `"contract": "node tests/contracts/contract-check.mjs"`、`tools/verify.sh:91`、`scripts/gate-lib.sh:109-116`；`pi-mailbox/README.md:248/266/275` 已改路径。实测 `cd pi-mailbox && npm pack --dry-run --json` = **23 文件 / 157220 B**（旧审计为 25 文件 / 202704 B；无 `bin/contract-check.mjs`）。实测契约门 `SUMMARY pass=34 fail=0`。 | `0401a1d` |
| **C2** taskboard core 拆分 | **已做（但深度不足）** | `pi-taskboard/src/core.mjs` = **45** 行纯 barrel（导出 47 名，`node -e` 实测）；实现落 `src/core/`：`lifecycle.mjs` **1518**、`notify.mjs` **64**、`reap.mjs` **105**、`format.mjs` **81**（均 `wc -l`）。原 `core.mjs`（1752 wc 行）只有 `notify/reap/format` 三小块被剥出，生命周期/查询仍 1518 行留在 `lifecycle.mjs`。导出面保持：`lifecycle.mjs` 运行时导出 **41** 名（其中 `appendEvent/notifyOfTask/runWrite` 3 名不进 `core.mjs`），`core.mjs` 导出 **47** 名。7 个测试文件仍 `import ... from "../src/core.mjs"`（`reuse/pump/cli/features/notify/leases/core.test.mjs` 各 `:6/:7/:12/:21/:27` 等）。 | `0401a1d` |
| **C3** taskboard boot 拆分 | **已做** | `pi-taskboard/src/boot.mjs` = **86** 行 barrel；子模块 `src/boot/`：`config.mjs` **212**、`decide.mjs` **217**、`hub.mjs` **54**、`ledger.mjs` **116**、`run.mjs` **467**、`schedule.mjs` **191**。耦合已同步：`pi-taskboard/test/boot.test.mjs:592` 改读 `src/boot/run.mjs` 源码文本；契约 C34 仍 `load("pi-taskboard/src/boot.mjs", ...)`（`tests/contracts/contract-check.mjs:1662`，经 barrel 取 `hubRequest`，实跑 C34 PASS）。`boot.mjs:84` 显式 re-export `hubRequest`。 | `0401a1d` |
| **C4** taskboard→mailbox `delivery.ts` 纯/drain 分离 | **已做** | `pi-mailbox/src/delivery.ts` = **31** 行纯 barrel；`src/delivery/plan.ts` **225**、`src/delivery/drain.ts` **524**；新增行为保持用例 `pi-mailbox/test/delivery-barrel.test.mjs`（**26** 行）。契约 C24 读取路径 `pi-mailbox/src/delivery/plan.ts`（`tests/contracts/contract-check.mjs:1139`）仍有效，实跑 C24 PASS。 | `b96324d` |
| **C5** web-search keyring 无独立 | **已做** | `web-search/src/keyring.ts` **179** 行；`web-search/src/config.ts` 当前 `wc -l` = **393** 行（旧审计 split 口径 579 → 当前口径 393，剥出 179+变化见 `0401a1d` diff）。`config.ts:30` 从 `./keyring.ts` import；`config.ts:39-46` 显式重导出 keyring 符号保持消费者不变。 | `0401a1d` |
| **C6** handoff 扩展拆分 | **已做** | `pi-agent-handoff/extensions/pi-agent-handoff.ts` 当前 `wc -l` = **66** 行（旧审计 split 口径 491；现只剩装配 + default export）；`extensions/parts/`：`commands.ts` **217**、`events.ts` **59**、`runtime.ts` **123**、`tools.ts` **100**。契约读取面已同步：`tests/contracts/contract-check.mjs:91-107` 的 `readHandoffEntry()` 改为拼接入口 + `parts/*.ts`，判据未放宽（实跑 C14/C15 PASS）。 | `b96324d` |
| **C7** guard helper | **已做（仅小步）** | `pi-session-integrity/src/guard-utils.mjs` **43** 行（`fmtBytes`/`notify`/`statSize`/`normalizeGuardInstance`）；`guard.mjs` 当前 `wc -l` = **571** 行（旧审计 split 口径 609）；`guard.mjs:15` import、`:18` 重导出 `fmtBytes, notify`；`createGuard` 仍为闭包单函数（`:27` 起，6 个 `pi.on` 在 `:421/:456/:467/:477/:484/:519`）。`salvage.test.mjs:42-60` 仍按源码文本断言 `guard.mjs` 的钩子集合，未被破坏。 | `0401a1d` |

**额外已完成（下一轮方向约束相关）**：`0401a1d` 已把 pi-auto 拆成 `pi-auto-core`(L1)/`pi-auto-timer`(L2)/`pi-auto-bg`(L2)。当前 LOC：`pi-auto` **2943** 行 / 19 文件；`pi-auto-core` **712** / 9；`pi-auto-timer` **726** / 3；`pi-auto-bg` **898** / 3（复算命令见 §5）。`pi-auto/src/units/session/` 剩余文件：`settle.ts` 282、`switch.ts` 274、`boot-done.ts` 264、`idle.ts` 253、`runtime.ts` 243（均已按单元/动作分文件，不再是 2720 行单文件）。

**未做/待续**：a-split-audit §3 的「不建议」项仍维持；C1–C7 本身无欠账，唯一明显余量是 C2 的 `lifecycle.mjs` 1518 行与 `boot/run.mjs` 467 行、C7 的 `guard.mjs` 571 行。

---

## 2. 下一批建议（3 lanes，文件互斥、每项单轮 worker 可验收）

> 三个 lane 写面互不重叠（L1 全在 `pi-taskboard/src/`；L2 在 `pi-plugin-kit/` + 仓级 docs/tools；L3 在 `web-search/`）。三个 barrel 均**必须显式列名导出，禁止 `export * from`**（契约 C32：`tests/contracts/contract-check.mjs:1447-1467` 扫所有 workspace 代码，`/^\s*export\s+\*\s+from/m` 即红）。

### L1 — `pi-taskboard/src/core/lifecycle.mjs` 同包拆子模块（最大收益）

- **目标文件 / 当前规模**：`pi-taskboard/src/core/lifecycle.mjs`
  - `wc -l` = **1518**；顶层声明 = **60 个 `function`** + **13 个顶层 `const`**；运行时导出 **41** 名（`node -e` 实测）。
  - 占 `pi-taskboard` 产品代码 **5707** 行的 **26.6%**（1518/5707）；是原 `core.mjs` 1752 wc 行的 **86.6%**。
  - 复算命令：
    ```bash
    wc -l pi-taskboard/src/core/lifecycle.mjs
    grep -cE '^(export )?(async )?function ' pi-taskboard/src/core/lifecycle.mjs   # 60
    grep -cE '^(export )?const [A-Za-z_$][A-Za-z0-9_$]* = ' pi-taskboard/src/core/lifecycle.mjs  # 13
    find pi-taskboard -type f \( -name '*.ts' -o -name '*.mjs' -o -name '*.cjs' -o -name '*.js' \) -not -path '*/test/*' -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path '*/archive/*' -not -name '*.d.*' -not -name '*.d.mts' -not -name '*.d.ts' -print0 | xargs -0 cat | wc -l  # 5707
    node -e "import('./pi-taskboard/src/core/lifecycle.mjs').then(m=>console.log(Object.keys(m).sort().join(',')))"  # 41 名
    ```
- **拆分边界与目标路径**（行号按当前 `lifecycle.mjs`）：

  | 目标文件 | 源区间（当前行号） | 估算行数 | 内容 |
  |---|---:|---:|---|
  | `src/core/state.mjs`（新） | `17–152`、`157–183`、`204–366`、`612–645` | ~**360** | 常量/枚举（STATES/TERMINAL/ROLES/LEVELS/LIMITS…）、值解析（iso/hostName/boardForCwd/parseTtlSec/parseLevel/parseWhen/normalizeEvidence/clampSummary/parseLockSpecs）、`appendEvent`/`validateNotifyOverride`、任务读模型（decorate/requireTask/requireLease/notifyOfTask/容量 helpers）、`nextMarkerFor`/`safeJson` |
  | `src/core/tx.mjs`（新） | `153–156`、`184–203` | ~**35** | `defaults`、`runWrite`（事务 + 提交后 `flushNotifications` + `refreshPointers`）、`refreshPointers` |
  | `src/core/tasks.mjs`（新） | `367–611`、`646–1344` | ~**944** | `createTaskInner/createTask/listTasks/showTask/claimTask/heartbeatTask/progressInner/progressTask/finishInner/completeTask/failTask/blockTask/releaseTask/promoteTask/reopenTask/cancelTask/updateTask/rotateTasks/depCycle/depTask` |
  | `src/core/board.mjs`（新） | `1345–1518` | ~**174** | `setBoardConfig/setResourceCapacity/listResources/brief/touchSessionLeases` |
  | `src/core/lifecycle.mjs`（改 barrel） | 全文替换 | ~**55** | 显式 re-export 当前 41 名（含 `appendEvent`/`notifyOfTask`/`runWrite` 这 3 个仅内部消费者用的名字），导出集逐名不变 |

  - 依赖方向目标（顺带把现有 2 处循环依赖拉直成 DAG）：
    - 现状循环：`lifecycle.mjs:14` import `./notify.mjs`、`:15` import `./reap.mjs`；而 `notify.mjs:4` import `./lifecycle.mjs`（两处）、`reap.mjs:5` import `./lifecycle.mjs`（两处）、`format.mjs:2` import `./lifecycle.mjs`（两处）。
    - 建议：`state.mjs` 不 import notify/reap/tx；`tx.mjs` import `notify.mjs`/`pointer.mjs`/`db.mjs`；`notify.mjs` 改从 `./state.mjs` import（`:4`）；`reap.mjs` 改从 `./state.mjs` + `./tx.mjs` import（`:5`）；`format.mjs:2` 改从 `./state.mjs` import `TERMINAL`；`tasks.mjs` 用 `state`/`tx`/`reap`；`board.mjs` 用 `state`/`tx`。这样全图无环，且 `lifecycle.mjs` 只是 barrel。
  - 顺带的分层精简（同 lane，仍在 `pi-taskboard/src/`）：`pump.mjs:555-560` 的顶层 `await import("./core.mjs")` + `moduleHooks`（`:556`，使用在 `:344-346`）改为静态 `import { reapForPump } from "./core.mjs"`（`core.mjs:43` 已导出 `reapForPump`），直接在 `:344-346` 调 `reapForPump(db, { now, host, notifications: reapNotifications })`；`pump.mjs:17` 已有对 `./core.mjs` 的静态 import，无新耦合。
- **依赖 / 契约耦合点**：
  - 无任何契约 C-id 读取 `lifecycle.mjs`：`grep -n "lifecycle" tests/contracts/contract-check.mjs` 无命中；C34 只读 `pi-taskboard/src/boot.mjs`（`:1662`），本次不动。
  - 测试不直读 `lifecycle.mjs`，7 个测试文件只 import `../src/core.mjs`：`test/reuse.test.mjs:7`、`pump.test.mjs:7`、`cli.test.mjs:6`、`features.test.mjs:21`、`notify.test.mjs:6`、`leases.test.mjs:12`、`core.test.mjs:27`；`extensions/pi-taskboard.ts:9`、`src/cli.mjs:8-39`、`src/pump.mjs:17` 也从 `core.mjs` import。`core.mjs` 不变（仍 `:41` 从 `./core/lifecycle.mjs` re-export 37 名 + 其他子模块），所以测试/入口零改动。
  - `core.mjs` 当前 47 导出中来自 lifecycle 的 37 名 + lifecycle 额外 3 名（appendEvent/notifyOfTask/runWrite）必须保持：`node -e` 对拍命令见下。
  - `docs/capabilities.md:83` 仅引用 `pi-taskboard/src/core.mjs`（仍存在）；`scripts/plugin-review.mjs:783` 白名单只列 `src/boot.mjs|src/paths.mjs|src/pump.mjs`，与 lifecycle 无关。
  - 契约 C32（`contract-check.mjs:1447-1467`）禁止 barrel 用 `export *`，必须显式列名。
- **风险与行为保持要求**：
  - `createTaskInner`/`claimTask`/`finishInner` 等所有 `withTx` 闭包必须原样搬移，保持 SQLite `BEGIN IMMEDIATE` 与「事务提交后再 `flushNotifications`/`refreshPointers`」的先后关系（现 `runWrite` 在 `:184-195`）；`reapInTx` 在事务闭包内调用的位置（`:653-654/:809-810/:863-864/:995-996/:1029-1030/:1083-1084/:1119-1120`）不变。
  - `lifecycle.mjs` 的导出名集合必须逐名等价（41 名，多一个少一个都不行）；`core.mjs` 47 名等价；不得把 `decorate/requireTask/...` 等内部 helper 泄漏到 barrel 公共导出面（内部模块之间可 export，但 barrel 不导出）。
  - 注意 `notify.mjs`/`reap.mjs` 的 import 改路径时必须同时保留自身导出（`flushNotifications`、`reapInTx/reapForPump/reapExpired`）不变。
  - 不 bump 版本号、不写 CHANGELOG（归父会话收口）；不改 `tests/`、`contract-check.mjs`、docs。
- **验收命令**（预期：taskboard 13 文件全过；typecheck 无输出；contract 34/0；verify 12 腿 PASS）：
  ```bash
  npm --prefix pi-taskboard test
  npm run typecheck
  node tests/contracts/contract-check.mjs | tail -1        # SUMMARY pass=34 fail=0
  bash tools/verify.sh                                     # 默认 12 腿（tools/verify.sh:4 自述），期望 SUMMARY pass=12 skip=0 fail=0
  node -e "Promise.all([import('./pi-taskboard/src/core.mjs'),import('./pi-taskboard/src/core/lifecycle.mjs')]).then(([c,l])=>console.log('core='+Object.keys(c).length+' lifecycle='+Object.keys(l).length))"  # core=47 lifecycle=41
  ```
  - 写面核对：`git status --porcelain -uall` 只出现下方清单。
- **写面文件清单**：
  - `pi-taskboard/src/core/state.mjs`（新）
  - `pi-taskboard/src/core/tx.mjs`（新）
  - `pi-taskboard/src/core/tasks.mjs`（新）
  - `pi-taskboard/src/core/board.mjs`（新）
  - `pi-taskboard/src/core/lifecycle.mjs`（改 barrel）
  - `pi-taskboard/src/core/notify.mjs`、`reap.mjs`、`format.mjs`（仅 import 路径/来源）
  - `pi-taskboard/src/pump.mjs`（仅静态化 reap 导入，删 `moduleHooks`）
  - （不改 `core.mjs` / 测试 / docs / contract-check）

### L2 — `pi-plugin-kit/index.mjs` 分域拆模块 + barrel（L0 层精简）

- **目标文件 / 当前规模**：`pi-plugin-kit/index.mjs`
  - `wc -l` = **1051**；顶层声明 = **46 个 `function`** + **7 个顶层 `const`**；运行时导出 **39** 名；内部 helper **14** 个（`homeDir/fsyncDir/pruneRotatedLogs/startTimeOfStat/killProbe/safeRead/textOrNull/normalizeDeliverAs/mergeBatchHeader` + 5 个常量/正则 `:231/:582/:585/:808/:872`）。
  - 占 `pi-plugin-kit` 包全部产品代码 **1051/1051 = 100%**（单文件包）。
  - 复算命令：
    ```bash
    wc -l pi-plugin-kit/index.mjs
    grep -cE '^(export )?(async )?function ' pi-plugin-kit/index.mjs    # 46
    grep -cE '^(export )?const [A-Za-z_$][A-Za-z0-9_$]* = ' pi-plugin-kit/index.mjs  # 7
    node -e "import('./pi-plugin-kit/index.mjs').then(m=>console.log(Object.keys(m).length))"  # 39
    ```
- **拆分边界与目标路径**（行号按当前 `index.mjs`）：

  | 目标文件 | 源区间 | 估算行数 | 导出/内容（→ 对应 G5 capability） |
  |---|---:|---:|---|
  | `src/paths.mjs`（新） | `23–130` | ~**108** | `agentDir/homeDir/expandHome/canonPath/readJson` → `path-json-io` |
  | `src/atomic.mjs`（新） | `131–209` | ~**79** | `writeJsonAtomic/fsyncDir/writeFileAtomic` → `atomic-rename` |
  | `src/log.mjs`（新） | `210–341` | ~**132** | `DEFAULT_LOG_MAX_BYTES/rotateLog/rotateLogUnique/pruneRotatedLogs/appendAuditLine` → `audit-log`、`log-rotate` |
  | `src/proc.mjs`（新） | `342–411` | ~**70** | `procStart/startTimeOfStat/killProbe/pidAlive` → `pid-alive` |
  | `src/time.mjs`（新） | `412–565` | ~**154** | `shellQuote/parseAfter/parseDurationMs/once/unref/every/cancel/guard/localDate` → `duration-parse`、`schedule-handles` |
  | `src/identity.mjs`（新） | `566–683` | ~**118** | `inChildProcess/bootMarker/sessionIdentity/deliverAsOf`（内部 `BOOT_ENV/HUB_BOOT_SESSION/safeRead/textOrNull/normalizeDeliverAs`） |
  | `src/merge-tag.mjs`（新） | `684–871` | ~**188** | `mergeBatch/NOTIFY_TAG_RE/notifyTag/parseNotifyTag/tagMessage`（内部 `mergeBatchHeader/TAG_PART_RE`） |
  | `src/dispatch.mjs`（新） | `872–901` | ~**30** | `claimSettleDispatch`（内部 `SETTLE_DISPATCH_KEY`）→ `settle-dispatch` |
  | `src/helpers.mjs`（新） | `902–1051` | ~**150** | `globToRegExp/sha256Hex/canonicalJson/sessionIdOf/countSpawnsThisHour/tokenizeCommandArgs/clampText/parseEnvPositiveMs` → `glob-match`、`hash-canonical-json`、`session-id`、`spawn-count`、`cli-tokenize`、`clamp-goal`、`env-positive-ms` |
  | `index.mjs`（改 barrel） | 全文替换 | ~**70** | 显式 re-export 全部 **39** 个导出名（含 `DEFAULT_LOG_MAX_BYTES`、`NOTIFY_TAG_RE` 两个值常量）；无 `export *`（C32） |
- **依赖 / 契约耦合点**（全部要同步，缺一 G5 会红）：
  - **G5 owners（15 行）** `tools/boundary-gates.mjs`：
    - `:466` audit-log、`:474` log-rotate → `src/log.mjs`
    - `:482` pid-alive → `src/proc.mjs`
    - `:496` duration-parse、`:509` schedule-handles → `src/time.mjs`
    - `:521` atomic-rename → `src/atomic.mjs`
    - `:569` path-json-io → `src/paths.mjs`
    - `:636` settle-dispatch → `src/dispatch.mjs`
    - `:646` glob-match、`:659` hash-canonical-json、`:667` session-id、`:677` spawn-count、`:699` cli-tokenize、`:709` clamp-goal、`:719` env-positive-ms → `src/helpers.mjs`
    - 另：注释 `:431` 举例「owner 文件（如 `pi-plugin-kit/index.mjs` 里的 `claimSettleDispatch`）」、`:563` 「L0 owner：`pi-plugin-kit/index.mjs`」需同步为新路径（不改判据）。
    - 判据机制：G5 用 `new Set([...cap.owners, ...cap.legacy])` 与相对路径精确比对（`tools/boundary-gates.mjs:739` 附近），pattern 按实现体匹配；barrel 不含实现体，不会命中，所以**实现新文件必须进对应 capability 的 owners**，否则 `FAIL G5`。
  - **发布面** `pi-plugin-kit/package.json:30-35`：`files` 目前只有 `"index.mjs"`（`:31`），必须加 `"src"`；`exports["."]` 仍 `./index.mjs`（`:27`）；`check` 脚本（`:38`）继续 import `./index.mjs`，导出数应仍为 39。
  - **文档**：
    - `docs/capabilities.md`：`65,71,72,73,74,75,76,81,82,83,84,85,87,88,89,90,91,92,105` 共 19 行出现 `pi-plugin-kit/index.mjs`（实测 `grep -n "pi-plugin-kit/index\.mjs" docs/capabilities.md`）；把实现 owner 改成对应 `src/*.mjs`，`105` 的阴性控制说明改为「owner 新文件命中必绿」。
    - `docs/ownership.md:146`：`叶子库 pi-plugin-kit | pi-plugin-kit/index.mjs` → 可写 `index.mjs`（barrel）+ 指向 `src/`（或保留入口名并注实现分域）。
    - `.pi/responsibility/registration.tsv:100`：`pi-plugin-kit/index.mjs:1` 锚点仍有效（barrel 保留 `index.mjs` 第 1 行；该表头声明行号不作判据），**无需强制改**；若改只改锚点。
  - **契约门**：
    - C24（`tests/contracts/contract-check.mjs:1136-1157`，消费方在 `:1139`）要求 `pi-mailbox/src/delivery/plan.ts`、`pi-auto-core/src/wake.mjs` 从 `"pi-plugin-kit"` import 并调用 `mergeBatch`（正则 `:1148`）——barrel 保持导出名即可，无需改。
    - C32（`:1447-1467`）禁 `export *`——barrel 逐名导出。
    - `grep -n "pi-plugin-kit" tests/contracts/contract-check.mjs` 仅命中 C24 的 `import ... from "pi-plugin-kit"` 与 C24 文本，不读 `index.mjs` 源码，无须改 contract。
  - **测试**：`pi-plugin-kit/test/` 5 个文件 **1188** 行，全部从 `../index.mjs` 导入（`kit.test.mjs:28`、`helpers-sink.test.mjs:5`、`merge-batch.test.mjs:9`、`primitives.test.mjs:9`、`sink-primitives.test.mjs:11`），barrel 保持后零改动。
  - **plugin-review**：`scripts/plugin-review.mjs:780` 的合法重复候选白名单按 `d === "pi-plugin-kit"` 判包、不按文件路径，无需改。
- **风险与行为保持要求**：
  - 零宿主依赖/失败不抛纪律不变；每个模块的顶层副作用只有常量定义（无 IO）；`homeDir` 仍为内部函数（不导出，保持 39 导出名）。
  - 模块间共享的 `homeDir`/`fsyncDir`/`pruneRotatedLogs` 等内部 helper 需要从实现模块 export 给同包模块用，但 **barrel 不得导出**它们（导出集合必须 39 名逐名一致）。
  - 最大回归点是 G5：先改 owners 与实现模块同一提交，否则 `node tools/boundary-gates.mjs g5` 会 `FAIL G5:<id> pi-plugin-kit/src/<file>.mjs 命中该能力实现但不在 owners/legacy`。
  - 不 bump 版本/CHANGELOG（父会话收口）；`docs/capabilities.md`/`docs/ownership.md` 的改动只为本 lane 路径同步，不顺手改别的行。
- **验收命令**：
  ```bash
  npm --prefix pi-plugin-kit test
  npm --prefix pi-plugin-kit run check        # 期望 exports = 39
  node tools/boundary-gates.mjs g5            # G5 capabilities=21 violations=0
  node tests/contracts/contract-check.mjs | tail -1   # SUMMARY pass=34 fail=0
  npm run typecheck
  bash tools/verify.sh                        # SUMMARY pass=12 skip=0 fail=0
  cd pi-plugin-kit && npm pack --dry-run --json   # 期望含 src/*.mjs，不带 node_modules/test
  ```
  - 导出集合对拍（改前/改后各跑，应完全一致）：
    ```bash
    node -e "import('./pi-plugin-kit/index.mjs').then(m=>console.log(Object.keys(m).sort().join(',')))"
    ```
- **写面文件清单**：
  - `pi-plugin-kit/index.mjs`
  - `pi-plugin-kit/src/{paths,atomic,log,proc,time,identity,merge-tag,dispatch,helpers}.mjs`（9 个新文件）
  - `pi-plugin-kit/package.json`（仅 `files` 加 `"src"`）
  - `tools/boundary-gates.mjs`（15 条 owners + `:431/:563` 注释）
  - `docs/capabilities.md`（上述 19 行路径）
  - `docs/ownership.md`（仅 `:146`）
  - （不改测试/contract-check/registration.tsv/版本号/CHANGELOG）

### L3 — `web-search/src/providers.ts` 按 provider 功能拆分

- **目标文件 / 当前规模**：`web-search/src/providers.ts`
  - `wc -l` = **515**；顶层声明 14 个（5 个 interface + 9 个函数/const 组）；运行时导出 2 名（`providers`、`getProvider`）+ 5 个类型。
  - 占 `web-search` 产品代码 **2802** 行的 **18.4%**（515/2802）；包测试 5 文件 **881** 行。
  - 复算命令：
    ```bash
    wc -l web-search/src/providers.ts
    grep -cE '^(export )?(async )?function |^(export )?const [A-Za-z_$][A-Za-z0-9_$]* = ' web-search/src/providers.ts  # 14
    find web-search -type f \( -name '*.ts' -o -name '*.mjs' \) -not -path '*/test/*' -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path '*/archive/*' -not -name '*.d.*' -not -name '*.d.mts' -not -name '*.d.ts' -print0 | xargs -0 cat | wc -l  # 2802
    ```
- **拆分边界与目标路径**（行号按当前 `providers.ts`）：

  | 目标文件 | 源区间 | 估算行数 | 内容 |
  |---|---:|---:|---|
  | `src/providers/shared.ts`（新） | `23–146` | ~**124** | `CurlSpec/SearchHit/ParsedSearch/ParsedFetch/Provider` 类型 + `asRecord/asArray/str/num/joinHighlights/curlPost/curlJsonError/collectResults` |
  | `src/providers/firecrawl.ts`（新） | `147–188` | ~**42** | `firecrawl` |
  | `src/providers/brave.ts`（新） | `189–229` | ~**41** | `brave` |
  | `src/providers/exa.ts`（新） | `230–276` | ~**47** | `exa` |
  | `src/providers/tavily.ts`（新） | `277–328` | ~**52** | `tavily` |
  | `src/providers/brightdata.ts`（新） | `329–399` | ~**71** | `unwrapBrightData` + `brightdata` |
  | `src/providers/anysearch.ts`（新） | `400–449` | ~**50** | `anysearch` |
  | `src/providers/browser.ts`（新） | `450–510` | ~**61** | `HELPER_PATH/FIREFOX_BIN/FIREFOX_HEADED_MARKER/firefoxHeaded/browser` |
  | `src/providers/index.ts`（新） | `511–515` | ~**6** | `providers` 数组（顺序 `[firecrawl, brave, exa, tavily, brightdata, anysearch, browser]`）+ `getProvider` |
  | `src/providers.ts`（改 barrel） | 全文替换 | ~**20** | 显式 re-export 类型与 `providers/getProvider`（保持原 import 路径 `./providers.ts`，消费者与测试零改动） |
- **依赖 / 契约耦合点**：
  - **相对路径修正（必改）**：`src/providers/browser.ts` 里 `HELPER_PATH` 必须从当前 `providers.ts:450` 的 `new URL("../bin/browserfetch.mjs", import.meta.url)` 改为 `new URL("../../bin/browserfetch.mjs", import.meta.url)`（多一层 `src/providers/`），否则 `browser.configured()` 与 search/fetch 的 helper 路径失效。
  - **TS include 修正（必改）**：`web-search/tsconfig.json:5` 当前 `"include": ["src/*.ts"]`，新增子目录后 `npm run typecheck -w web-search` 不会检查 `src/providers/*.ts`，须改 `"src/**/*.ts"`（根 `tsconfig.json` 的 `web-search/**/*.ts` 已覆盖，但包级 typecheck 不覆盖）。
  - **引用面（barrel 保留后无需改）**：`web-search/src/index.ts:17`、`src/client.ts:7`、`src/tools.ts:8` 均 `from "./providers.ts"`；`web-search/bin/websearch.mjs:37` 用 `jiti.import(join(SRC, "providers.ts"))`；测试 `web-search/test/web-search.test.mjs:26`、`test/project-config-trust.test.mjs:34` 从 `../src/providers.ts` import。
  - **文档**：`web-search/README.md:450` 文件布局行 `├── src/providers.ts    # the 6 provider adapters...` 需改成 `src/providers/` 目录说明（可选补充子文件列表）。
  - **契约/门禁**：无 C-id 读取 `providers.ts`；C18 只读 `web-search/mcp-server.mjs:932`（`PROTOCOL_VERSIONS`），不受影响；C32（`contract-check.mjs:1447-1467`）要求 barrel 显式列名；`web-search/package.json` 的 `files` 已含 `"src"`（`:15` 上方列表，无需改）。
  - **G5**：无 capability 以 `providers.ts` 为 owner/legacy；`plugin-review.mjs` 重复候选正则（`:762` 的 helperDef）不匹配这些 helper 名（`curlPost`/`collectResults` 等不在名单），不会新增 findings。
- **风险与行为保持要求**：
  - provider 顺序与 `fallback/bypass/requiresKey/capabilities/docs/requirement` 字段逐项保持；`browser` 的 `get label()` 必须是 getter（实时读 `firefoxHeaded()`，当前 `providers.ts:475-477`），不能改成静态 property。
  - `FIREFOX_BIN`、`FIREFOX_HEADED_MARKER` 仍在模块加载时读 `process.env`/`homedir()`（行为不变）；`HELPER_PATH` 解析路径等价（改后指向同一 `bin/browserfetch.mjs` 绝对 URL）。
  - 内部 `.ts` import 保持带 `.ts` 扩展名（仓内 `allowImportingTsExtensions` 约定）；无 `export *`。
  - 不 bump 版本号/CHANGELOG；不改测试与 contract。
- **验收命令**：
  ```bash
  npm --prefix web-search test                 # 5 文件；mcp-server live 用例按环境可能 skip（registry 声明 +1 skip，G3 允许）
  npm --prefix web-search run validate
  npm run typecheck
  node tests/contracts/contract-check.mjs | tail -1     # SUMMARY pass=34 fail=0
  bash tools/verify.sh                         # SUMMARY pass=12 skip=0 fail=0
  node --input-type=module -e "const m=await import('./web-search/src/providers.ts'); console.log(m.providers.map(p=>p.id).join(','))"  # firecrawl,brave,exa,tavily,brightdata,anysearch,browser
  ```
- **写面文件清单**：
  - `web-search/src/providers.ts`（改 barrel）
  - `web-search/src/providers/{shared,firecrawl,brave,exa,tavily,brightdata,anysearch,browser,index}.ts`（9 个新文件）
  - `web-search/tsconfig.json`（仅 `:5` include 改 `src/**/*.ts`）
  - `web-search/README.md`（仅 `:450` 布局行）
  - （不改 package.json / 测试 / contract / 其他包）

---

## 3. 不建议本轮做 / 延后项（带数字）

1. **`pi-session-integrity/src/guard.mjs` 571 行不大拆**：`createGuard` 是单闭包（`:27` 起），6 个 `pi.on` 钩子（`:421/:456/:467/:477/:484/:519`）共享闭包状态；`test/salvage.test.mjs:42-60` 直接按源码文本断言钩子集合、取消形态与「钩子只允许出现在 guard.mjs」；C7 小步（`guard-utils.mjs` 43 行）已把纯 helper 抽出。按 `next-round-direction.md` 第 2 条（状态机深改延后），本轮只保留不动。
2. **`pi-session-integrity/src/owner.mjs` 510 行延后**：22 个顶层声明，大函数 `tryClaimOwner`（`:212-290`，79 行）、`ensureViewerPointer`（`:291-352`，62）、`electOwner`（`:380-405`，26）、`detectConflicts`（`:406-499`，94）、`acquireOwnerLock`（`:132-171`，40）、`stealStaleLock`（`:102-131`，30）；它与 guard 状态机/契约 C21 冻结导出面（`core.mjs` 84 行 barrel，快照 60 行）耦合，宜等数据流/状态机一轮后再拆。
3. **`pi-taskboard/src/cli.mjs` 634 行不拆**：`main` 单函数 `:245-634`（390 行），含 **51** 个 `case "` 分支（`grep -cE '^\s*case "'` = 51），与 `extensions/pi-taskboard.ts` 工具面存在动词合同，`test/extension.test.mjs:212` 断言 CLI verb 集合与工具 action 集合一致；拆命令表只增加间接层，收益低于 lifecycle。
4. **`pi-taskboard/src/pump.mjs` 只做顺带静态化，不拆**：`pumpOnce` `:303-555`（253 行），其余函数多 <35 行；L1 只做 `:556-560` 动态 import 静态化；整文件按 allow/brief/ready 拆收益低。
5. **`pi-auto` 主循环 session 单元再拆延后**：`pi-auto` 已从 5083 行降到 2943 行/19 文件，session 下最大文件 `settle.ts` 282、`switch.ts` 274、`boot-done.ts` 264、`idle.ts` 253、`runtime.ts` 243；timer/bg 已独立为 `pi-auto-timer`(726)/`pi-auto-bg`(898)。按 `next-round-direction.md` 第 2 条，拆分落地前不做 runtime/settle/wake 状态机深改。
6. **`pi-mailbox/index.ts` 弃用重导出暂不做**：`index.ts` 266 行，其中 `:53-90` 为 0.6.x 兼容 re-export（38 行，`@deprecated` 计划 1.0.0 移除），属版本窗口债务不是拆分收益；`src/delivery/drain.ts` 524 + `plan.ts` 225 已是 C4 结果，不再细分。
7. **`pi-peer-agent/src/spawn-api.mjs` 615 行延后**：`spawn` `:208-437`（230 行），`gatherFacts` 90、`capability` 46、`notifyPeers` 35；12 个测试文件 import 该文件；可作下一轮候选（拆 `transports/` 与 `spawn` 主体），本轮 3 lane 已满。
8. **`pi-project-rules` 不拆**：`src/engine.mjs` 730 行（`validateRegistry` `:206-350` 145 行，54 个顶层声明）、`src/gate.mjs` 436 行（`createGuard` `:122-433` 312 行）、`bin/project-rules.mjs` 339；单测试文件 561 行；规则校验/匹配/快照同域内聚，收益低。
9. **`pi-wechat-gateway` 不拆**：`src/gateway.ts` 486、`src/main.ts` 454，包内已有 22 个文件，结构已碎；无大单文件问题。
10. **不新建 L1 包**：扫全部 workspace 的 dependencies/peerDependencies，`pi-taskboard` **0** 个仓内消费者（`pi-plugin-kit` 有 17 个（实测 17 行输出，含 pi-plugins-ecosystem 等），必须留在 L0 包内不能拆包）；把 taskboard core/boot 提包只增加版本/发布/registry 面，同包子模块已满足。
11. **不拆 `pi-plugin-kit/index.mjs` 的 `mergeBatch`/tag/identity 到别的包**：它们已被 G5 登记为 kit owner（`docs/capabilities.md:91-92` 未纳入机检 pattern 的两行），留在 kit `src/` 即可。

---

## 4. 契约与门禁读取面（拆分后需同步/确认的逐个 file:line）

| lane | 读取方 | 锚点 | 需要动作 |
|---|---|---|---|
| L1 | taskboard 测试（7 文件） | `pi-taskboard/test/{reuse:7,pump:7,cli:6,features:21,notify:6,leases:12,core:27}.test.mjs` | 不动（经 `core.mjs` 导入） |
| L1 | extension / CLI / pump | `pi-taskboard/extensions/pi-taskboard.ts:9`、`src/cli.mjs:8-39`、`src/pump.mjs:17` | 不动（经 `core.mjs` 导入）；pump `:344-346/:555-560` 按 L1 静态化 |
| L1 | 契约门 | `tests/contracts/contract-check.mjs:1662`（C34 读 `boot.mjs`） | 不动；无 C-id 读 lifecycle（`grep lifecycle` 0 命中） |
| L1 | 契约 C34 源码文本用例 | `pi-taskboard/test/boot.test.mjs:592`（读 `src/boot/run.mjs`） | 不动（L1 不动 boot） |
| L1 | 文档 | `docs/capabilities.md:83`（提 `pi-taskboard/src/core.mjs`） | 不动（core.mjs 仍存在） |
| L1 | 契约 C32 | `tests/contracts/contract-check.mjs:1447-1467` | 新 barrel 必须显式导出，不能 `export *` |
| L2 | G5 owners（15 行） | `tools/boundary-gates.mjs:466,474,482,496,509,521,569,636,646,659,667,677,699,709,719`（注释 `:431,:563`） | 按 §2 L2 表改为 `pi-plugin-kit/src/*.mjs` 新路径 |
| L2 | 能力文档（19 行） | `docs/capabilities.md:65,71,72,73,74,75,76,81,82,83,84,85,87,88,89,90,91,92,105` | 把 `pi-plugin-kit/index.mjs` 改为新 src 路径（`:65`/`:105` 说明句同步） |
| L2 | 对外 ownership | `docs/ownership.md:146` | 入口可保留 `pi-plugin-kit/index.mjs`（barrel）并注明实现 `src/`；或改新入口（须同 row 说明） |
| L2 | kit 发布面 | `pi-plugin-kit/package.json:30-35`（`:31` 现仅 `"index.mjs"`）、`:38` check | `files` 增 `"src"`；`exports["."]`（`:27`）与 check 保持 |
| L2 | 注册面台账 | `.pi/responsibility/registration.tsv:100` | 可不动（`index.mjs:1` 仍存在，行号不作判据） |
| L2 | 插件评审 | `scripts/plugin-review.mjs:780`（按包白名单） | 不动 |
| L2 | 契约 C24 | `tests/contracts/contract-check.mjs:1136-1157`（`:1148` 正则要求 `import { mergeBatch } from "pi-plugin-kit"`） | 不动（barrel 导出名保持） |
| L2 | 契约 C32 | `tests/contracts/contract-check.mjs:1447-1467` | barrel 显式列名 |
| L2 | kit 测试（5 文件 1188 行） | `test/{kit:28,helpers-sink:5,merge-batch:9,primitives:9,sink-primitives:11}.test.mjs` 均 import `../index.mjs` | 不动 |
| L3 | 扩展/客户端/工具 | `web-search/src/index.ts:17`、`client.ts:7`、`tools.ts:8`（`./providers.ts`） | 不动（barrel 保留） |
| L3 | CLI (jiti) | `web-search/bin/websearch.mjs:37`（`join(SRC,"providers.ts")`） | 不动 |
| L3 | 测试（2 文件） | `web-search/test/web-search.test.mjs:26`、`test/project-config-trust.test.mjs:34`（`../src/providers.ts`） | 不动 |
| L3 | TS 包级 typecheck | `web-search/tsconfig.json:5`（`"src/*.ts"`） | 改 `"src/**/*.ts"` |
| L3 | 包文档 | `web-search/README.md:450`（布局行） | 改为 `src/providers/` 说明 |
| L3 | 相对路径 | `web-search/src/providers.ts:450`（`../bin/browserfetch.mjs`） | 新 `src/providers/browser.ts` 内改 `../../bin/browserfetch.mjs` |
| L3 | 契约 C18 | `tests/contracts/contract-check.mjs:932`（读 `web-search/mcp-server.mjs`） | 不动（不读 providers.ts） |
| L3 | 契约 C32 / G5 | 同上 `:1447-1467`；G5 无 providers 条目 | barrel 显式导出；G5 无需改 |

**门禁入口（不改，仅供验收）**：`tools/verify.sh:4`（默认 12 腿）、`:91`（contract 腿）、`tools/boundary-gates.mjs`（G1/G2/G4/G5，`g5` 在 `:739` 附近按 owners/legacy 比对）、`scripts/plugin-review.mjs --mode structure`、根 `package.json:39`（contract）。

---

## 5. 复算命令汇总（所有数字可重跑）

```bash
# 基线
git rev-parse --short HEAD                       # 46533e3
git status --porcelain -uall | wc -l             # 0
node tests/contracts/contract-check.mjs | tail -1   # SUMMARY pass=34 fail=0
node tools/boundary-gates.mjs g5 | tail -1       # G5 capabilities=21 violations=0 root=/home/xuqianhui/pi-plugins

# 单文件 LOC（wc -l）
wc -l pi-taskboard/src/core/lifecycle.mjs pi-taskboard/src/core.mjs \
      pi-taskboard/src/boot.mjs pi-taskboard/src/boot/*.mjs \
      pi-taskboard/src/pump.mjs pi-taskboard/src/cli.mjs \
      pi-plugin-kit/index.mjs web-search/src/providers.ts web-search/src/config.ts \
      web-search/src/keyring.ts pi-mailbox/src/delivery.ts pi-mailbox/src/delivery/*.ts \
      pi-agent-handoff/extensions/pi-agent-handoff.ts pi-agent-handoff/extensions/parts/*.ts \
      pi-session-integrity/src/guard.mjs pi-session-integrity/src/guard-utils.mjs \
      tests/contracts/contract-check.mjs tests/contracts/contract-c29.mjs tests/contracts/core-exports.snapshot.txt docs/contract-mailbox.md

# 包合计 LOC（排除 test/node_modules/dist/archive/*.d.*）
for d in pi-taskboard pi-plugin-kit web-search pi-mailbox pi-auto pi-session-integrity pi-agent-handoff pi-auto-core pi-auto-timer pi-auto-bg; do
  n=$(find "$d" -type f \( -name '*.ts' -o -name '*.mjs' -o -name '*.cjs' -o -name '*.js' \) -not -path '*/test/*' -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path '*/archive/*' -not -name '*.d.*' -not -name '*.d.mts' -not -name '*.d.ts' -print0 | xargs -0 cat | wc -l)
  echo "$d $n"
done
# 实测（上面命令逐包输出）：pi-taskboard 5707 / pi-plugin-kit 1051 / web-search 2802 / pi-mailbox 1917 / pi-auto 2943 /
#       pi-session-integrity 2862 / pi-agent-handoff 2566 / pi-auto-core 712 / pi-auto-timer 726 / pi-auto-bg 898

# 导出数
node -e "import('./pi-taskboard/src/core.mjs').then(m=>console.log('taskboard core',Object.keys(m).length))"   # 47
node -e "import('./pi-taskboard/src/core/lifecycle.mjs').then(m=>console.log('lifecycle',Object.keys(m).length))" # 41
node -e "import('./pi-plugin-kit/index.mjs').then(m=>console.log('kit',Object.keys(m).length))" # 39
node -e "import('./web-search/src/providers.ts').then(m=>console.log('providers',Object.keys(m).length))" # 2 (providers,getProvider)

# 测试规模
ls pi-taskboard/test/*.test.mjs | wc -l; wc -l pi-taskboard/test/*.test.mjs | tail -1   # 13 / 3643
ls pi-plugin-kit/test/*.test.mjs | wc -l; wc -l pi-plugin-kit/test/*.test.mjs | tail -1  # 5 / 1188
ls web-search/test/*.test.mjs | wc -l; wc -l web-search/test/*.test.mjs | tail -1        # 5 / 881

# C1 发布面
(cd pi-mailbox && npm pack --dry-run --json) | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s)[0];console.log(j.files.length,j.size,j.files.map(f=>f.path).filter(p=>p.startsWith("bin")))})'
# 实测：23 文件 / 157220 B / bin 仅 ["bin/mailbox-send"]

# 引用面计数
grep -n "pi-plugin-kit/index\.mjs" docs/capabilities.md | wc -l       # 19 行
grep -n "pi-plugin-kit/index\.mjs" tools/boundary-gates.mjs | wc -l   # 17 行（15 条 owners + :431/:563 两处注释）
grep -cE '^\s*case "' pi-taskboard/src/cli.mjs                         # 51
grep -rln "core\.mjs" pi-taskboard/test/ | wc -l                      # 7
```

---

## 6. 局限与未决（诚实记录）

- 本次**未运行**全量 `npm test` / `bash tools/verify.sh` / `npm run typecheck`（耗时且会写临时目录；只读边界内只跑了 `contract-check` 与 `boundary-gates g5`，二者均通过且跑前后工作树 0 改动）。§2 的验收命令是可执行建议，不是本次已跑结果。
- 数字口径差异：单文件 `wc -l`（如 lifecycle 1518、kit 1051、providers 515）与旧报告 a-split 的 `split("\n").length`（lifecycle 1519、kit 1052、providers 516）差 1 行；包合计在本报告内用同一 `cat | wc -l` 口径（pi-taskboard 5707、kit 1051、web-search 2802），与旧报告因文件数/拆分历史不同不可直接逐位对拍，已在 §5 给出复算命令。
- L1 的模块区间按当前行号给出；落地时函数内部边界可能因注释/空行微调，**以行号区间为起点**，验收以导出集合（41/47）与行为测试为准。
- L2 拆成 9 个模块的数量与命名是建议方案，worker 可合并相邻小域（如 `identity+time`）但**必须**保持：39 导出名不变、G5 owners 逐文件登记、barrel 无 `export *`。
- G5 阴性控制脚本在当前树只在 `docs/capabilities.md:105` 有文字描述（历史 legs 在 `.pi/plans/...`/`archive`），本报告未重跑旧 legs；L2 落地后建议至少对一条 G5 capability 做临时 root 阴性控制（注入旧实现必红、新 owner 命中必绿）。

---

## 7. 证据分级说明

- **直接证据**：所有 `file:line`、`wc -l`、`node -e` 导出数、`contract-check`/`g5` 输出、`npm pack --dry-run` 清单/字节数，均为盘上实测（本报告只读执行）。
- **解释/建议**：§2 的模块边界、模块名、行号估算、验收预期、§3 的收益判断为审计建议，不是源码既有声明。
- **推断**：§3「收益低」「风险高」是基于文件规模/耦合/测试面做出的工程判断，已在对应条目给可复算数字支撑。
