# GATE-V2-GAPS — 把 gate A/B/C 手工套到「随包发布的 docs / skills / README*.md」

批次：2026-12-12-closeout2 lane C2（**只读**，未修改任何包内文件）。
依据：`../2026-12-12-npm-selfdesc/POLICY.md`（判据口径）、`../2026-12-12-npm-selfdesc/gate.sh`（现门禁只看 `README.md`）、
`../2026-12-12-npm-selfdesc/CLOSEOUT.md` §5.3（「若要扩到 docs/skills，另立批次」——本文件就是那个批次）。

## 0. 复核面（先纠正任务前提）

按 13 包 `package.json` 的 `files` ∩ 实际磁盘，随包发布的非主 README 的 `.md` **只有 8 个文件**：

| 包 | 随包 .md（除主 `README.md`） | 说明 |
|---|---|---|
| pi-auto | `docs/error-nudge-scope.md`、`docs/schedules.md` | |
| pi-reload-queue | `docs/verification.md`（另有 `docs/rpc-commands-check.mjs`） | |
| pi-agent-handoff | `skills/agent-handoff/SKILL.md` | |
| pi-hub-status | `skills/pi-hub/SKILL.md` | |
| pi-wechat-gateway | `skills/wechat-gateway/SKILL.md` | |
| pi-mailbox | `contract.md`（`files` 里单列，非 `docs/`） | 协议真源 |
| pi-file-write-guard | `README.zh-CN.md` | 第二份 README |

**两处前提不成立**（任务里点名的例子）：

1. `pi-file-write-guard` **没有 `docs/`**（目录都不存在）；它随包发布的第二份文档是 `README.zh-CN.md`，本文件按 README*.md 口径复核它。
2. `pi-wechat-gateway/docs/`、`context-meter/docs/`、`web-search/docs/` 里**只有 `demo.png`**，没有 `.md`。
   所以 wechat 的问题只能落在 `skills/wechat-gateway/SKILL.md`（下面是主要产出面），`web-search`、`context-meter`、
   `mcp-stdio-server`、`pi-plugin-kit`、`pi-session-integrity`、`pi-undo` 这 6 个包**没有任何随包非 README 文档**，A/B/C 无对象。

## 1. 总表（包 | 文件:行 | 类 | 证据原文 | 与 src / README 的具体矛盾）

### A 类 —— 前置条件缺失（读者会以为「装一个包就全可用」）

| # | 包 | 文件:行 | 证据（原文） | 矛盾 / 缺口 |
|---|---|---|---|---|
| A1 | pi-wechat-gateway | `skills/wechat-gateway/SKILL.md:11` | 「三个工具（MCP server 名 `wechat`，见 `mcp.json`）」 | SKILL 全篇**没有**任何前置声明：三个工具要求 (a) `npm i -g pi-wechat-gateway` + `pi-wechat-gateway install`（systemd 单元）+ `login`，(b) 用户自己把 `"wechat": {...}` 写进 `~/.pi/agent/mcp.json` 的 `mcpServers`。`README.md:12-31`、`:104-113` 有这两步。只 `pi install npm:pi-wechat-gateway` 的读者：会话里**只有这个 skill、没有任何 `wechat_*` 工具** |
| A2 | pi-wechat-gateway | `skills/wechat-gateway/SKILL.md:11` | 同上「见 `mcp.json`」 | 包内**没有** `mcp.json`（`package.json.files` = bin/src/systemd/docs/README/CHANGELOG/LICENSE/skills）；实际文件是宿主侧的 `~/.pi/agent/mcp.json`（`README.md:104`）。悬空引用 |
| A3 | pi-hub-status | `skills/pi-hub/SKILL.md:17-18,22-26` | 「`npm i -g pi-hub-server` → `pi-hub install` → `pi-hub start`」/「先 `systemctl --user status pi-hub`」 | 只给 hub 侧安装，没给本包 `pi install npm:pi-hub-status`；且**排障全是 systemd-only**，POLICY §1 D 要求「平台假设必须写明非该平台退化成什么」——macOS / 无 `systemd --user` 时 `systemctl`/`journalctl` 全没有，SKILL 未给替代（`/hub` 本身是纯 HTTP 探测，不依赖 systemd） |
| A4 | pi-agent-handoff | `skills/agent-handoff/SKILL.md:43` | 「schedule your own continuation (e.g. `grow_loop`)」 | 本仓**没有任何包**注册 `grow_loop` 这个工具（`grep -r grow_loop` 只命中本 SKILL、`pi-mailbox/README.md:177` 的同名历史说法、以及 `archive/` 里的旧会话索引）。读者照做会调一个不存在的工具（真名是 pi-auto 的 `auto_timer`/`auto_switch` 一族） |
| A5 | pi-reload-queue | `docs/verification.md:12-13,9` | 「`typecheck` … 继承仓根 `tsconfig.json` …… 需要仓根 `node_modules` 里的 `typescript` 与 `@earendil-works/pi-coding-agent`」 | 这段前提**只在单仓检出里成立**。npm 安装态是 `…/node_modules/pi-reload-queue/`，`tsconfig.json` 的 `"extends": "../tsconfig.json"` 指向不存在的文件 ⇒ 照文档 `cd pi-reload-queue && npm run typecheck` 必失败。现在没有一句「本节是检出态才可用」 |
| A6 | pi-auto | `docs/schedules.md:4,10-16,28-47` | 「用 **systemd user timer** + `mailbox-send`」 | 全篇 systemd-only（`systemd-run` / `systemctl --user` / `%h/.config/systemd/user`），POLICY §1 D 的「平台假设要写退化」缺失：macOS / 容器 / 无 `systemd --user` 时怎么办（cron / `launchd` / 干脆不支持）一个字没有；同时它依赖 **pi-mailbox** 的 CLI（已提一句「`pi-mailbox` 自带 CLI」，但没写 `pi install npm:pi-mailbox`） |

### B 类 —— 文档里的默认值 / 行为与 `src` 实际值矛盾

| # | 包 | 文件:行 | 证据（原文） | src 实际值 |
|---|---|---|---|---|
| B1 | pi-wechat-gateway | `skills/wechat-gateway/SKILL.md:15` | 「`priority` 默认 **`digest`**（免打扰窗口内排队），**要立刻发用 `now`**，`urgent` 永远发」 | `src/router.ts:107-110`：`if (priority === "urgent") return true; return !inQuietHours(...)` —— **只有 `urgent` 绕过免打扰**；`now` 与 `digest` 在免打扰窗口（默认 23:40–07:30，`src/config.ts:127-128`）一样只排队。SKILL 让读者用 `now` 表达「立刻」，实际会被压到 07:30。`README.md:193` 的说法是对的（`now`/`digest` 都排队） |
| B2 | pi-auto | `docs/error-nudge-scope.md:11` | 「启用口径改成独立 env `PI_ERROR_NUDGE`（**不再隐式由 `auto_switch on/off` 决定**）」 | `src/policy/error-class.ts:109-124`：默认 `auto` = 「**仅 `auto_switch on`（keepAlive）的会话推**」。默认行为**仍然**由 `auto_switch` 决定性；只有显式 `always` 才解耦。同文件 `:51` 又写「`auto`（默认）：与原来一致」——文档自相矛盾，且 `:11` 那句是读者会先读到的一句 |
| B3 | pi-auto | `docs/error-nudge-scope.md:26` | 「状态 \| `session-<pid>.json` \| **同文件两个字段** \| 共享一份写方 = 不拆的理由」 | 只有 `idleNudges` 落盘（`src/kit/state.ts:38`）；`nudgeAttempts` 是**进程内存**（`src/units/session/runtime.ts:70,216`，`settle.ts:165,240` 只做清零），不在 `session-<pid>.json` 的字段表里。推论错：读者会以为错误轻推预算跨 `reload`/`resume` 存活，实际每次进程启动归 0 |
| B4 | pi-reload-queue | `docs/verification.md:15-16` | 「`test/queue.test.mjs`（**5 条**）」「`test/pi-reload-queue.test.mjs`（**12 条**）」 | 实测 `node --test test/queue.test.mjs` = 5 pass、`test/pi-reload-queue.test.mjs` = **14** pass（`npm test` = 19 pass）。`README.md:130` 又写「18 条：纯状态机 5 + 装配 13」——两处读数互相矛盾且都过期 |
| B5 | pi-file-write-guard | `README.zh-CN.md:74-75` | 「这三个旧键（`mode` / `requireRead` / `checkStaleness`）**行为不变**…… **0.4 删除**」 | `package.json: version = 0.4.2` 且 `src/config.ts:21,27,33,74` 明确「仍生效，0.4 删除」——**0.4 没删、0.4.2 还生效**。读者会以为升级到当前版本后这些键已失效，实际写错/留旧键仍在影响行为（英文 `README.md:103-108` 只说 deprecated since 0.3.4，没有「0.4 删除」这句） |
| B6 | pi-auto | `docs/schedules.md:55` | 「投递记录：`~/.pi/agent/mailbox/logs/delivered.log`；过期件在 `expired.log`」 | 路径内容对（`pi-mailbox/contract.md:36-37`、`bin/mailbox-send:42`），但把**默认根写死**：`PI_MAILBOX_DIR` 可整体改根（`pi-mailbox/README.md:46`），那时这段路径误导排查。至少要加一句「`PI_MAILBOX_DIR` 改根时这里是 `<root>/logs/`」 |
| B7 | pi-auto | `docs/schedules.md:3` | 「**pi-auto 1.0** 不做进程托管」 | 包当前版本 `3.2.2`；文档用「1.0」当现状陈述（不是历史段），读者在 3.2.2 上无法判断这句是否仍成立。应写「本包（当前 3.2.x）不做进程托管；1.0 起就没有服务侧」 |

### C 类 —— 裸相对路径 / 本机绝对路径

| # | 包 | 文件:行 | 证据（原文） | 矛盾 |
|---|---|---|---|---|
| C1 | pi-wechat-gateway | `skills/wechat-gateway/SKILL.md:9` | 「pi 这一侧只通过 MCP 工具收发，**不直接读 `outbox/`，也不直接改 `inbox-queue/`**」 | 两个都是裸相对目录名。真实位置是 `<stateDir>/outbox`、`<stateDir>/inbox-queue`，`stateDir = PI_WECHAT_STATE` 或 `~/.pi/wechat`（`src/config.ts:100,139-149`）；SKILL 里既没有 `<stateDir>` 也没有默认值 ⇒ 读者会在 cwd 下找/建目录 |
| C2 | pi-wechat-gateway | `skills/wechat-gateway/SKILL.md:16` | 「原子 rename 到 **`inbox-queue-read/`**」 | 同上，裸相对；读者无法定位「已读」证据在哪 |
| C3 | pi-agent-handoff | `skills/agent-handoff/SKILL.md:38` | 「every brief is also persisted under **`$PI_CODING_AGENT_DIR/state/agent-handoff/briefs/`**」 | 只有相对 env 变量的路径，没给默认值。`PI_CODING_AGENT_DIR` 未设时该字面量在 shell 里展开成空 ⇒ 看起来像 `/state/agent-handoff/briefs/`。真实默认 `~/.pi/agent`（`extensions/pi-agent-handoff.ts:65-77`、`README.md:118,124`，README 用 `<agentDir>` 模板） |
| C4 | pi-auto | `docs/schedules.md:11,16,33` | 「`~/.pi/agent/bin/mailbox-send -C ~/myproj …`」「`ExecStart=%h/.pi/agent/bin/mailbox-send`」 | `~/.pi/agent/bin/mailbox-send` 在**本机**只是指向本仓的软链（`ls -l` = `…/pi-plugins/pi-mailbox/bin/mailbox-send`），不是 `pi-mailbox` 的发布形态。别的机器 `pi install npm:pi-mailbox` / `npm i -g` 之后这个路径**不存在** ⇒ systemd 单元起不来且只在 journal 里沉默失败。正确写法是 `mailbox-send`（PATH）或 `npx pi-mailbox` |
| C5 | pi-auto | `docs/error-nudge-scope.md:26,32,61` | 「`session-<pid>.json`」「要么双写 `session-<pid>.json`」 | 裸文件名无根。真实位置 `<agentDir>/state/auto/session-<pid>.json`（`src/kit/paths.ts:52`、`README.md:185`） |
| C6 | pi-mailbox | `contract.md:36-37,78,110,119,139,156,160,182,187,189,209,215,232-234,244-246,255,301,310,321,330,335` | 「`logs/error.log`」「`state/delivered-ids.json`」「`inbox/<pid>/*.json`」「`presence/`」……（**20+ 处**） | 全部是相对 `<root>` 的裸子路径；锚点只在 `:19`「`~/.pi/agent/mailbox` 默认根」+ `:36`「根下四个子目录」。**从 §2 之后单看一节无法定位**，且 `PI_MAILBOX_DIR` 改根后这些就是错的相对路径。建议每节首行加 `<root>/` 前缀（`<root>` = 信箱根，默认 `~/.pi/agent/mailbox`） |

### E 类 —— `skills/*/SKILL.md` 与 README 对同一能力/默认值互相矛盾

| # | 包 | 文件:行 | 证据（原文） | 矛盾 |
|---|---|---|---|---|
| E1 | pi-wechat-gateway | `skills/wechat-gateway/SKILL.md:30` vs `README.md:146,151-152` | SKILL：「入站消息带标签 **`【pi:wechat:in】`**（积压件 `【pi:wechat:in-stale】`）」；README：「前缀只有 **`【微信】`**……正常 `【微信】跑一下测试` / 压了 `【微信·积压 3 小时…】`」 | `src/router.ts:24,58-59`：`INBOUND_TAG` = `【pi:wechat:in】`、积压 = `notifyTag("wechat","in-stale")` = `【pi:wechat:in-stale】 积压 …` ⇒ **SKILL 对、README 过期**（`CHANGELOG.md:52-53` 记了这次改名）。读者按 README 的 `【微信】` 去 `rg` 日志/过滤会永远 0 命中 |
| E2 | pi-agent-handoff | `skills/agent-handoff/SKILL.md:8` vs `README.md:52` | SKILL：「Tool: **`session_handoff(brief, goal?)`**」；README：「Tool **`session_handoff({ brief?, goal?, done?, todo?, human? })`**」 | 实际注册面同时支持两条路（`extensions/pi-agent-handoff.ts:11,198`：`brief` 或 `done`+`todo`/`human` 组合、全空则 `no-brief` 拒绝）。SKILL 把 `brief` 写成必填、完全没提 `done/todo/human` ⇒ 读者会手写长 brief 而不是用批事实组合，且不知道「全空会被拒」 |
| E3 | pi-hub-status | `skills/pi-hub/SKILL.md:25` vs `README.md:24,33,38` | SKILL：「网页设置面要重启后还在 ⇒ 走 **`~/.config/pi-hub/settings.json`**」 | 本包 README 只认 `~/.config/pi-hub/listen.json` 与 `PI_HUB_CONFIG_DIR`，从未出现 `settings.json`。该文件属于 hub 仓库（外部），**本仓无法验证**；SKILL 把一个不可验证的文件名当判据写给了读者 |
| E4 | pi-file-write-guard | `README.zh-CN.md:48` vs `README.md:84,130,164-166` | zh：「全局 **`<agent-dir>`**/extensions/write-guard.json（默认 `~/.pi/agent/extensions/write-guard.json`）」 | 同一包两份 README 的路径占位符不同（`<agent-dir>` vs `<agentDir>`，POLICY §3 规定用 `<agentDir>`），且 zh 版多出 B5 的「0.4 删除」。读者按模板抄 `PI_WRITE_GUARD_LOG=<agent-dir>/state/...` 会复制到一个非模板变量名 |

## 2. 按类计数

| 类 | 条数 | 涉及包 | 分布 |
|---|---|---|---|
| A（前置条件） | 6 | 5 | wechat ×2（A1,A2）· pi-hub ×1（A3）· handoff ×1（A4）· reload-queue ×1（A5）· pi-auto ×1（A6） |
| B（默认值/行为矛盾） | 7 | 4 | pi-auto ×4（B2,B3,B6,B7）· wechat ×1（B1）· reload-queue ×1（B4）· file-write-guard ×1（B5） |
| C（裸路径/本机路径） | 6 | 4 | wechat ×2（C1,C2）· pi-auto ×2（C4,C5）· handoff ×1（C3）· mailbox ×1（C6，含 20+ 处同类） |
| E（SKILL/README 互相矛盾） | 4 | 4 | wechat ×1（E1）· handoff ×1（E2）· pi-hub ×1（E3）· file-write-guard ×1（E4） |
| **合计** | **23** | **7 个包**（pi-auto·wechat·reload-queue·agent-handoff·file-write-guard·pi-hub·mailbox） | 另 6 包（context-meter / mcp-stdio-server / pi-plugin-kit / pi-session-integrity / pi-undo / web-search）无随包非 README 文档，无可查对象 |

跨类重叠（只按主类计一次）：B1 同时是 E 类（SKILL↔README 矛盾）；B4 同时是 E 类（verification.md↔README 读数矛盾）；B5 同时是 E 类（zh↔en README）。

## 3. 值得先修（按「别的机器会不会直接误用」排序）

1. **B1 — wechat SKILL:15「要立刻发用 `now`」**（改一行字，风险最高）。
   理由：这是**唯一的「照做就静默失效」**项。读者在 23:40–07:30 之间用 `now` 发「立刻」通知，网关按 `src/router.ts:107-110` 只排队，不下发、不报错、不回执；而 `urgent` 才是唯一绕过免打扰的值。同一条 SKILL 里 `wechat_send` 的默认又是 `digest`，读者很容易把 `now` 当成「绕过免打扰」的同义词。
2. **C4 — pi-auto schedules.md:11/16/33 的 `~/.pi/agent/bin/mailbox-send`**（改三处路径）。
   理由：本机是手工软链，别机器一定不存在。三处都在 systemd 的 `ExecStart`/`systemd-run` 里，失败形态是**单元静默不投递**（用户只在 `journalctl` 里看得到 `No such file or directory`），而这篇文档的全部价值就是「让 timer 真的投进去」。这是 A6 的落地版：先声明「需要 `pi install npm:pi-mailbox` 且 `mailbox-send` 在 PATH」，再把三处换成 `mailbox-send`。
3. **A1 + A2 — wechat SKILL 缺前置 + 悬空 `mcp.json`**（加一段「前置」，约 6 行）。
   理由：现在这篇 SKILL 与 README 首段给出的**可用性**完全不一致：README 说「装成 pi 包只是把这套说明交给模型，服务本体仍要你自己 `npm i -g` + `install` 起 systemd」（`README.md:12-14`），SKILL 一个字不提，还让读者去「见 `mcp.json`」——那个文件既不在包里也不是自动生成的。模型拿到 skill 会直接调 `wechat_send`，工具不存在，然后陷入「是不是网关没起」的错误排查。
4. **E1 — wechat 入站标签 SKILL↔README 相反**（改 README 3 行或 SKILL 1 行，注意 src 站 SKILL 那边）。
   理由：标签是读者**唯一的检索锚点**（`rg '【pi:wechat:in】'`）。README 是主文档、SKILL是随会话上下文注入的那份 —— 两份对不上时，模型按 SKILL 说话、人按 README 搜日志，双方都以为对方错了。修的时候应改 README（`src/router.ts` 与现代行为都站 SKILL）。
5. **B3 — pi-auto error-nudge-scope:26「同文件两个字段」**（改表格一行 + 一句补注）。
   理由：这不是排版问题，而是这篇文档**核心论证**（「共享一份写方 = 不拆的理由」）的事实基础。`nudgeAttempts` 其实是内存态，`reload` 后归 0，所以「off 清场是一次原子动作」这个论据只对 `idleNudges` 成立。留着会让下一次「要不要物理拆」的决策建立在错前提上。
6. **A4 — agent-handoff SKILL:43 的 `grow_loop`**（改一个例子）。
   理由：模型会**真的去调**。这个名字在本仓、在 pi-auto 都不存在（只剩 `archive/` 与 `pi-mailbox/README.md:177` 的化石引用），读者唯一能得到的反馈是「工具不存在」，然后要么放弃续轮、要么乱试名字。同时这句话正是「换会话后旧 timer 全死」这条关键提醒的落点，例子错等于提醒失效。

（B4/B5 是「读数/版本过期」，不会让别机器误用，排在后面；A5 只在有人真去跑 typecheck 时踩到。）

## 4. 本报告的口径与盲区

**口径**

1. **范围 = `package.json.files` 声明会发布的 `.md`**（除主 `README.md`）。判据逐条照抄 POLICY §1（A 安装/前置、B env 默认值、C 路径写法、E 三方一致），只是把「README」换成「随包文档」。因此 A 类在这里读作「随包文档有没有声明它依赖哪些包/命令/服务」，C 类读作「路径有没有锚到 `<agentDir>`/`<root>`/`~`」。
2. **CHANGELOG.md 不算**（历史段，与第一批 `gate.sh` 只对它跑 D 的口径一致）；这是**有意的豁免**，不是遗漏。
3. **明确的历史/复盘段不算矛盾**：`pi-mailbox/contract.md` §7 变更记录、`README` 里「根因三处叠加」这类复盘（如 wechat `README.md:267` 的旧 `【微信·<slug>】`）、`archive/` 引用，都按历史记录处理，不列为 B/E 条。E1 之所以算，是因为 `README.md:144-152` 是**现在时**的「入站消息在会话里长什么样」段，不是历史段。
4. **「与 src 矛盾」以代码为唯一真源**，README 只在「谁是过期的一方」上作旁证。每条都给了 `文件:行`（docs 侧）与对应的 `src` 行。
5. **只读**：本 lane 未修改任何包内文件；未装包、未起服务、未跑 `npm test`（除为核 B4 读数的只读 `node --test`）。

**盲区**

1. **外部依赖不可验证**：pi-hub server（`PI_HUB_HOST` 覆盖 `listen.json`、`pi-hub install --tls-init`、6 位配对码、`docs/FIRST-RUN.md`）、pi-subagents（`sessionSwitch.promptTimeoutMs` 的版本门槛）、systemd 单元语义，都在别的仓库/主机上。这类我只标「不可验证」（E3 就是这么来的），没有判真假。
2. **平台未实测**：A3/A6 的「非 systemd 平台怎么办」是按 POLICY D 的**要求**判缺失，不是我在 macOS 上验过它真坏。
3. **`pi-file-write-guard` 的 B5 只核了版本与 `config.ts` 注释**，没跑「留旧键 + 期望被删」的端到端用例；`README.md`（英文）与 `README.zh-CN.md` 的**全文 diff** 没逐段对齐（只查了 env 表、deprecated 键、路径模板三处），所以 en/zh 可能还有我没列出的漂移。
4. **本清单不构成修法设计**：每条只给「矛盾是什么」，没写补丁措辞；B4 这类读数需要在修的时候重新跑一遍测试取真值（我这里是 Node v24.22.0 上的一次读数）。
5. `contract.md` 的 C6 是「写法不合 POLICY」而非「内容错」：它的子路径在 §0 有锚，读者从头读不会误解 —— 这条的严重性取决于是否要求「任取一节可独立读懂」，本报告按 POLICY §3「禁止裸相对路径」的字面判它成立。
