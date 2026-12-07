# 自研插件审计 · 2026-12-07（第 5 轮：接口 / 依赖 / 职责边界）

范围：`~/pi-plugins` 9 个自研包（`pi-agent-handoff`、`context-meter`、`pi-file-write-guard`、
`pi-session-lock`、`pi-session-follow`、`pi-mailbox`、`pi-auto`、`web-search`、`pi-wechat-gateway`）。
判据即本轮要求的 7 条：① API 清晰 ② 无隐式依赖 ③ 外部依赖按 npm/pi 声明 ④ 不重复造轮子（复用 pi 原生 + 相邻插件）
⑤ 能进 pi 的不上 systemd、systemd 首装要有新手引导 ⑥ 错误处理 / 无未声明副作用 / 运行结果干净 ⑦ 职责与声称意图一致。

## 0. 基线（可复核）

| 项 | 结果 | 命令 |
|---|---|---|
| 代码量 | 9 包 **13,288 行**（TS/JS/mjs，不含 test） | `find … \| xargs wc -l` |
| 测试 | **340+ 例全绿**：handoff 42 / context 17 / guard 68(vitest) / lock 7 / follow 2 套 / mailbox 45 / auto 40 / web 35 / wechat 86（+1 skip） | `npm test -w <pkg>`、`npm run check -w pi-file-write-guard` |
| 契约门 | `node pi-mailbox/bin/contract-check.mjs` → **pass=17 fail=0** | 同左 |
| monorepo 门 | **pass=36 fail=3**（全部是陈旧基线，见 §1.3） | `bash .pi/plans/monorepo-20261206/gate.sh` |
| 工作区/发布面 | 9/9 干净，9/9 `npm pack --dry-run` 通过 | `git status --porcelain`、gate B:pack |

**已核实干净（防误判）**：扩展入口零 `console.*`（诊断走 `ui.notify` 或日志文件）；无 `shell:true`/字符串拼命令；
hook 内的异常都吞掉并落日志；pi 原生 API 用得对（`ctx.getContextUsage`、`pi.sendUserMessage`、
`ctx.sessionManager.getBranch`、`pi.exec`、`pi.getCommands`）；除 wechat 的 systemd 单元外无硬编码家目录路径。

---

## 1. P1（先修）

### 1.1 wechat 网关的 systemd 安装面不可移植，首装教程缺关键一步

- `src/main.ts:145-160` 的 `install()` 是 `copyFileSync(systemd/pi-wechat-gateway.service)`，**不做任何模板替换**；
  而单元里写死了本机路径与代理：
  - `WorkingDirectory=%h/pi-plugins/pi-wechat-gateway`（`systemd/…service:13`）
  - `ExecStart=%h/.local/share/pi-node/current/bin/node %h/pi-plugins/pi-wechat-gateway/src/main.ts run`（`:14`）
  - `Environment=http_proxy=http://127.0.0.1:7890`、`no_proxy=…,ustc.edu.cn,edu.cn`（`:20-22`）
- README 主推 `npm i -g pi-wechat-gateway` → `install`；这条路径装出来的单元在**任何别的机器**上都指向不存在的
  `~/pi-plugins/...`（并且把用户自己的代理/学校域名策略打进了一个公开发布的包）。
- 首装引导也缺一步：`systemd --user` 没有 `loginctl enable-linger <user>` 时，退出登录即停，而网关是「单通道」，
  停 = 全仓收不到消息；`install` 打印的 next-step（`main.ts:158-160`）没有这句，README 也没有。
- 修法：`install` 按运行态生成单元（`process.execPath`、`fileURLToPath(new URL("..", import.meta.url))`、
  `EnvironmentFile=%h/.config/pi-wechat-gateway.env` 放代理），装完自检「ExecStart 的脚本存在」；
  打印 login → install → start 三步 + linger 提示。验收：单测用假 `$HOME` 跑 install，断言 ExecStart 指向的
  文件存在、且单元里不含 `pi-plugins`/`7890` 字面量。

### 1.2 handoff 对 pi-subagents 的桥是「Python 脚本改别人的 dist」

- `bin/pi-agent-handoff-patch` 首行 `#!/usr/bin/env python3`，作用是就地 patch 已安装的 `pi-subagents` bundle
  （`files` 把它发布出去，`validate` 也依赖它）。
- 后果：包只声明 `engines.node`，却隐含 **python3**；无 Python / Windows 用户装上即残；`pi install` 覆盖
  node_modules 后补丁失效，扩展每次 session_start 还要告警提醒重打；`process.env.PI_SUBAGENTS_SWITCH_*`
  是改别人的私契约（`extensions/pi-agent-handoff.ts:190-209`）。
- 这条是 ①③⑥⑦ 同时命中：越界改别的包、隐式外部依赖、副作用跨进程。
- 修法（按优先级）：改写成 Node 脚本（零新增依赖、跨平台）并把「补丁不是必须路径」做成默认（仅 TUI 无人值守
  需要时提示一次）；上游 PR 合入后删掉整条桥。验收：`npm run validate` 在 PATH 里没有 python3 时也全绿。

### 1.3 验收门陈旧红、且不在 CI 里跑

- `bash .pi/plans/monorepo-20261206/gate.sh` 当前 **3 条 FAIL**：
  - `A:files:pi-auto`：pi-auto 1.0/2.0 故意删除的服务侧文件（`agent-wrapper.sh`/`lib.sh`/`ansi-strip`/…）仍按旧快照判丢失；
  - `A:blob:pi-auto`：`files`/`bin`/`repository` 等字段的 2.0 变更；
  - `A:blob:pi-mailbox`：`files` 新增 `"!bin/__pycache__"`。
- `pi-auto-units-20261207/REPORT.md` §4 已承认这三条并写了修法（归档新快照或加 `DELIBERATELY_REMOVED`），
  但没做；`.github/workflows/ci.yml` 也只跑 per-package 测试 + contract gate，不跑 monorepo 门。
- 修法：把三项加入 `DELIBERATELY_REMOVED`（并在脚本注释里写理由），CI 增加一步 `gate.sh --fast`；
  验收：干净工作树上 rc=0，故意删一个快照文件 rc=1。

### 1.4 1.0→2.0 升级的运行面残留（环境门，需你确认后清）

- `~/.config/systemd/user/pi-auto.service` 仍是 **old 服务单元**（`ExecStart=…/pi-auto/pi-auto-daemon`），
  目标二进制已随 1.0 删除；当前 `disabled/inactive`，但只要有人 `start` 就 failed。
- `~/.pi/boot-agents` 软链仍指向精简后的 `pi-plugins/pi-auto`，`memory/topics-boot-agents.md` 里 14 处
  `nudge.sh/lib.sh/agent-wrapper` 已是历史（文件头有 banner，但入口路径仍会被旧脚本/旧文档引用）。
- 一个 tmux 会话（`pi-auto-y700-elden`，pid 3325077，**1.x 启动**）仍用已删除的 `agent-wrapper.sh` 启动，
  其 prompt 还在教 agent 调 `auto_schedule`——2.0 已无此工具。
- 本会话进程 09:41 启动，内存里加载的仍是 pre-1.0 pi-auto（工具列表里还有 `auto_schedule`/`auto_today`），
  这两个工具现在**没有任何消费者**（写 plan.json 没人读）。要改语义必须 `/reload` 或新会话。
- 修法：`systemctl --user disable --now pi-auto.service` + 删单元（或改成「已退役」注释单元）→ `daemon-reload`；
  清理/保留 `boot-agents` 软链到文档里说明；给仍跑的 tmux 会话发一条「2.0 语义变了，别再 auto_schedule」的
  mailbox 消息，然后择机重启它。

---

## 2. P2（接口 / 依赖 / 职责）

| # | 位置 | 问题（对应判据） | 修法 |
|---|---|---|---|
| 2.1 | `web-search/index.ts`、`tools.ts` 等 10 处 `./x.js`；`bin/jiti.mjs`；`test/ts-resolve.mjs` | 内部 import 写 `.js`、文件其实是 `.ts`，只能靠 pi 的 jiti loader 解析；单测要自带 resolve 钩子、MCP bin 要 `jiti` 硬依赖并「回退到 pi 安装树」（②③） | 全部改成显式 `.ts`（Node 22.19 类型剥离 + pi jiti 都认），删 `jiti`、`bin/jiti.mjs`、`test/ts-resolve.mjs`；验收：`node --import ./noop --test` 无钩子全绿、`npm ls jiti` 为空 |
| 2.2 | `pi-mailbox/index.ts`（无 `exports`）、`pi-session-follow/lib/mailbox.js`、`pi-session-lock/core.mjs:53`、`pi-wechat-gateway/src/config.ts`、`bin/mailbox-send`（Python） | 信箱根/原子写 **5 份实现**；pi-mailbox 没有 `exports`，邻居只能抄（①④） | pi-mailbox 加 `exports: {".":"./index.ts","./contract":"./src/contract.ts"}`，导出 `mailboxRoot/writeMessage/atomicWriteJson/logRotate`；follow/lock/wechat 改成 import 它；contract-check 保留行为对拍 |
| 2.3 | `pi-wechat-gateway/src/mcp.ts:31`、`web-search/mcp-server.mjs:23` | 两个 stdio MCP server 各自抄了一份 pi-mcp 的 `SUPPORTED_PROTOCOL_VERSIONS`，无漂移门；pi 升级协议版本时静默握手失败（②④） | 抽 ~60 行共享 helper（或 contract-check 新增：`import {SUPPORTED_PROTOCOL_VERSIONS} from "@earendil-works/pi-mcp"` 与本仓常量逐字对拍，故意改一位应红） |
| 2.4 | `pi-mailbox/index.ts`（780 行） | 名册/投递/合并/GC/日志/扩展入口挤在一个文件；`const MAILBOX = mailboxRoot()`（`:66`）在 import 时固化 env（①⑥） | 拆 `paths.ts`/`presence.ts`/`delivery.ts`/`gc.ts`/扩展入口；常量改函数（`inboxDir()`），调用点现取；补一条「import 后改 `PI_MAILBOX_DIR` 生效」用例 |
| 2.5 | `pi-session-lock`（README「本包**只做锁**」） | 却含 `lib/fork.mjs`（fork+重放，`/session-lock-fork`）与 `detectPaseo/paseoManaged`（`core.mjs:135-143`）；853 行扩展混锁 / 冲突 UX / follow 派发 / fork 派发（⑦） | fork+重放移出（回 `pi-session-follow` 或新包）；paseo 抽成显式 `integrations/`；扩展只留「认领-释放-冲突弹窗-转交」 |
| 2.6 | `web-search/config.ts:128,175` | keyring 用 **同步** `execFileSync`（5s）/`spawnSync` 在扩展事件循环里；miss 缓存只减少次数，首次锁 keyring 仍卡住 TUI（⑥） | 改 `pi.exec` 异步或把 lookup 超时降到 ~800ms，并在 tool 里并发解析；验收：假 keyring 挂起时 TUI 不卡 |
| 2.7 | `context-meter/extensions/pi-context-readout.ts:29,108` | npm 包面向所有用户的正文写死本机 `AGENTS.md`「规则 23」（⑦） | 文案中性化（「<=40% 余量充足…」）+ `PI_CONTEXT_METER_ADVICE` 可选覆盖 |
| 2.8 | 6 个包无 `exports`；8/9 `repository` 仍指旧独立仓、5 个是 `ssh://` 形式、全部缺 `repository.directory`（③①） | 内部文件即公开 API；npm 页面源码/issue 链接指向已收敛的旧仓且 ssh 链浏览器打不开 | 补 `exports`；`repository.url` 统一 `https://github.com/xiaquwan1001/pi-plugins` + `directory: "<pkg>"`（pi-auto 已这么写，照抄）；`bugs/homepage` 同步 |
| 2.9 | `pi-mailbox/bin/mailbox-send:1` | `bin` 是 Python，包只声明 `engines.node`，README 未提 python3（③⑥） | 改 Node 实现（或至少在 README/`engines`/`os` 显式声明并用 `npm pack` 用例覆盖） |
| 2.10 | 退出码 | 三套：mailbox-send 0/1/2/3、web-search 0/1/2、wechat 0/1/2/3/4/78（①） | 统一 0 成功 / 2 用法 / 3 前置不满足 / 4 环境不可用 / 78 配置错 |
| 2.11 | 测试/类型 | 2 套框架（node:test 8 包 + vitest 1 包）；**只有** write-guard 有 `tsc --noEmit`，其余 8 包类型只靠 import 冒烟（⑥） | 统一 node:test；加根 `tsconfig.json`（project references）与 `npm run typecheck`，CI 增一步 |

---

## 3. P3（清理 / 小事）

1. `pi-auto` 的 `bg/<pid>.json` 孤儿（进程被杀）永不自动清（`pi-auto-units-20261207/REPORT.md` §5 已记，约 15 行：`session_start` 加 `pruneDeadBgFiles`）。
2. `pi-mailbox/index.ts:317` 日志轮转 `stat→rename` 非原子，多进程同写会覆盖 `.1`；改成 `rename(file, file + "." + pid)` 再清理。
3. `pi-auto` 的 `audit.log`（`src/kit/paths.ts:65-68`）**无轮转**（现 16 KB）；mailbox 已有 2 MB 轮转，抽同一 helper。
4. `pi-file-write-guard/src/config.ts:20-30` 仍保留 `mode`/`requireRead`/`checkStaleness` 三个 legacy 别名（双入口语义）；加 deprecation 注释并计划 0.4 删除。
5. 工作区残留：`pi-file-write-guard/node_modules`（24 KB，workspace 里应删）、`pi-mailbox/bin/__pycache__`（已被 `files` 负向排除，但 `bin` 里留 pyc 说明 Python 工具链仍在）。
6. `pi-session-follow/bin/pi-session-follow` 直接 `exec pi …`（依赖 PATH 里的 pi，未在 README 声明）；一行文档即可。

---

## 4. 建议执行顺序

| 批 | 内容 | 验收（机检） |
|---|---|---|
| A（环境与门禁，不动产品语义） | §1.3 门基线 + CI、§1.4 清 stale unit/软链、§3.5 清理 | `gate.sh` rc=0；`systemctl --user list-units \| grep pi-auto` 为空；`git status` 干净 |
| B（安全边界与可移植） | §1.1 wechat 单元模板化 + linger 引导、§1.2 patch 改 Node | `install` 在假 `$HOME` 下产出可执行单元；无 python3 的 PATH 上 `validate` 绿 |
| C（依赖与接口） | §2.1 web-search `.ts` specifier、§2.2 exports+共享契约、§2.3 MCP 版本对拍、§2.8 元数据 | `npm ls jiti` 为空；contract-check 20+ PASS；故意改协议版本应红 |
| D（职责拆分，改动最大） | §2.4 mailbox 拆文件、§2.5 lock 去 fork/paseo、§2.11 类型门 | 测试全绿 + `tsc --noEmit` 全绿；包行数/文件数前后对比 |

> 本轮只审计，未改产品代码、未提交。§1.4 的清理属环境动作（systemd/ tmux），需你确认后执行。

---

## 8. 追加发现（2026-12-07 整改过程中，用户报告的线上错误）

**`sendUserMessage` 缺 `deliverAs` ⇒ streaming 时抛 “Agent is already processing…”（P1）**

- pi 的 `AgentSession.prompt()` 在 streaming 时必须有 `streamingBehavior`；扩展面 `pi.sendUserMessage(text, { deliverAs })`
  是它的封装，`deliverAs` **缺省不会兜底**。
- 实踩点（本仓，均可复核）：
  - `pi-auto/src/kit/wake.ts`：没有 `deliverAs` 的 timer/bg/idle/night 唤醒发 `send(text, {})` ⇒ 长回合里到点必抛，
    且被 catch 成 `audit wake-failed` —— **唤醒静默丢失**（比报错更糟）；
  - `pi-auto/src/units/session/settle.ts`、`pi-agent-handoff` 的 `/handoff-new` 派发与 replacement kickoff；
  - `pi-session-lock` 的 3 处 `flushQueued` 裸调用 + `/session-lock-fork` 派发。
- 修复：所有调用改带 `deliverAs`（用户输入重放/工具唤醒 = `steer`，等收尾 = `followUp`）；`mergeWakes` 单条也强制 `steer`；
  `wake.ts` 加「stub 在缺 deliverAs 时抛错」的回归用例；`gate.sh` 新增 **S9** 静态检查（源码里裸 `sendUserMessage(` 判红）。
- y700 那个仍在跑的 1.x 会话是同类调用（旧代码在内存里），修法是重启该会话加载修好的版本，不是改已删除的旧代码。
