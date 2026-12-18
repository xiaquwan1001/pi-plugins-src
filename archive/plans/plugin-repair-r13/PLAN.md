# plugin-repair-r13：r12 收尾后的「已知未做」修理批次

状态：**A1/A2/A3 全收口（2026-12-11 16:2x）** · 仓 `~/pi-plugins` · 基线 commit `f082bb4`
收口读数：`gate.sh` = 12 PASS / 0 FAIL；`tools/verify.sh --tests` = **6 PASS / 0 FAIL / 0 SKIP**；详见 `L0-DONE.md`，
独立复核 `REVIEW.md`（A1 OK / A2·A3 ACCEPT-WITH-NITS，P1 只有 registry 记账、已在 L0 收口完成）。
基线读数（本轮实测）：`bash tools/verify.sh --tests` = **6 PASS / 0 FAIL / 0 SKIP**；
`contract-check` pass=28 · `release-face --tests` 13 包 · `registration-matrix` rows=76 packages=13 · 工作树干净。

来源：`.pi/plans/plugin-responsibility-r12/REVIEW.md` §「已知未做（下一批）」六条 + 本轮逐条复核（下表「复核」列）。
**不进本批**：发布（npm publish / tag）单独一拍；pi-hub 侧代码（另一仓，本仓只改活口径文档）。

## 1. 修理清单（逐条带位置与判据）

| # | 项 | 位置（复核后现状） | 复核 | 处置 |
|---|---|---|---|---|
| A1 | mailbox 的 boot 判据仍是手抄，与 kit `bootMarker()` 两真源；缺 `PI_AUTO_SESSION_ID`，`PI_BOOT_SESSION_ID=""` 不 trim | `pi-mailbox/index.ts:242-250`（4 个 env 手抄、无 trim） | 确认未修；`index.ts` 已 import kit | **本批修**：改用 `bootMarker(process.env)`，presence.mjs 不动（契约出口零 kit 依赖） |
| A2 | `registerTool(<var>)` 形式被注册面机检静默漏掉（`registerCommand(<var>)` 有 unresolved 兜底，tool 没有） | `scripts/check-registration-matrix.mjs:177-180` | 确认未修；仓内源码**无** `registerTool(<var>)` 写法（只有测试 mock），故纯硬化，不产生台账变更 | **本批修**：同策略 unresolved 兜底 + selftest 负例 |
| A3 | 审计日志轮转：kit 只有覆盖式 `.1`，多会话同写会互相覆盖（= 2026-12-07 mailbox 修过的同一事故形态）；mailbox 那份「唯一名 + 保留期」实现没进 kit | `pi-plugin-kit/index.mjs:85`（`rotateLog` 单代覆盖）；消费方 `pi-auto/src/kit/paths.ts:126`（全局 `state/auto/audit.log`，所有会话同写）、`pi-reload-queue/extensions/pi-reload-queue.ts:48` | 确认未修；kit 里**没有** `rotateLogUnique` | **本批修**：kit 增 `rotateLogUnique(file,maxBytes,keepMs)=boolean`，两消费方切过去；kit 0.4.0→0.5.0、消费方 repin |
| A4 | mailbox `src/log.mjs` 轮转 ≈41 行去重 | `pi-mailbox/src/log.mjs:37-85`；`contract.mjs:25` 把它当契约出口重导出 | 复核后**改判不做**：`presence.mjs:13` 明写「契约出口必须零 `pi-plugin-kit` 运行时依赖」，去重就要违约；A3 只服务非契约消费方 | **不做**（A1 worker 在 `src/log.mjs` 头注释与 `contract.md` 记一句口径，防下一轮重复提议） |
| A5 | `-C` 降级为范围是 breaking，存量调用需改 `--to/--pid` | 全机活口径只剩 `~/.pi/agent/rules/session-loop.md:62`；`pi-hub-suite` 侧代码 **0 处**（只有 `.pi/plans/**` 历史文档） | 复核后收敛：无运行时脚本依赖 `-C` | **L0 直改**（一行文档），历史 plan 文档不动 |
| A6 | 删 `auto_switch({action:"handoff"})` deprecated alias | `pi-auto/src/units/session/switch.ts:112-120` | alias 引入于 2026-12-11（3.2.0）⇒ 14 天窗口到 **2026-12-25**；`state/auto/audit.log` 现 `handoff-deprecated-alias` 命中 **0** | **阻塞**（记入 §3，不派工） |

## 2. Lanes（三条可并行，文件互斥）

| lane | 边界（只许改这些文件） | 交付 | gate | 依赖 | 资源 |
|---|---|---|---|---|---|
| **A1 mailbox-boot** | `pi-mailbox/index.ts`、`pi-mailbox/test/index.test.mjs`、`pi-mailbox/src/log.mjs`（仅头注释）、`pi-mailbox/contract.md`、`pi-mailbox/CHANGELOG.md` | boot/bootSession 由 kit 单点决定；4 条判据用例（`PI_AUTO_SESSION_ID`⇒true、`PI_BOOT_SESSION_ID=" boot "`⇒trim、三处空白⇒false、手开会话⇒false/null）+ 阴性控制（拿旧实现跑新用例必红） | `npm test -w pi-mailbox`（≥119 且不降）· `node pi-mailbox/bin/contract-check.mjs`（pass=28） | 无 | 无 |
| **A2 registration-matrix** | `scripts/check-registration-matrix.mjs`、`scripts/check-registration-matrix-selftest.sh` | `registerTool(<var>)` 不能解析时进 `unresolved`（与 command 同策略，指出 `file:line`）；selftest 加负例 | `node scripts/check-registration-matrix.mjs --check` rc=0（rows=76）· `bash scripts/check-registration-matrix-selftest.sh` 打印 `negative control ok` 且新负例 exit 1 | 无 | 无 |
| **A3 kit-rotate-unique** | `pi-plugin-kit/index.mjs`、`pi-plugin-kit/test/kit.test.mjs`、`pi-plugin-kit/README.md`、`pi-plugin-kit/CHANGELOG.md`、`pi-plugin-kit/package.json`、`pi-auto/src/kit/paths.ts`、`pi-auto/package.json`、`pi-reload-queue/extensions/pi-reload-queue.ts`、`pi-reload-queue/package.json`、`pi-agent-handoff/extensions/pi-subagents-support.ts`、`pi-agent-handoff/package.json` | `rotateLogUnique` 叶子 + `expandHome` 叶子（消 `pi-auto/src/kit/paths.ts:128`、`pi-agent-handoff/extensions/pi-subagents-support.ts:59-60` 两处手抄）；kit 0.5.0，三消费方 repin | `npm test -w pi-plugin-kit`（35→35+N）· `npm test -w pi-auto-unattended`（≥140）· `npm test -w pi-reload-queue`（≥18）· `npm test -w pi-agent-handoff`（≥122）· 根 `npx tsc --noEmit -p tsconfig.json` | 无（worker 内顺序：kit 先改） | 无 |

**非 target 的共享文件**：`registry.tsv`（用例数、活跃说明）与根 `package-lock.json` 只由 L0 收口时改一次：三个 worker 都不许动（双 writer 会打架）。

## 3. 阻塞项台账（不派工，下批按日期取）

| 项 | 开闸条件 | 判据命令 |
|---|---|---|
| A6 删 deprecated alias | ≥ 2026-12-25 且零命中 | `grep -c 'handoff-deprecated-alias' ~/.pi/agent/state/auto/audit.log` ⇒ 0；`grep -rn 'action:"handoff"' pi-auto/{src,extensions}` 只剩 alias 段 |
| 发布（kit 0.5.0 + 三消费方） | A3 gate 全绿且 L0 收口提交后 | `npm view pi-plugin-kit@0.5.0 version` 三包 ALL_LIVE |

## 4. 复核与收口

- 每条 lane 独立 reviewer（不吃 worker 自报）：同一 gate 重跑 + 行为级阴性控制（A1：新用例对旧实现必红；A2：删台账一行必红；A3：把 kit 换回 `rotateLog` 后消费方新用例必红）。
- L0 收口：`bash tools/verify.sh --tests` = 6 PASS（不得少）→ `registry.tsv` 用例数/说明一次改完 → 单提交。

## 发布落地（2026-12-11 15:42Z）

- `release.sh --publish --push-tags` = `published=8 skipped=5 fail=0`；其中 2 包回了 npm 异步 `202`
  （`pi-auto-unattended@3.2.1` / `pi-wechat-gateway@0.8.3`），脚本的 tag 步只在「registry 可见」后才打 ⇒ 当时 0 tag。
- `release-tail.sh`（本目录）等落地后补 tag：8 包全部 `tarball=200 且 dist-tags.latest=版本号`（`LIVE` ×8），
  8 个 annotated tag 打到 `80129b0`，已推 `origin` 与 `ustc`（`git ls-remote --tags` 各命中 8 条）。
- 若有下一批：`release.sh` 的 tag 逻辑建议改成「发布成功即打 tag，registry 可见只做 WARN 复核」，
  避免异步发布把 tag 静默吞掉（本次是手工补的）。→ **2026-12-11 16:5x 已改**，见 `L0-DONE.md` 末条。

## B 批：r12「已知未做」的剩余小项（2026-12-11 16:0x–16:4x，L0 直做）

来源：r12 `REVIEW.md` §「已知未做（下一批）」剩下的五条。逐条复核后只有 1 项真需要动代码（B1），其余为改判/阻塞/跨仓文档。

| # | 项 | 复核结论 | 处置 |
|---|---|---|---|
| B1 | agentDir / `~` 判据仍有多份手抄（r12 写的「≈130 行去重」的剩余部分） | 3 处：`pi-wechat-gateway/src/config.ts` 自写 `expandHomeTilde`、`pi-session-integrity/src/core-loader.mjs:26` 手抄 env 且**不 trim**、`pi-agent-handoff/extensions/pi-agent-handoff.ts:72` 在 `agentDirFromEnv()` 前再抄一遍 env（`"~"` 两处两个答案） | **本批修**：全部改走 kit `agentDir`/`expandHome`；wechat 的 mailboxRoot 默认根也改用同一条家目录口径（`HOME` trim 后优先，**不**跟 `PI_CODING_AGENT_DIR`） |
| B2 | mailbox `src/log.mjs` 轮转 ≈41 行去重 | A4 已改判（`contract.mjs` 重导出它 ⇒ 契约出口零 kit 运行时依赖） | **不做**（口径在 `log.mjs` 头注释 + `presence.mjs:13`，gate A1 有 `contract-imports-kit` 腿防回流） |
| B3 | P6 删 `auto_switch({action:"handoff"})` alias | 14 天窗口到 **2026-12-25**（alias 引入 2026-12-11 / 3.2.0）；实测 `grep -c handoff-deprecated-alias ~/.pi/agent/state/auto/audit.log` = **0** | **阻塞**（与 A6 同一台账；到日再取，判据不变） |
| B4 | `-C` 降级为范围后的存量调用（上位风控） | 本仓活口径 `~/.pi/agent/rules/session-loop.md:62-63` 已改（A5）；`pi-hub-suite` 代码 0 处，只剩文档示例 `~/pi-hub-suite/.pi/plans/r11-boot-steer/PLAN.md:90` | **已改**（跨仓一行文档：示例改 `--to/--pid/--session-id`，并写明 `-C` 只是范围、命中 >1 即 exit 3） |
| B5 | `handoff-deprecated-alias` 14 天零命中窗口 | 与 B3 同一项 | 见 B3 |

读数（全部本机实跑）：

- `bash .pi/plans/plugin-repair-r13/gate.sh` = **15 PASS / 0 FAIL / 0 SKIP**（新增 `B1 静态`（含阴性控制）+ `S3d`/`S3e` 两条腿）。
  `B1` 阴性控制：把 `process.env.PI_CODING_AGENT_DIR?.trim()` 塞回 handoff 入口的临时副本 ⇒ `rc=1`；干净副本 `rc=0`。
- `bash tools/verify.sh --tests` = **6 PASS / 0 FAIL / 0 SKIP**（`release-face --tests` 13 包，用例数已同步 registry）。
- 用例：handoff **122+1skip → 123**（+1 静态：入口不得再读 env）、session-integrity **43 → 44**（+1：loader 只走 kit 的 agentDir）、wechat **88 tests 不变**（+4 断言钉 `HOME` 口径）、mailbox 124 / kit 41 / auto 140 / reload 19 不变。
- 三处行为级阴性控制（把去重临时改回手抄）：session-integrity `reload-cache` 3 pass/1 fail、handoff 121 pass/1 fail、wechat `HOME` 两条断言红；恢复后全绿。
- 版本：本批**不动版本、不发 npm**（`registry.tsv` 的「活跃」列标「待发」）；下个补丁版一起发（wechat 0.8.4 / session-integrity 0.5.6 / handoff 0.10.2 待定）。

### B 批发布落地（2026-12-11 08:2xZ）

- 升版提交 `143047e`（wechat 0.8.4 / session-integrity 0.5.6 / handoff 0.10.2：版本 + CHANGELOG + registry + lock）。
- `release.sh --publish --push-tags` = `published=3 skipped=0 fail=0`；三包均回 `WARN 还没在 registry 可见`（npm 异步）⇒ tag 步跳过。
- `release-tail-b.sh`（本目录，后台 `auto_bg`）等落地：**08:30:03Z** 三包 `tarball=200 且 dist-tags.latest=版本号` = `LIVE` ×3，annotated tag 打到 `143047e`，`origin` / `ustc` 各命中 3 条（`^{}` 均指 `143047e`）。
- 坑（下次别再踩）：`npm-pub` 在 `~/bin`、`npm-kr` 在 `~/.local/bin`，两者都不在默认 `PATH` ⇒ `release.sh` 的 `command -v npm-pub` 落到 `npm whoami` 回退分支并回 401。正确调用：`PATH="$HOME/bin:$HOME/.local/bin:$PATH" bash .pi/plans/monorepo-20261206/release.sh --publish --push-tags <pkg…>`。
- 发完 `tools/verify.sh --tests` = 6 PASS、`gate.sh` = 15 PASS、`build.py --check` 无漂移。
