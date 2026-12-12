# npm 自解释审计（2026-12-12）

范围：`~/pi-plugins` 下 13 个自研 npm 包（`pi-budget` 无 package.json，不在范围）。
判据材料：**只看包内自带**的 `README.md` / `package.json`（含 `pi` 注册面与其 promptSnippet / promptGuidelines / tool description）/ `docs/*.md` / `CHANGELOG.md`（+ 包内 `skills/*/SKILL.md`，它随包发布且是模型可见面）。
**未读、未依赖**：`~/.pi/agent/AGENTS.md`、`~/.pi/agent/rules/*`、`~/.pi/agent/memory/*`、任何兄弟包的代码。全程只读（无文件改动、无 commit、无安装、无联网）。

判据：A 功能自述+公开安装 · B 用法法则（示例/env 表+默认值+关闭方式）· C 边界与失败处置 · D 跨机型通用 · E 三方一致（description / README 首段 / promptGuidelines）。

口径：PASS=五条全过；WARN=只缺说明性内容、用起来不至于误导；FAIL=缺「怎么用」或含本机专有事实导致别的机器上会误用/报错。

---

## ① 总表（13 行）

| # | 包（目录 → npm 名） | 结论 | 缺哪条 | 最小修补（一句话） |
|---|---|---|---|---|
| 1 | context-meter → pi-context-readout | WARN | B（弱 D） | 把唯一 env `PI_CONTEXT_METER_THRESHOLDS` 做成「变量｜默认 40,60,80｜关掉=删掉该变量」一行表；删掉 README:13 依赖本机全局 AGENTS.md 的交代 |
| 2 | mcp-stdio-server | WARN | A | 首段补一句安装形态：本包不单独启用，`npm i mcp-stdio-server` 作为依赖被两个 bin 引入 |
| 3 | pi-agent-handoff | WARN | B、C（路径写法）、D | 状态路径统一写 `<agentDir>/state/agent-handoff/…`；`PI_AGENT_HANDOFF_CONFIG`/`PI_HUB_URL`/`PI_HUB_TOKEN` 进配置表；CHANGELOG:156 去本机现场名 |
| 4 | pi-auto → pi-auto-unattended | WARN | D | CHANGELOG:199 去本机项目名；README:174 的 litellm 错误类改为「连接类错误，例如…」而非唯一判据表述 |
| 5 | pi-file-write-guard | WARN | E、B | package.json description 的「warnings」改为「block by default（`codes` 可降级 warn/off）」；两个 `PI_WRITE_GUARD_*` 进表写默认=不落日志 |
| 6 | pi-hub-status | WARN | B、D | env 三件套做成表（默认 `127.0.0.1:6768`、`~/.config/pi-hub`）；README:35 的 Tailscale 改成「反代/隧道地址」 |
| 7 | pi-mailbox | WARN | B | 7 个 env（含 2 个旧名、`PI_MAILBOX_INSTANCE_GUARD=0`、`PI_WECHAT_INBOX_TTL_MS`）做成一张带默认值的表 |
| 8 | pi-plugin-kit | WARN | A、B | 首段加 `npm i pi-plugin-kit` + 一段 `import { agentDir, rotateLogUnique } from "pi-plugin-kit"` 可复制示例 |
| 9 | pi-reload-queue | WARN | D | README:129「需要仓根 node_modules 里的 typescript」→「本包 node_modules（或 `npm i -D typescript`）」 |
| 10 | pi-session-integrity | WARN | E（版本）、B/D（平台） | README:7 的「本仓 0.5.2」对齐 package.json 的 0.5.6；补一句「无 `/proc` 时退化为 `kill(pid,0)`/仅软信号」 |
| 11 | pi-undo → pi-undo-stack | PASS | — | 无必需修补（可选：把 README:16 的退役史移进 CHANGELOG） |
| 12 | pi-wechat-gateway | WARN | D、B | README:110 `/home/<you>/…` → `~/.pi/wechat`；6 个 env 做成表；218–235「首次落地/切流」与「硬规则 2」移出 README |
| 13 | web-search → pi-web-search-local | FAIL | A、B、C、D | 补 `pi install npm:pi-web-search-local` 启用段；MCP 示例去掉 `/usr/bin/node` 与 `/path/to/…`；补 env 表与「已知限制」段 |

计数：**PASS 1 · WARN 11 · FAIL 1**。

---

## ② 逐包证据

### 1. context-meter → pi-context-readout — WARN
- A ✅ 首段一句话讲清「真实上下文读数」与受众（README:3），公开安装 `pi install npm:pi-context-readout`（README:35）；同段另给「packages 指向本目录（绝对路径）」（README:36），属本地检出替代，不构成依赖。
- B ⚠ 工具/命令/slash 用法有表（README:45-49）；唯一 env `PI_CONTEXT_METER_THRESHOLDS` 只在排障段出现，**无默认值、无关闭方式**（README:81-82，默认实际 40/60/80 见 `extensions/pi-context-readout.ts:23`）。
- C ✅ 已知限制三条（README:85-87）；失败看哪里给了可复制的自证通路（README:77-79）；声明与 `pi-auto` 的分工及「不装 pi-auto 就只有测、没有催」（README:17-30）。
- D ⚠ 路径均为 `~/.pi/agent/…`（README:85）；但 README:13「全局 `AGENTS.md` 只留一句…」把本机 prompt 组织方式当读者上下文（可解释性缺口，不致误用）。CHANGELOG 已清本机 pool 名（CHANGELOG:5-6）。
- E ✅ description「measurement only, no injected notices」（package.json:4）与 README:15「只测不催」、promptGuidelines「不要自行估算百分比」（extensions:156-158）三方一致。

### 2. mcp-stdio-server — WARN
- A ⚠ 首段说清是什么、给谁用（README:3-6）、并明确「内部包，不进 pi 安装面」（README:37-38）；**但全文没有安装动作**（`npm install`/`dependencies` 一句都没有），只能从 `import … from "mcp-stdio-server"`（README:18）反推。
- B ✅ 一段完整可复制的 `serveStdio({…})` 示例（README:17-27）；无 env 开关，故无表可缺。
- C ✅ 失败语义分清「工具层 isError vs 协议 -32603」（README:32-33）；缺包时降级写明「只有 MCP bin 崩、CLI 其余子命令不受影响」（README:41-42,44-46）。
- D ✅ 无本机路径/设备/代理事实；`/proc` 之类平台事实未出现。
- E ✅ description（package.json:4）与 README 的分帧/错误码/零宿主假设一致；无 prompt 字段可冲突。

### 3. pi-agent-handoff — WARN
- A ✅ 首段一句话（README:7-9），公开安装（README:17），谁会用写在 Why（README:31-43）。
- B ⚠ 工具参数与命令示例齐（README:47-76），配置 JSON 有字段-默认值表（README:108-110）；**env 未成表**：`PI_AGENT_HANDOFF_CONFIG`（README:100）、`PI_HUB`（189）、`PI_HUB_URL`/`PI_HUB_TOKEN`（198-201）散落在正文，无默认值/关闭方式。
- C ⚠ 失败与边界写得好（README:205-221）；**状态路径写法不统一**：`state/agent-handoff/briefs|audit.log|last-handoff.json|pi-subagents-bridge.log` 共 6 处裸相对路径（README:62,83,88,163,209,213），读者不知道根是 `<agentDir>/`（仅 99 行一处给了绝对口径）。
- D ❌ 命中：`CHANGELOG.md:156`「（2026-12-10 早上 PiliPlus-apk 现场）」。
- E ✅ description（package.json:4）、README 首段、promptSnippet/guidelines（extensions:195-198）对「自动换会话 + brief 自包含」说法一致。

### 4. pi-auto → pi-auto-unattended — WARN
- A ✅ 首段把「不做 loop/daemon/tmux，只驱动本会话」说透（README:1-6），安装给了 npm 与本地检出两条（README:207-213）。
- B ✅ 能力表 + 命令写法（README:46-53），env 表带默认值（README:167-181）；`PI_AUTO_NIGHT_REMIND=off` 等关闭方式在表内可见。个别项只给默认不给关闭（`PI_AUTO_IDLE_NUDGE`，README:170）。
- C ✅ 边界极清楚（README:55-70「做/不做/两个闸」），失败看哪里给到 `<agentDir>/state/auto/audit.log` 与三类审计名（README:148-150,181），并写明「没装交接包 ⇒ 退化成写 brief + off」（README:152）；`state/auto/audit.log` 一处仍是裸相对（README:59）。
- D ⚠ 命中两处：`CHANGELOG.md:199`「hub 拉起的 PiliPlus-apk 会话」；README:174 把 `litellm.APIConnectionError` 当作「连接类错误」的判据文本（读者若不用该网关栈会误以为分类只对它生效）。
- E ✅ description（package.json:4）与 README:158-163 的「叫醒走 sendUserMessage、跨进程归 pi-mailbox」一致，未与 guidelines 冲突。

### 5. pi-file-write-guard — WARN
- A ✅ 首行即痛点（README:3）+ 机制解释（README:9-19），公开安装（README:22）。
- B ⚠ 配置键有完整表（README:100-109）；**两个 env 只在「Output surfaces」里各一行**（`PI_WRITE_GUARD_LOG`、`PI_WRITE_GUARD_DEBUG`，README:128-129），无表、未写「默认=不写日志」。
- C ✅ Limits 六条（README:136-148），逃生口（README:69-80），失败/排障落在 notify 与可选日志文件（README:121-129）。
- D ✅ 无本机路径/用户/设备/代理事实；`$TMPDIR`、`/tmp` 均为通用口径（README:39-42）。
- E ❌ **矛盾**：description 说「plus **warnings** when a shell command mutates a file」（package.json:4），README 说 `bash_mutation` 自 0.4.0 起**默认 block**（README:34,104）。安装者按 description 会以为只警告。

### 6. pi-hub-status — WARN
- A ✅ 首段说明 `/hub` 做什么、只读（README:3-4），安装一行（README:7）。
- B ⚠ 命令示例有（README:10-15）；env `PI_HUB_HOST`/`PI_HUB_PORT`/`PI_HUB_CONFIG_DIR` 写在「地址怎么定」的优先级串里（README:24,27），无表、无「怎么关掉只读行为」的说明（该包本身无开关，可接受）。
- C ✅ 边界「刻意做薄」写明不做什么（README:32-37），hub 没跑时的提示与下一步（README:17），依赖外部 `pi-hub` 并给替代（README:17），路径用 `~/.config/pi-hub`。
- D ⚠ 弱命中：README:35「Tailscale/反代地址挂住时」把某一类隧道当例子（`extensions/pi-hub-status.ts:33` 同）；README:17 的 `systemctl --user` 是 hub 的运维示例，非本包必需。
- E ✅ description「env > listen.json > default，只读，无状态」（package.json:4）与 README 一致；无 tool guidelines。

### 7. pi-mailbox — WARN
- A ✅ 首段一句话（README:3-8），公开安装（README:150）；本地替代是 `ln -s /path/to/…`（README:152，占位路径，非本机实值）。
- B ⚠ 发送端 12 条可复制示例（README:99-113）；**env 无表**：`PI_MAILBOX_DIR`/旧名 2 个（README:27-28）、`PI_MAILBOX_DELIVER`（5,92）、`PI_MAILBOX_LABELS`（123）、`PI_MAILBOX_INSTANCE_GUARD=0`（130）、`PI_WECHAT_INBOX_TTL_MS`（66）全部散落。
- C ✅ 边界两条（README:155-158）；失败看 `~/.pi/agent/mailbox/logs/*.log` 六类且字段说明（README:35-38）；依赖降级写明「pi-auto 2.0 不再是写方，合并分支 legacy-only」（README:30-31,40-45）。
- D ✅ 除 README:152 占位软链外无本机事实；`/proc` 未出现。
- E ✅ description 的 `deliverAs=steer` 默认（package.json:4）与 README:81-95 一致；无 tool guidelines。

### 8. pi-plugin-kit — WARN
- A ❌ **无安装/启用段**（全文 78 行无 `npm i`、无 import 示例）；首段只列函数名（README:3-6），受众靠「pi 插件共用」推断。
- B ⚠ 函数签名与语义写得很细（README:17-32,60-76），但整篇**没有一行可复制的 import/调用**；env 名单有、默认值有（README:21-25），但分散在 bullet 里。
- C ✅ 失败口径明确「读/写/轮转/判活失败只返回 undefined/false」（README:10）；平台差异写明「没有 `/proc` 时退回 `kill(pid,0)`，证明不了 starttime」（README:62-65）。
- D ✅ 无本机路径/代理/单人假设；`~`、`HOME` 口径通用（README:75-76）。
- E ✅（弱）description（package.json:4）与 README 一致，只是漏了 `notifyTag`/`tagMessage`（README:42-58）；无 pi 注册面。

### 9. pi-reload-queue — WARN
- A ✅ 首段讲清「内置 /reload 忙时吃掉命令」（README:1-9），安装（README:153-156）。
- B ✅ 三个入口有表 + 快捷键（README:11-15），端到端验证给可复制命令（README:135-145）；本包无 env 开关。
- C ✅ 已知限制 7 条（README:108-123），失败看哪里给 `<agent dir>/state/reload-queue/audit.log`（README:112），依赖 `pi-auto` 的后果写明（README:17-21,95-106）。
- D ⚠ 弱命中：README:129「需要仓根 node_modules 里的 typescript」（monorepo 检出假设）；README:155「packages 指向本目录的绝对路径」属本地检出替代。
- E ✅ description（package.json:4）与 README 的「命令/快捷键/工具」三入口一致；promptSnippet 未涉及矛盾事实（扩展内 tool description 与 README:104-106 同口径）。

### 10. pi-session-integrity — WARN
- A ✅ 首段一句话（README:3-4）+ 安装（README:7）。
- B ✅ 7 个 env 有表，含默认值与「off 全关」（README:153-162）；CLI 与 slash 命令各有可复制清单（README:124-149）。
- C ✅ 「诚实边界」与 Limits（README:207-216）；落盘布局逐项给出（README:96-106）；失败看 `<agentDir>/session-integrity/…`；写明 follwer 只是登记、硬隔离只能靠 `/session-integrity-fork`（README:23-26）。
- D ⚠ 命中：README:7「本机也可以从 `~/.pi/agent/settings.json` 的 packages 加载本地检出」；README:114「本机与相关机器上不再有 0.3.0/0.4 的 pi 进程」；另有**未声明平台前提**——`/proc` 写 fd 是硬信号（README:59），非 Linux 上会静默失去该信号，README 未写这一退化。
- E ❌ 版本不一致：README:7 写「本仓 0.5.2（npm 已发布 0.5.2）」，package.json:3 是 `0.5.6`。description 与 README 其余口径一致。

### 11. pi-undo → pi-undo-stack — PASS
- A ✅ 首段一句话（README:3），公开安装 `pi install npm:pi-undo-stack`（README:12），并解释 npm 名与目录名差异（README:9）。
- B ✅ `/undo`（`alt+u`）用法与连按语义、拦截条件（README:20-23）；本包无 env 开关，无表可缺。
- C ✅ 何时不该依赖它写清：「不做 redo、不回滚文件副作用」（README:5），首条消息边界（README:26-31），哨兵与 resume 的关系（README:24）。
- D ✅ 无本机路径/设备/代理/单人假设；线索全部用 `~/.pi/agent/…` 或相对包路径（README:13）。
- E ✅ description「file side-effects untouched, /tree can recover」（package.json:4）与 README:5、以及扩展只走 `ctx.navigateTree`（README:3,20）一致。

### 12. pi-wechat-gateway — WARN
- A ✅ 首段「一条微信通道，多个 Pi 会话」+ 明确「装它不需要 Pi」（README:3-6），安装两条路径 `npm i -g` 与 `pi install npm:pi-wechat-gateway`（README:8-17）。
- B ⚠ 命令/退出码齐（README:62-76），env 有默认值（README:159-162）但**不是表**，且 `PI_WECHAT_STATE`、`PI_WECHAT_CREDENTIALS`、`PI_WECHAT_SYSTEMD`、`PI_WECHAT_HUB_SLUG` 散落在正文（README:110,215,234,283）。
- C ✅ 「还没做（明确边界）」（README:279-284）+ 已踩坑四条（README:237-277）；失败看 `status`/`gateway.log`/`journalctl`（README:24,34,225）；依赖降级写明缺 `mcp-stdio-server`/`pi-plugin-kit` 时哪条子命令崩（README:36-39）。
- D ❌ 三处命中：README:110 `"env": { "PI_WECHAT_STATE": "/home/<you>/.pi/wechat" }`；README:218-223「首次落地 / 切流（一次性，已完成 2026-12-04）」与 `npm:pi-wechat-assistant-plus`（他人机器上没有这段历史）；README:235「不要把凭据写进仓库或记忆（**硬规则 2**）」——引用了包内不存在的本机 rules 编号。
- E ✅ description「Does not depend on pi-mailbox / exposes send-pull-status as MCP stdio」（package.json:4）与 README:3-10,58 一致；skill 文案（`skills/wechat-gateway/SKILL.md:9-13`）与 README 工具表同口径。

### 13. web-search → pi-web-search-local — FAIL
- A ❌ 首段说清做什么（README:3-9），**但没有任何 pi 启用方式**：全文只有 CLI 的 `npm install`（README:192，那是装 jiti 跑源码），没有 `pi install npm:pi-web-search-local`，也没写「装成 pi 包后三个工具自动出现」。——读者在新机器上无法从包内材料得知怎么让扩展生效。
- B ⚠ 三个工具的参数与默认值有（README:27-51），`/websearch` 六个子命令有（README:59-66）；但 **env 无表**：`WEBSEARCH_KEYRING`（84）、`PI_WEBSEARCH_KEYRING_TIMEOUT_MS`（88）、`PI_FIREFOX_BIN`/`PI_FIREFOX_HEADED`（172,182-183）、`BROWSERFETCH_SEARCH_URL`（177,301）、`WEBSEARCH_*`（104-106）全部散落，默认值一半只在 `.env` 注释里。
- C ⚠ 失败诊断有状态码表（README:306-319）、凭据解析优先级（README:119-130）、信任边界（README:151-158），依赖与缺包降级写明（README:208-212，`jiti` 缺 = 退出码 4）；**但没有任何「何时不该用 / 已知限制」段**（Firefox 会被 Cloudflare 挡只在正文一句 README:169-172），且失败时该看哪里（日志/状态文件）完全没写。
- D ❌ 命中：README:236-237 `"command": "/usr/bin/node"`、`"args": ["/path/to/web-search/mcp-server.mjs"]`（照抄即报错）；README:183 默认 `/usr/bin/firefox`（非 Linux 需靠 `PI_FIREFOX_BIN`，未标注）。
- E ✅（弱）package.json:4 的 description 与 README:3-21 一致；`web_search` 的 promptSnippet 漏了 `browser` 后端（extensions/index.ts:77）而 guidelines 提到 Firefox 回退（index.ts:78-82）——同一工具的两处说法覆盖度不同，不构成矛盾。

---

## ③ 「跨机型通用」负面清单（逐包 grep 命中，原样文字）

grep 关键词：`/home/`、`~/work`、`PiliPlus`、`ustc`、`mihomo`/`clash`、`WSL`、`Tailscale`、`/Users/`、`本机`、设备序列号模式。**未发现** ustc-pool 网关名、mihomo/代理订阅、WSL 假设、设备序列号（context-meter 曾在 0.1.7 清理过本机 pool 名，见 CHANGELOG:5-6）。

| 文件:行 | 命中原样文字 | 性质 |
|---|---|---|
| pi-wechat-gateway/README.md:110 | `"env": { "PI_WECHAT_STATE": "/home/<you>/.pi/wechat" }` | 绝对路径模板（占位符，照抄仍指错目录；应为 `~/.pi/wechat` 或 `<agentDir>`） |
| pi-wechat-gateway/README.md:218 | `## 首次落地 / 切流（一次性，已完成 2026-12-04）` | 本机一次性迁移史当成产品文档 |
| pi-wechat-gateway/README.md:223 | `从 ~/.pi/agent/settings.json 的 packages 移除 npm:pi-wechat-assistant-plus（它会把上游一起带进来）` | 本机旧插件/私有迁移步骤 |
| pi-wechat-gateway/README.md:235 | `不要把凭据写进仓库或记忆（硬规则 2）` | 引用本机 rules 编号，包内无此文档 |
| pi-agent-handoff/CHANGELOG.md:156 | `（2026-12-10 早上 PiliPlus-apk 现场）` | 本机项目名（随包发布） |
| pi-auto/CHANGELOG.md:199 | `2026-12-10 早上 hub 拉起的 PiliPlus-apk 会话` | 本机项目名（随包发布） |
| pi-auto/README.md:174 | `连接类错误（litellm.APIConnectionError、断流、5xx/429）首推延迟` | 把自家网关栈的错误文本当分类判据（弱命中：读者用别的 provider 会以为不命中） |
| pi-hub-status/README.md:35 | `3 秒超时（AbortSignal.timeout）：Tailscale/反代地址挂住时不会把会话卡住。` | 特定隧道/代理假设（弱命中，`extensions/pi-hub-status.ts:33` 同文） |
| web-search/README.md:236-237 | `"command": "/usr/bin/node"`, `"args": ["/path/to/web-search/mcp-server.mjs"]` | 本机绝对路径 + 不可用占位（照抄必失败） |
| web-search/README.md:183 | `PI_FIREFOX_BIN overrides the Firefox binary (default /usr/bin/firefox; …)` | 平台默认值（有覆盖开关，但未标注非 Linux 差异） |
| pi-mailbox/README.md:152 | `ln -s /path/to/pi-plugins/pi-mailbox ~/.pi/agent/extensions/pi-mailbox` | 占位路径（弱命中） |
| context-meter/README.md:13 | `prompt 里不写数字（全局 AGENTS.md 只留一句「要数字就调 context_usage」）；` | 依赖本机全局 prompt 组织（弱命中） |
| pi-session-integrity/README.md:7 | `本机也可以从 ~/.pi/agent/settings.json 的 packages 加载本地检出` | 单人/本机装载提示（弱命中） |
| pi-session-integrity/README.md:114 | `本机与相关机器上不再有 0.3.0/0.4 的 pi 进程（pidAlive 全部为假）之后` | 退役条件写成「本机与相关机器」而非通用判据 |
| pi-reload-queue/README.md:129 | `npm run typecheck     # tsc --noEmit（需要仓根 node_modules 里的 typescript）` | monorepo 检出假设（包外无「仓根」） |
| pi-session-integrity/README.md:59（+209） | `/proc` 写 fd 被列为**硬信号**，全文未声明「非 Linux 上该信号不存在」 | 平台假设未声明（跨机型会静默降级） |

---

## ④ 最普遍的三个缺口（按覆盖包数排序）

1. **env 开关没有「变量｜默认值｜关掉方式」表** —— 7/13 包：context-meter（1 个）、pi-mailbox（7 个）、pi-agent-handoff（4 个）、pi-hub-status（3 个）、pi-file-write-guard（2 个）、pi-wechat-gateway（6+ 个）、web-search（8+ 个）。开关散在正文与 `.env` 注释里，读者无法一眼确认「默认是开还是关」「怎么禁用」。
2. **「失败时看哪里」与状态/日志路径写法不统一** —— 裸相对路径 `state/agent-handoff/…`（pi-agent-handoff 6 处：62/83/88/163/209/213）、`state/auto/audit.log`（pi-auto:59）、`state/delivered-ids.json`（pi-mailbox:22）与 `<agentDir>/…` 混用；web-search 完全没写失败时看哪个文件/日志。跨机型时读者无法定位证据。
3. **随包发布的材料里残留本机现场与单一平台前提** —— CHANGELOG 的「PiliPlus-apk 现场」×2（pi-agent-handoff:156、pi-auto:199）、pi-wechat-gateway 的「已完成 2026-12-04 切流」与「硬规则 2」、`/home/<you>` 与 `/usr/bin/node`（web-search）以及 `/proc` 硬信号未声明平台（pi-session-integrity）。其中 web-search 的 `/usr/bin/node` 是唯一会直接导致别机照抄报错的一处。

> 另附一条非 env 类缺口（4/13）：库型/内部包缺「怎么装」段 —— mcp-stdio-server（无 install）、pi-plugin-kit（无 install 且无可复制 import）、web-search（无 `pi install` 启用段）。
