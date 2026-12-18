# REVIEW — plugin-repair-r13（基线 `f082bb4`；工作树 20 M + 1 ??）

复核方式：全部自己重跑（不信 worker 自报）。只读；唯一一次 `git stash push -- pi-mailbox/index.ts` 已 `pop`，
`git status --porcelain` 前后均 **22 行**（20 改 + 2 未跟踪）、`git stash list` 空。

## 一张表

| 轮 | 范围 | verdict | 必修项 |
|---|---|---|---|
| A1 | mailbox boot 单源（`index.ts` + 新用例） | **OK** | 无 |
| A2 | 注册面 `registerTool(<var>)` 兜底 | **ACCEPT-WITH-NITS** | 无（P2-2 残留形态） |
| A3 | kit `rotateLogUnique`/`expandHome` + 3 消费方 | **OK** | 无（P2-1/P2-3 文档） |
| 门禁 | `gate.sh`（all）/ `tools/verify.sh --tests` | **ACCEPT-WITH-NITS** | **P1-1**（registry 未收口 ⇒ 红） |
| 整批 | 可提交性 | **ACCEPT-WITH-NITS** | **P1-1**：收口前不可提交 |

## 实测读数（A/B/C/D/E/F）

- A `gate.sh`（all）：`SUMMARY pass=11 skip=0 fail=1` —— 仅 `S1' mailbox 契约` 红（`contract-check` pass=27 fail=1，
  C25：registry 的 npm 段仍是 0.10.0/3.2.0/0.1.4/0.4.0）。`tools/verify.sh --tests` 连跑 3 次均 `pass=3 fail=3`：
  contract 27/1 · release-face(offline) 13/4 · release-face(--tests) 10/3 · prepublish/registration/typecheck PASS。
  ⇒ `PLAN` 基线里「应为 pass>0 skip=0 fail=0 / 6 PASS」**当前不成立**；4 个失败点全是版本 registry 记账。
- A 用例：mailbox 124（119+5）· kit 41（35+6）· pi-auto 140 · reload-queue 19（18+1）· handoff 122（+1 skip）。
- B1 A1 阴性：stash 旧 `index.ts` + 新用例 ⇒ `tests 5 / pass 2 / fail 3`（1/2/3 红），pop 后 5/5 绿。
- B2 A2 阴性：沙盒加 `pi.registerTool(toolDef)`（`makeTool(process.argv[1])`）⇒ 新脚本 rc=1
  `FAIL unresolved pi-undo/extensions/undo.ts:172 registerTool(toolDef, …)`；同沙盒换 `f082bb4` 脚本 ⇒ rc=0 rows=76（假绿复现）。
  selftest 正向（可解析⇒rc=0 且 rows 含名）在 `S2'` 里实跑绿。
- B3 A3 阴性：把 `rotateLogUnique` 临时改 `return rotateLog(file,maxBytes)`（单代 `.1`）⇒ kit 41 中 **4 红**、
  pi-auto **1 红**、reload-queue **1 红**；恢复（md5 72d8b89…）后 41/41、140/140、19/19 全绿，`git status` 仍 22 行。
- B4 A4 口径：`grep -n 'pi-plugin-kit' pi-mailbox/src/{presence,log}.mjs` ⇒ 仅 `presence.mjs:13`、`log.mjs:11` 两行注释，无 import。
- C 越界：另 17 个 diff 文件全在 LANE 清单内；越界 3 个 = `pi-auto/test/pi-auto.test.mjs`、`pi-reload-queue/test/pi-reload-queue.test.mjs`、`pi-agent-handoff/test/support.test.mjs`（旧断言硬编码 `.1`，「已知可接受」）；`pi-mailbox/src/log.mjs` 只加头注释 3 行。
- D1 `pi-auto` 轮转 `.1`→`.<pid>`：**已声明**（kit CHANGELOG/README）；副作用是现网 `audit.log.1` 会在下次轮转被 `rmSync`（`index.mjs:160`）⇒ P2-4。
- D2 mailbox presence 改 kit 口径：**是修复，不是风险**。`PI_AUTO_SESSION_ID` 全仓无生产者（`pi-auto/README.md:229`
  明说「已无意义」，只有测试注入），故「boot:false→boot:true」只影响名册展示标签（`index.ts:413`），无发送侧跳过代码依赖它。
- D3 同 pid 二次轮转：**会覆盖自己**（实测同进程连轮两次，`audit.log.<pid>` 100 字节 ⇒ 200 字节）；与 `src/log.mjs` 同语义、非本批引入 ⇒ P2-1/P2-3。
- E 版本：kit 0.5.0 · pi-auto 3.2.1 · reload 0.1.5 · handoff 0.10.1，三包 repin `"0.5.0"` ✓。仍 pin 0.4.0 的是 **4 个**包：`pi-mailbox`（已知）+ `pi-file-write-guard` / `pi-session-integrity` / `pi-wechat-gateway`（清单没提，见 P2-5）。CHANGELOG：kit ✓、mailbox ✓；pi-auto/handoff/reload **未写**（L0 待办）。
- F 未跟踪：仅 `.pi/plans/plugin-repair-r13/` 与 `pi-mailbox/test/boot-marker.test.mjs`（应随本提交入库）；无临时件、无绝对路径泄漏（prepublish-scan block=0）。

## 必须修（P1）
- **P1-1 收口前必须把 `registry.tsv` 一次改完**（提交前置，不是 lane 缺陷）：`pi-mailbox/bin/contract-check.mjs` C25 与
  `scripts/check-release-face.sh --offline` 4 条红全部只指向 registry 的 npm 版本段；`--tests` 3 条红只指向用例数
  （mailbox 119→124、kit 35→41、reload 18→19）。最小改法：registry 改 4 行版本 + 3 个用例数 + 3 条「活跃」说明，然后
  `bash .pi/plans/plugin-repair-r13/gate.sh` 应从 `pass=11 fail=1` 变 `pass=12 fail=0`、`tools/verify.sh --tests` 应 6 PASS。

## 建议（P2）
- **P2-1** `rotateLogUnique` 同 pid 二次轮转会覆盖上一次那一代（`pi-plugin-kit/index.mjs:155`，实测 100→200 字节）；
  长会话确实会二次轮转 ⇒ 要么改用 `<pid>.<序号>`，要么在 `README`/注释里承认「同进程只留最近一代」。
- **P2-2** 兜底仍不完整：`registerTool(makeTool())` 与 `registerTool(reg.tool)` 在新脚本下仍是 rc=0 静默绿（沙盒实测），
  `scripts/check-registration-matrix.mjs:195` 的 `toolDynamic` 只认裸标识符；`toolNames`（:171）取「调用点之前最后一次声明」，
  不看作用域，同名变量跨函数有误配风险。建议后续把非裸标识符形状也 push `unresolved`。
- **P2-3** `pi-plugin-kit/README.md` 写「谁都不覆盖谁」对同 pid 不成立（见 P2-1），建议加半句限定。
- **P2-4** 升级后首次轮转会删掉现网 `state/auto/audit.log.1`（`index.mjs:160`）；如要留证据，先人工归档再部署。
- **P2-5** 另外 3 个 kit 消费方仍 pin `0.4.0`（`pi-file-write-guard:61`、`pi-session-integrity:67`、`pi-wechat-gateway:48`），
  kit 发 0.5.0 后会出现双版本共存；L0 收口若只 repin mailbox 会漏。建议 `grep -rn '"pi-plugin-kit"' pi-*/package.json` 一次对齐。
- **P2-6** 首轮 `tools/verify.sh --tests` 里 `S:test:pi-auto` 红过一次，此后 3 次全绿、单跑 3 次 140/140，未复现（疑 flake，收口时再连跑）。

## 已知且接受
- 3 个消费方测试文件的越界修改（旧断言硬编码 `.1`，属行为级必要同步）。
- 消费方 CHANGELOG（pi-auto/handoff/reload）未写 = L0 待办；`pi-mailbox/package.json` 仍 pin 0.4.0 = L0 统一 repin。
- `registry.tsv`「活跃」段里 pi-auto 那条仍写「2026-12-11（未提交）」等旧描述，随 P1-1 一并改。

## B 批（L0 自报，**待独立复核**；基线 `2d41f85` + 工作树）

r12 §「已知未做」的剩余项。只 B1 动了代码：agentDir/`~` 判据的三份手抄改走 kit（wechat `expandHomeTilde` 删、
session-integrity `core-loader` 手抄 env（且不 trim）改 kit `agentDir`、handoff 入口在 `agentDirFromEnv()` 前的重复 trim 删）。
wechat 的 mailboxRoot 默认根一并改成同一条家目录口径（`HOME` trim 后优先、仍不跟 `PI_CODING_AGENT_DIR`）。

**复核请重跑（不看我这份数的结论）**：

- `bash .pi/plans/plugin-repair-r13/gate.sh` ⇒ 15 PASS（含新腿 `B1 静态` 与 `S3d`/`S3e`）；`B1` 自带阴性控制（临时副本塞回手抄 ⇒ rc=1）。
- `bash tools/verify.sh --tests` ⇒ 6 PASS；`release-face --tests` 13 包全对得上（handoff 123 / SI 44 已入 registry）。
- 三处行为级阴性控制（自行复现）：SI `node --test pi-session-integrity/test/reload-cache.test.mjs` 改回手抄 ⇒ 3 pass/1 fail；
  handoff `npm test -w pi-agent-handoff` ⇒ 121 pass/1 fail；wechat 把默认根改回 `os.homedir()` ⇒ `HOME` 两条断言红。
- 改判/阻塞：B2 log.mjs 轮转**不做**（契约出口零 kit）；B3 删 alias 阻塞到 2026-12-25（实测零命中）；B4 hub 侧仅一行文档已改。
- r13 的 P2 存量（供一并裁定）：P2-1/P2-3 已按「同 pid 只留最近一代」写进 kit README/注释；P2-2（`makeTool()`/`reg.tool` 仍假绿）已在
  `80129b0` 的非裸标识符分支修掉；P2-5 七个消费方已一并对齐 0.5.0；P2-4（升级后首次轮转会删 `audit.log.1`）与 P2-6（首轮 flake）本轮未复现、未处理。
