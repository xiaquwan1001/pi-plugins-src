# pi-auto 2.0 单元化整改 · REPORT

日期 2026-12-07 · 仓库 `~/pi-plugins` · 基线 `5548dd7`（pi-auto 1.0.0）· 计划见同目录 `PLAN.md`

## 0 结论（数字先）

| 指标 | 基线 1.0 | 2.0 | 证据 |
|---|---|---|---|
| `src/` + `extensions/` TS 行数 | 2422（17 文件） | **2213（17 文件）**，−209 行（−8.6%） | `git show HEAD:… \| wc -l` vs `wc -l` |
| 扩展入口 | 2（`pi-auto-session` / `pi-auto-jobs`） | **1**（`extensions/pi-auto.ts`） | `package.json` `pi.extensions` |
| 单元间反向 import | 3 处（session→jobs×2、jobs→core/mailbox） | **0**（机检） | `npm test` 结构用例 + contract C8 |
| 自唤醒通道 | 文件信箱 + pi-mailbox 4s 轮询 | `pi.sendUserMessage` 直投（50ms 合并） | `src/kit/wake.ts`；无 pi-mailbox 也能唤醒 |
| 信箱写方数 | 5（含 pi-auto） | **3**（pi-auto 退出） | `pi-mailbox/contract.md` §4 + contract C1/C7 |
| pi-auto 测试 | 33 | **40 全绿** | `npm test` |
| 跨仓 contract-check | **11 pass / 6 fail**（C6/C7/C8/C16/C17 指向 1.0 已删文件） | **17 pass / 0 fail** | `node pi-mailbox/bin/contract-check.mjs` |
| pi-mailbox 测试 | 45（含 pi-auto 写方对拍） | **45 全绿**（写方对拍 4→3） | `npm test -w pi-mailbox` |
| `npm run validate -w pi-auto` | 通过 | **通过**（test+import+pack dry，22 files） | 命令输出 |

## 1 四条要求的落地

### 1.1 复用 pi API

- **自唤醒**：`createWaker` 的发送端就是 `pi.sendUserMessage(text, {deliverAs})`（`extensions/pi-auto.ts`）。
  1.0 写 `inbox/<pid>/*.json` 等 pi-mailbox 轮询 —— 没装 pi-mailbox 时计时器/idle 唤醒会**静默丢失**，
  而 `package.json` 从未声明它。这条是 bug 修复，不只是重构。
- **交棒可用性**：`pi.getCommands()` 里有没有 `handoff-new`（不再正则扫 `settings.json` 文本）。
- 继续沿用：`ctx.getContextUsage()`、`ctx.isIdle()`、`ctx.sessionManager.getSessionId()`、
  `ctx.ui.setStatus/notify`、`pi.on(session_start/shutdown/turn_end/tool_execution_start/agent_before_settle/agent_settled)`。

### 1.2 自包含最小单元

```
kit/      纯 Node：paths / state 契约 / wake / duration
policy/   纯策略：交接线判据 + brief（无状态、不认识 pi）
units/    session（开关+idle+settle）/ timer / bg / night
contract.ts  稳定公共出口（测试与跨仓门只认这里）
```

- units 之间 **零 import**：session 需要的「等待件计数 / 收工清场 / `/handoff-new` 存在 / 底栏段」全部由入口注入 port；
  timer/bg 需要刷底栏时回调 `onChange`（入口给 `rt.paintStatus`）。
- 依赖方向**机检**两处：包内 `npm test` 的结构用例 + 跨仓 `contract-check` **C8**（CI 里也真跑）。
- 不拆成 3 个 npm 包：单包多单元已验证足够，拆包只会把发布面/CI 面 ×3（与 2026-12-06 评估结论一致）。

### 1.3 复用本地其它插件并做好桥

- **pi-mailbox**：跨进程投递仍归它（`mailbox-send`/微信网关/只读跟随）；pi-auto 2.0 **退出写方清单**
  （`contract.md` §0/§4、`pi-mailbox/README.md`、读方注释同步），`from:"pi-auto"` 的合并/去重/换会话扣件分支
  标注为**旧版 ≤1.x 兼容**（读侧代码保留，语义不再演进）。
- **pi-agent-handoff**：交棒判据改成命令表同源（`/handoff-new`），跨仓门 C14 仍从两侧源码抓命令名对拍。
- **contract-check**：把 1.0 删掉服务侧后遗留的 6 条陈旧检查修成真检查（C6 路径口径 / C7 不自写信箱 /
  C8 单元分层 / C17 无 tmux·守护进程残留），并删掉已无对象的 plan.json 两条。

### 1.4 不依赖 tmux

- `grep -rn tmux pi-auto/{src,extensions}` = 0（只在 README/CHANGELOG 的「不用 tmux」说明里出现）；
- 机检：包内结构用例 + `contract-check` C17（去注释后扫源码，CLI 入口若回流也判红）。

## 2 顺带修掉的语义 bug

| # | 1.0 现象 | 2.0 |
|---|---|---|
| 1 | `auto_switch({action:"handoff"})` 在真实会话里恒降级「这是手开会话」：`isBootSession()` 认 `PI_AUTO_SESSION_ID` 等，而 1.0 删启动器后无人设置（本会话 `env \| grep PI_` 实测无此名） | 删 `boot` 概念：显式 handoff 任何会话都允许；`PI_AUTO_HANDOFF=auto` 只看 `/handoff-new` 是否存在 |
| 2 | `PI_AUTO_HANDOFF=auto` 的「已装」判据是正则扫 settings.json 文本 | `pi.getCommands()` |
| 3 | 首装 `config.json` 只为写 `installedAt`（无人读）+ `defaultOn`（默认就是 true） | 删文件，`PI_AUTO_DEFAULT_ON=0` 关 |
| 4 | 死码：`continuationText` / `handoffContinuationText` / `resolveDir` / `slugFor`+`slug` / `isBootSession`；`renewBrief` 与 `mechanicalBrief` 各抄 40 行 git 采集 | 删除 / 合并为 `repoFacts()` |

## 3 验收命令与读数

```
cd pi-auto && npm run validate
  ℹ tests 40 / pass 40 / fail 0
  import smoke ok
  pi-auto-unattended-2.0.0.tgz  total files: 22

cd .. && npm test -w pi-mailbox
  ℹ tests 45 / pass 45 / fail 0

node pi-mailbox/bin/contract-check.mjs
  SUMMARY pass=17 fail=0

pi-plugins refresh && pi-plugins check
  wrote README.md / 无漂移

bash .pi/plans/monorepo-20261206/gate.sh
  SUMMARY pass=35 fail=4 skip=0
```

## 4 已知红项（非本批引入，已核）

- `A:files:pi-auto` / `A:blob:pi-auto`：monorepo 门拿「收敛快照（2026-12-06）」比 HEAD 文件清单，
  而 **1.0（5548dd7）已经删了服务侧**（`agent-wrapper.sh`/`ansi-strip`/`lib.sh`/`ARCHIVED.md`…）并改了
  `package.json`（`files`/`pi.extensions`/`bin`）。证据：`git ls-tree -r --name-only HEAD:pi-auto` 里没有这些文件；
  该门在基线 commit 上同样是红的。修法是归档新快照或把这些**故意删除**项加进 `DELIBERATELY_REMOVED`，
  属于 monorepo 门自己的维护，不在本批范围。
- `A:blob:pi-mailbox`：快照基线缺 `files` 里的 `"!bin/__pycache__"`（56f7f1f 发版时加的），同样与 HEAD 基线无关。
  （提交后复跑 `--fast`：27 pass / 3 fail / 1 skip，三条 fail 全是上述快照陈旧项；`D:clean` 已转绿。）

## 5 未做 / 可继续

- 不拆 npm 包（理由见 PLAN §6）。
- `bg/<pid>.json` 的孤儿（进程被杀）仍不会自动清（1.0 同）；要清就在 `session_start` 加一个和
  `pruneDeadTimerFiles` 同式的清理，~15 行。
- idle/错误轻推仍只在内存（不落盘）：这是「只属于当前会话实例」的语义，落盘反而要在每次
  `session_start` 对账；现状保留。
- 下一步若真要再瘦：`units/timer/index.ts`（304 行）里的工具 schema 文案可拆 `text.ts`，收益是文件长度不是架构。
