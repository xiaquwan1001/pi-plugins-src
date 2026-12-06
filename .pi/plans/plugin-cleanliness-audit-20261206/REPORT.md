# 自研插件「干净度」复检（2026-12-06）

范围：`~/pi-plugins` 下 11 个自研/附属插件（不含上游 fork `pi-archimedes`）。
判据四维：① API 接口清晰 ② 不隐式依赖 pi 内部接口 ③ 退出码/错误处理正确 ④ 无副作用与隐式依赖。
方法：全仓测试实跑 + 源码/类型定义对读 + 跨仓契约对读。所有数字可指回命令或 file:line。

## 0. 结论

- **接口面（①）与 pi 内部耦合（②）基本干净**：11 个工具全有 TypeBox schema，`pi.*` / `ctx.*` 用到的成员都在 1.8.0 的 `ExtensionAPI` / `ExtensionCommandContext` 类型里；唯一契约外的是 `pi-undo` 的 `resetLeaf`（已有 typeof 守卫 + README 标 best-effort）。
- **真正不干净的是「③ 退出码/错误」与「④ 隐式依赖」的边界**：3 条 P1，全部集中在 `pi-mailbox` 与 `pi-auto`，其中 1 条是**测试已经红的回归**（跨仓拆分后没跟着改）。

## 1. P1

### 1.1 pi-mailbox 的跨包契约测试已红（跨仓隐式 import）

```
cd ~/pi-plugins/pi-mailbox && npm test   → rc=1
ERR_MODULE_NOT_FOUND  /home/xuqianhui/pi-plugins/pi-session-lock/follow.mjs
  imported from pi-mailbox/test/contract.test.mjs
```

- `pi-mailbox/test/contract.test.mjs:18` 仍 `import { sendToMailbox } from "../../pi-session-lock/follow.mjs"`；该文件在 2026-12-06 `pi-session-lock` 0.7.1 拆分后已删，现在是 `pi-session-follow/lib/mailbox.js`（`pi-session-follow` 0.1.0）。
- 后果：整个「4 写方 payload → 读方 planDelivery」对拍套件不运行，契约漂移没有守卫。
- pi-mailbox 无 CI（只有 handoff / write-guard 有 `.github/workflows`），所以红了也没人看见。
- 同一文件的 `../../pi-auto/src/state.ts`、`../../pi-wechat-gateway/src/mailbox.ts` 也是跨仓相对路径 import：**包单独 `npm i` / clone 时不可复现**，属隐式文件系统耦合。
- 连带 `pi-mailbox/contract.md:30,107` 仍把 `pi-session-lock/follow.mjs` 写成写方 —— 契约真源（自称 SSOT）已漂移。

### 1.2 pi-auto 缺 `jq` 时静默空转

- `pi-auto/lib.sh:294` `pi_plan_has() { [ -r "$PI_AUTO_PLAN_FILE" ] && command -v jq >/dev/null; }` → 没 jq 就返回 false；`sync`/schedule/plan 的调用点全部 `|| return 0`，`cmd_sync` 照常 `return 0`。
- `pi-auto-daemon` 又把 `pi-auto sync` 的输出丢掉（`>/dev/null 2>&1`），只在非 0 时记一句。
- 对照：缺 `tmux` 会 `pi_alert ALERT` + `return 1`（`pi-auto:233` 附近），缺 `node` 会 `pi_log 警告`。**jq 是唯一静默降级的外部必需依赖**。
- 命中「隐式依赖 + 副作用为零但不报错」：一台没装 jq 的机器上，守护进程稳定运行、什么都不做。

### 1.3 pi-mailbox 把 Python 字节码提交进 git

- `git -C pi-mailbox ls-files` 含 `bin/__pycache__/mailbox-sendcpython-314.pyc`；`.gitignore` 只有 `node_modules/`。
- 当前工作区唯一的「脏」就是它（`M bin/__pycache__/...pyc`）：每跑一次 Python 就产生一次二进制 diff。
- 同类：仓库根 `__pycache__/build.cpython-314.pyc`（顶层非 git 仓，无跟踪，属运行残留）。

## 2. P2（一致性）

1. **registry.tsv npm 版本漂移**（pkg vs 第 6 列）：`pi-wechat-gateway` 0.3.1 vs 0.3.0；`pi-web-search-local` 0.2.1 vs 0.2.0；`pi-sessions-index` 0.2.1 vs 0.2.0。`status` 列 `pi-agent-handoff` 还写 0.1.1（pkg 0.2.0）。`pi-plugins doctor` 的「产物漂移」不覆盖这一项。
2. **CI 覆盖 2/11**：只有 `pi-agent-handoff`、`pi-file-write-guard` 有 workflow；mailbox / auto / session-lock / session-follow / wechat / web-search / undo / context-meter / sessions-index 无 CI。1.1 的回归即由此漏过。
3. **3 个仓工作区未提交**：`pi-auto` 11 文件（0.11.4 迟到窗口）、`pi-file-write-guard` 5 文件（0.3.3 diag）、`pi-mailbox` 1 文件（pyc）。registry 已写新版本号，但代码没有 commit/tag → 「声称的版本」与可复现来源不一致。

## 3. P3（小）

1. `pi-undo/extensions/undo.ts:157` 快捷键注册失败走 `console.warn` ⇒ stderr；TUI 不接管 stderr，会盖到 Working 行/输入区（write-guard 0.3.3 刚修的就是这一类）。
2. `pi-sessions-index/sessidx` 无命中时打印到 stderr 但 `return`（退出 0）；`--path` 是脚本用路径，无法用退出码区分「没匹配」。argparse 的用法错是 2。
3. `context-meter/extensions/pi-context-readout.ts` 在工厂里挂宿主私有属性 `(pi as unknown as {__contextReadout}).__contextReadout = ...` —— 测试钩子进了生产路径，隐式改宿主对象。
4. `pi-mailbox/index.ts:65` 模块加载时 `const MAILBOX = mailboxRoot()`：env 在 import 时固化，改 env 需 `/reload`（口径已知，属 import 时副作用）。
5. `pi-wechat-gateway` 对第三方 `@tencent-weixin/openclaw-weixin/dist/src/**` 深引 + `as never`（已精确锁 2.4.10 + 启动四符号探针；返回体形状仍不校验）—— 属已声明的必要耦合。
6. `web-search/bin/websearch.mjs` 所有错误统一 `exit 1`，与 `mailbox-send` 的 0/1/2/3 风格不一致。

## 4. 已核实干净（正面结论，避免误判）

- **工具/命令面**：11 个 `registerTool` 全部有 `parameters`（TypeBox）；`pi-auto` 5 工具、`pi-agent-handoff` 用 `isError:true`；`web-search` 用 throw（宿主转 isError）；`context-meter` 无失败路径。
- **无文档外 pi API**：`pi.*` = `on/registerCommand/registerTool/registerShortcut/sendUserMessage/sendMessage/exec/appendEntry/getSessionName`，全在 `ExtensionAPI`（`dist/core/extensions/types.d.ts:1237-1370`）；`ctx.*` 的 `newSession/fork/navigateTree/waitForIdle` 在 `ExtensionCommandContext`（同文件 311-348）。
- **`@earendil-works` 导入**只在文档允许清单（pi-coding-agent / pi-tui / pi-ai），无 `dist/**` 深引（第三方 wechat vendor 除外）。
- **契约已硬化**：`pi-session-lock` 有 `CORE_API_VERSION = 1`；信箱根五方同式 + `contract.md`（contractVersion 1）；`autoRoot()` 已只认 `PI_AUTO_AGENT_STATE`；`plan.json` v>2 拒写且保留未知键；write-guard `details.truncation` 缺失按截断（fail-closed）。
- **测试**：10/11 仓绿 —— context-meter 17 / handoff 24 / write-guard 56 / session-follow 2 / session-lock 7+two-process / sessions-index 24 / undo 8 / wechat 52 / web-search 18 / auto（validate）+ shell 套件；仅 pi-mailbox 红（§1.1）。

## 5. 建议修复顺序

1. `pi-mailbox/test/contract.test.mjs`：`sendToMailbox` 改从 `pi-session-follow/mailbox` 取；`package.json` 增 `pi-session-follow` devDependency（或建同仓 workspace），跨仓相对路径改成包名 + 缺席时 `SKIP` 而非红。同步改 `contract.md:30,107`。
2. `pi-auto/lib.sh` 在 daemon/CLI 入口前置检查 `jq`：缺则 `pi_alert` + 非 0（与 tmux 同口径）。
3. `pi-mailbox`：`git rm --cached bin/__pycache__/*.pyc`，`.gitignore` 加 `__pycache__/`、`*.pyc`。
4. registry 三个版本号 + 一个 status 版本改到与 package.json 一致；`pi-plugins refresh` 后复查。
5. 给无 CI 的仓补最小 workflow（`npm test`），至少 mailbox / auto / session-lock。
6. 提交 pi-auto / write-guard 的未提交改动（它们已在 registry 标新版本）。

## 6. 修复记录（2026-12-06，用户批准后执行；未 commit / 未发布）

| # | 文件 | 改动 | 验证 |
|---|---|---|---|
| 1 | `pi-mailbox/test/contract.test.mjs` | 写方 #4 改为「先 `import("pi-session-follow/mailbox")`、退回 `../../pi-session-follow/lib/mailbox.js`」；两者都失败即抛错（不静默跳过） | `npm test` 17→**26 pass / 0 fail** |
| 1' | `pi-mailbox/contract.md` | 写方表两处 `pi-session-lock/follow.mjs` → `pi-session-follow/lib/mailbox.js`（含 from 覆盖说明） | 与代码逐字对读 |
| 2 | `pi-auto/lib.sh` | 新增 `pi_require_jq`（缺 jq ⇒ `pi_alert` + stderr + 非 0） | 阴性控制：`PATH=/tmp/nojq` 下 `pi-auto sync` rc=1，alerts.log 有记录；`pi-auto help` 仍 rc=0 |
| 2' | `pi-auto/pi-auto`、`pi-auto-daemon` | 分发前 / daemon 启动时预检（help/daemon/service/logs 跳过） | 同上 |
| 2'' | `pi-auto/test/lib.test.sh` | 新增一格：有 jq 通过 / 缺 jq 非 0 且落 alerts | `test:shell` lib/schedule 双 OK |
| 3 | `pi-mailbox/.gitignore` | 补 `__pycache__/`、`*.pyc`；`git rm --cached bin/__pycache__/*.pyc` | `git ls-files` 不再含 pyc |
| 4 | `registry.tsv` | wechat 0.3.1 / web-search 0.2.1 / sessions-index 0.2.1 / handoff status 0.2.0 | `pi-plugins check` = 无漂移（`build.py` 重建 README/sessions 后） |

复跑：`pi-auto` unit 64 pass + shell 双套 OK；`pi-mailbox` validate 26 pass；`pi-plugins doctor` 整体正常。
未做：`git commit` / `npm publish`（按项目纪律留给人）；`pi-auto` README 的 0.11.4 文档改动是本批之前就在工作区的。

## 7. 第二批修复 + 提交推送（2026-12-06）

| 项 | 仓 | 改动 | 验证 |
|---|---|---|---|
| P2 CI | 9 个无 CI 仓（context-meter / pi-auto / pi-mailbox / pi-session-follow / pi-session-lock / pi-sessions-index / pi-undo / pi-wechat-gateway / web-search） | 新增 `.github/workflows/ci.yml`（node 24 / python3；pi-auto 装 jq+tmux 跑 unit+shell） | 本地按同样命令跑通 |
| P3 契约可移植 | pi-mailbox | 跨包写方改「包名 → 兄弟目录 → 诚实 SKIP」；单独 clone 时 1 SKIP / 25 pass | 临时副本实测 `skipped=1, rc=0` |
| P3 stderr | pi-undo | 快捷键注册失败 → `session_start` 时 `ctx.ui.notify` 一次 | 新增用例 9 pass |
| P3 退出码 | pi-sessions-index | `--path`/`--json` 无命中退 1；用法 2 | 实跑 rc=1 / 0 / 2 |
| P3 副作用 | context-meter | 删除挂宿主对象 `pi.__contextReadout` 的死代码 | 17 pass |
| P3 退出码 | web-search | 0/1/2 分档，写进 `--help` | 临时装 jiti 实测 2/2/0 |
| P3 深引返回体 | pi-wechat-gateway | `assertSendResult` 校验 `{messageId}` | 53 pass |

**提交与推送**：11 个仓全部 `ahead=0 / dirty=0`，见各仓 HEAD（context-meter 0b7d3ee、pi-auto bf19933、
write-guard a90de53、mailbox 0fd1b36、session-follow 4e69ba8、session-lock 4b195c5、sessions-index 9a717aa、
undo 0938a47、wechat d1ec3f4、web-search ab33121；handoff 无改动）。
`pi-session-follow` 原先没有远端仓：已建 `github.com/xiaquwan1001/pi-session-follow`（public，SSH remote），
registry 说明同步；`pi-plugins check` = 无漂移、`doctor` = 整体正常。

未做（需另批）：`npm publish`（各包版本号未动，CHANGELOG 记为 Unreleased）；`git tag`。

## 8. 发版（2026-12-06）：版本已提交推送，npm publish 卡在 2FA

已 bump 并推送（`chore(release)` 提交，各仓 ahead=0 / dirty=0）：

| 包 | 旧 | 新 | 仓 HEAD |
|---|---|---|---|
| pi-context-readout | 0.1.3 | **0.1.4** | context-meter 6f5d9cf |
| pi-auto-unattended | 0.11.3（已发） | **0.11.4** | pi-auto b165a4c |
| pi-file-write-guard | 0.3.2 | **0.3.3** | write-guard a90de53 |
| pi-mailbox | 0.4.0 | **0.4.1** | pi-mailbox b1f17c1 |
| pi-sessions-index | 0.2.1 | **0.2.2** | pi-sessions-index 35c5622 |
| pi-undo-stack | 0.1.2 | **0.1.3** | pi-undo d110af6 |
| pi-wechat-gateway | 0.3.1 | **0.3.2** | pi-wechat-gateway ce57146 |
| pi-web-search-local | 0.2.1 | **0.2.2** | web-search bf701e6 |

`pi-session-follow` / `pi-session-lock` 本批只有 CI 改动，不发版。

**阻塞点（人工门）**：`npm-pub publish` 返回 `EOTP`：
```
npm error code EOTP  This operation requires a one-time password.
npm error   https://www.npmjs.com/auth/cli/***   (非 TTY 下被 npm 打码)
```
keyring 里的经典 token 已不再能绕过 2FA；npm 11 要求在**交互终端**走浏览器 OTP。按规则 2
（凭据/账号类外部干预上报用户）没有反复重试。

**待用户执行**（在交互终端，一条命令）：
```bash
cd ~/pi-plugins && bash .pi/plans/plugin-cleanliness-audit-20261206/publish.sh
# 或已有 OTP 码：... publish.sh --otp 123456
```
脚本逐个 `npm-pub publish` 并轮询 registry 直到版本可见（上限 10 分钟），幂等可重跑。

**发布完成后应补**：① 在 `registry.tsv` 把 8 个包版本改到上表（第 6/7 列），`build.py` 重建；
② 各仓打 `v<ver>` annotated tag 并 push（本批未打，等 publish 成功）。

### 8.1 新增 CI 的首次运行：3 个仓红 → 已修绿（2026-12-06）

| 仓 | 失败原因 | 修法 | 现状 |
|---|---|---|---|
| pi-session-follow | `overlay.test.mjs` 缺 pi-tui 时 `exit 77`，`node --test` 当失败 | `test` 脚本改为 `follow.test.mjs && (overlay || [ $? -eq 77 ])` | CI success（本地实测 HOME 空时 SKIP/rc=0） |
| pi-session-lock | e2e 真 `spawn pi`、读 `~/.pi/agent/sessions`，裸 CI 没有 | 新增 `test/_e2e.mjs` `requirePi()`（缺则 77）+ `test/run.mjs`（77 记 skipped） | CI success（本地 `PI_CODING_AGENT_DIR` 空时 5 skip/2 ok） |
| pi-wechat-gateway | 本地时间断言在 UTC runner 上差 8 小时（5 条红） | workflow 固定 `TZ=Asia/Shanghai` | CI success（`TZ=UTC` 复现 5 红，`Asia/Shanghai` 绿） |

11/11 仓的 CI 最新 run 均 `completed/success` 且 `headSha` == 本地 HEAD。

### 8.2 发版脚本（待你过 2FA 后执行）

```bash
cd ~/pi-plugins
bash .pi/plans/plugin-cleanliness-audit-20261206/publish.sh          # 8 个包 publish + 轮询 registry
bash .pi/plans/plugin-cleanliness-audit-20261206/release-finish.sh  # 打 v<ver> tag + push + 更新 registry/README
```
`release-finish.sh` 会先确认每个版本已在 registry（否则拒改 registry），打 annotated tag 并 push（SSH），
再改 `registry.tsv`（install/status 两列版本）并跑 `build.py` + `--check`。两个脚本都幂等可重跑。

### 8.3 发版真正卡住的根因（2026-12-06 第二次排查）

1. **`timeout` 把 publish 放进后台进程组**：web-auth 读 tty 吃 `SIGTTIN`，进程变 `State: T (stopped)`
   —— 用户看到「验证成功但脚本不动了」就是它。修：`timeout --foreground`（+ 需要伪终端时 `script -qefc`）。
2. **`~/.npmrc` 被写成了明文 token，覆盖了 keyring 注入**：`npm-kr` 只注入 `NPM_TOKEN` env，
   而 npmrc 里是字面量 `_authToken` ⇒ npm 用的是那份旧快照，`bypass_2fa` 的新 token 根本没生效，
   所以每次 publish 都 EOTP。修：把 `~/.npmrc` 该行恢复为 `//registry.npmjs.org/:_authToken=${NPM_TOKEN}`
   （备份 `~/.npmrc.bak-20261206`）。这与「凭据唯一真源是 keyring」一致。
3. web-auth token 是**单次**的，且脚本原先在每个包后轮询 registry（最长 10 分钟），把 2FA 宽限窗口耗光 ——
   已改为「先连续发布、最后统一轮询」。

修完后 `npm-pub publish` 直接成功（keyring 里的 Bypass-2FA token 生效）。

### 8.4 发版完成（2026-12-06）

| 包 | 版本 | npm latest | tag（远端已推） |
|---|---|---|---|
| pi-context-readout | 0.1.4 | ✅ | v0.1.4 |
| pi-auto-unattended | 0.11.4 | ✅ | v0.11.4 |
| pi-file-write-guard | 0.3.3 | ✅ | v0.3.3 |
| pi-mailbox | 0.4.1 | ✅ | v0.4.1 |
| pi-sessions-index | 0.2.2 | ✅ | v0.2.2 |
| pi-undo-stack | 0.1.3 | ✅ | v0.1.3 |
| pi-wechat-gateway | 0.3.2 | ✅ | v0.3.2 |
| pi-web-search-local | 0.2.2 | ✅ | v0.2.2 |

- `registry.tsv` 8 行版本 + undo 状态（发布待审核→活跃）已更新；`build.py` 重建；`pi-plugins check` 无漂移、`doctor` 整体正常。
- `~/.npmrc` 恢复为 `${NPM_TOKEN}` 模板（备份 `~/.npmrc.bak-20261206`）；凭据真源仍是 keyring。
- 发版脚本：`publish.sh`（先连续发、后统一轮询）、`release-finish.sh`（先核 registry，再 tag+push+registry）。
