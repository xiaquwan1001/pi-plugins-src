# 本机 pi 插件 / 扩展 统一入口

> 本机生成物（由 `build.py` 按 `registry.tsv` + 会话库拼出）——改内容请改 registry，别改本文件；公开面由 `scripts/export-public-snapshot.sh` 重新生成（它不沿用本文件）。

自己和深度改过的 [pi](https://pi.dev) 插件/扩展的**唯一物理位置**就在这里；老路径（`~/pi-*`、`~/.pi/agent/extensions/*`、`~/.pi/boot-agents`）全部保留为软链，所以记忆/技能/AGENTS.md/systemd 里的旧引用照旧能用。

```bash
pi-plugins            # 总表（含安装方式 / 版本 / 相关会话数）
pi-plugins path loop  # 模糊匹配名字 -> 打印绝对路径（cd 过去）
pi-plugins sessions   # 每个项目哪些会话做过它
pi-plugins doctor     # 路径 / git 状态 / settings.json 接线体检
pi-plugins refresh    # 改完 registry.tsv 重建本文件 + sessions.md，并把新会话实体搬进来
pi-plugins resume     # 在入口目录里 pi --resume（下面这些会话已在列表里）

```bash
bash tools/verify.sh                         # 仓根单入口：契约 + 发布面 + 发布扫描 + typecheck（--tests 再加逐包用例数对账）
npm install                                  # 一次装全部 workspace（含 workspace 互相链接）
npm run test -w pi-mailbox                   # 单包验证（-w 用目录名或包名）
node pi-mailbox/bin/contract-check.mjs       # 跨仓契约 gate（monorepo 里能真跑）
bash .pi/plans/monorepo-20261206/release.sh --dry-run   # 发布面自检（真发用 --publish）
```
```

- 注册表 SSOT：`/home/xuqianhui/pi-plugins/registry.tsv`（一行一个项目，改这里而不是改本文件）
- 目录即入口：`ls ~/pi-plugins` 就是全部项目（**monorepo**：一个 git 仓 `xiaquwan1001/pi-plugins`，每个子目录仍是独立 npm 包）
- `registry.tsv` 的 `legacy` 列记着原位软链，核对：`pi-plugins legacy`

## 按来源分类（原创 / fork / 附属 / 仅参考）

| 来源 | 项目 | 说明 |
|---|---|---|
| 原创 | **pi-agent-handoff** | — |
| 原创 | **pi-wechat-gateway** | — |
| 原创 | **pi-context-readout** | — |
| 原创 | **pi-file-write-guard** | — |
| 原创 | **pi-web-search-local** | — |
| 原创 | **pi-mailbox** | — |
| 原创 | **pi-session-integrity** | SESSION_INTEGRITY 取代单写者锁 |
| 原创 | **pi-auto** | — |
| 原创 | **pi-reload-queue** | — |
| 原创 | **pi-plugin-kit** | — |
| 原创 | **mcp-stdio-server** | — |
| 原创 | **pi-plugins-ecosystem** | — |
| 原创 | **pi-undo-stack** | — |
| 原创 | **pi-peer-agent** | — |
| 仅参考 | **pi-hub-status** | 本机未安装，只读 /hub 的配套 |

计数：原创 14、fork 0、附属 0、仅参考 1。
口径：**原创** = 自己写的独立实现；**fork** = 已有上游仓的分支；**附属** = 缺父插件就没意义；**仅参考** = 留档/已被别处取代，不再单独生效。

## 自研插件（6）

| 项目 | 作用 | 装在哪 | 状态 | 物理路径 / 仓库 | 原位软链 |
|---|---|---|---|---|---|
| **pi-agent-handoff** | session_handoff：写自包含 brief、自动换新会话、brief 落盘、新会话首句默认是指针（`kickoffMode:"pointer"`；带 `【pi:handoff:kickoff】` 标签；audit.log 写 `goal`（≤200 字符，与 hub `links[<id>].goal` 对账））。pi-subagents 换会话提示由**上游 sessionSwitch** 决定，不再打补丁：本机 settings.packages 暂时钉 `~/work/pi-subagents-7db673d4`（含 #3383；上游发版后切回 `npm:pi-subagents`），`extensions/subagent/config.json` 的 `sessionSwitch.timeoutAnswer=take` + `promptTimeoutMs=5000`；上游不支持时只读探测+提示，不写别人的安装/env；用例 136（+6 skip：live hub 联调 / 无 pi 宿主等按环境跳过；另 2 条 kickoff 固定开销预算） | settings.json: ../../pi-plugins/pi-agent-handoff ; npm:pi-agent-handoff@0.12.0 | 活跃 0.12.0（0.12.0 = 发布面收窄：`./handoff-api` 零消费方摘掉（源码保留）+ 新增 `HANDOFF_API_VERSION=1`（注册/查找都指它）；0.11.0 = 0.11.0 = kickoff 简洁模式 `kickoffMode:"pointer"`（brief 全文落盘，kickoff 只给路径 + 「先规划、动手前读一遍」；`full` 是逃生门）+ 审计加 kickoffMode/kickoffBytes/briefFile + hub 非本机端点退回全文 + 归档名内容寻址（幂等键仍命中）；0.10.4 = repin kit 0.6.1 + src/providers/ 重构与 brief.ts 随包发布；0.10.3 = settle 派发权改 kit claimSettleDispatch 仲裁（同周期被抢先就不发、不清 pending，落 deferred 审计，下周期重试）+ repin kit 0.6.0；0.10.2 = 入口 AGENT_DIR 只走 agentDirFromEnv（原在它前面再 trim 一遍 ⇒ `"~"` 一处字面量一处家目录）；0.10.1 = agentDirFromEnv 的家目录/~ 展开改走 kit expandHome/agentDir；0.10.0 = session_handoff 收 done/todo/human（机械 brief + briefSource 审计）；0.9.2 = kickoff 不再 await + lateConfirm 兜底：换手成功不再被 newSession 90s 上界判成超时并回滚） | `~/pi-plugins/pi-agent-handoff`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-agent-handoff | `~/pi-agent-handoff` |
| **pi-context-readout** | **纯测量、不催办**：`context_usage` 工具 + `/context` 命令 + 底栏 40/60/80% 阈值标记（按当前读数现算，读数掉回线下即消失）。0.1.5 起删掉 turn_end/agent_before_settle 自动注入与 PI_CONTEXT_READOUT_ADVICE —— 交接线催办只归 pi-auto 一个主人；用例 15 | settings.json: ../../pi-plugins/context-meter ; npm:pi-context-readout@0.1.8 (原 pi-context-meter：npm 包名/GitHub 仓名都已改名，本地目录仍叫 context-meter) | 活跃 0.1.8（0.1.8 = 文档与已发布包对齐后重发，代码无变化） | `~/pi-plugins/context-meter`<br>github.com/xiaquwan1001/pi-plugins/tree/main/context-meter | `-` |
| **pi-file-write-guard** | 拦住「read 截断后 write 全量覆盖」、未读就写、覆盖别人后改；含 bash 变异拦截（0.4.0 起默认 block；临时根 = $TMPDIR + /tmp + /var/tmp）；图片读不按截断处理（0.4.1）；用例 87 | settings.json: ../../pi-plugins/pi-file-write-guard（2026-12-05 从 extensions 软链迁入） ; npm:pi-file-write-guard@0.4.4 | 活跃 0.4.4（0.4.4 = bash 面（`src/bashface.ts` + `PI_WRITE_GUARD_BASH`）随包发布 + repin kit 0.6.1；0.4.3 = repin kit 0.6.0；description 与 README 的 env/默认值对齐后重发，代码无变化） | `~/pi-plugins/pi-file-write-guard`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-file-write-guard | `~/pi-file-write-guard` |
| **pi-session-integrity** | 会话「一个写者」守卫（不复制历史、不持锁、不拦输入）：0.5.0 加主人指针 `session-integrity/owners/<key>.owner.json`（O_EXCL 建，pid+starttime+45s 心跳，死主可接管），抢不到的进程登记为 follower（算不上写者、不触发告警）；0.6.0 起打开会话=viewer（指针 mode 两态：viewer→首写升 owner），viewer 不算写者、只有 viewer 的会话不算冲突（fail-open），`readOwner` 带 mode、新增 `readOwnerMode`，CORE_API_VERSION 仍为 3，CLI `owner <session> --json` 给 hub 用；claim 心跳 + /proc 写 fd 检测；硬信号时一条告警 + 分歧点快照 + 拒绝切进「别人正在写」的会话；命令 `/session-integrity` `-check` `-fork` `-conflicts` `-legacy` `-audit`；0.6.0 另有活 viewer 首写接管（发送即接管）与心跳指针重建（删/被接管后重建，失败降 follower 只提示一次，避免 hub 见 no-pointer 再 spawn）；降 follower 后每 4 拍退避重试（接管者让位后自行回 viewer）；同进程 `/resume` 同一文件不再把已升 owner 的指针降回 viewer；用例 62 | settings.json: ../../pi-plugins/pi-session-integrity ; CLI: bin/pi-session-integrity.mjs (本机入口 ~/.pi/agent/bin/pi-session-integrity 软链本仓) ; npm:pi-session-integrity@0.7.0 | 活跃 0.7.0（0.7.0 = 新增 `SESSION_INTEGRITY_API_VERSION=3`（旧名 `CORE_API_VERSION` 同值 alias）+ C21 快照重生；0.6.1 = 0.6.1 = repin kit 0.6.1（无行为变化）；0.6.0 = 打开=viewer（指针 mode 两态）：session_start 先以 mode:"viewer" 建/刷 owners/<key>.owner.json（外部 hub 看得见人、不 spawn；字段与 45s TTL/15s 心跳不变），首次真的写（agent_start / 显式写命令 / 修尾）才把同一文件升为 mode:"owner"（token 校验 + 原子写）；viewer 不计入写者（claimIsWriter 读指针态），session_shutdown 时 viewer 删指针、owner 照旧让位；首写遇活 viewer 指针可接管（换 token 升 owner，原 viewer 降 follower），心跳发现指针被删/被接管按角色重建、失败降 follower 只提示一次，此后每 4 拍退避重试重建（接管者让位后能自己回 viewer，避免 hub 见 no-pointer 再 spawn）；同进程再 session_start 不把已升 owner 的指针降回 viewer；0.5.7 = repin kit 0.6.0 + proc.mjs 判活改走 kit pidAlive/procStart（口径不变）；0.5.6 = core-loader 的 agentDir 判据改走 kit agentDir（原手抄且不 trim：env 带空白时扩展与副本算到两个目录）；0.5.5 = 依赖 repin kit 0.5.0） | `~/pi-plugins/pi-session-integrity`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-session-integrity | `-` |
| **pi-undo-stack** | **`/tree` 的快捷入口**（同一套原生 navigateTree 导航）：`/undo`（alt+u）栈式撤回当前分支最后一条 user 消息并回填编辑器，可连按逐级回退（含首条消息：回根由宿主 resetLeaf + 刷新内存视图）；被撤轮次仍在会话树里用 /tree 找回；不做 redo、不回滚文件副作用；用例 14 | settings.json: ../../pi-plugins/pi-undo ; npm:pi-undo-stack@0.1.6 | 活跃 0.1.6（0.1.6 = 文档对齐后重发，代码无变化） | `~/pi-plugins/pi-undo`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-undo | `-` |
| **pi-peer-agent** | 把「在一个项目里拉起一个**完全对等**的平级 pi 会话（另一个 pi 进程，不是 subagent、不是子会话）」做成多个插件共用的调用点：进程内 provider + 纯 node JSON CLI + 工具 `spawn_peer_session` + 命令 `/spawn` + 同 cwd 后来者通报。只做「拉」，不做调度/投递/名单；不新造白名单（只读 `takeover/allow.json`）；v1 传输只走 hub 的 `POST /v1/handoff`，hub 不可达就是明确失败（local/tmux 是 P2）；不参与 settle 派发。消费方：`mailbox-send --spawn-if-missing`、`handoff-watch`；pi-auto 明确不在会话内 spawn；用例 53（+0 skip）；**已发布 npm latest=0.3.0**（2026-12-14，`npm-pub view` 复核 + tarball 200）；旧名 `pi-session-spawn` 5 个版本已 deprecate（unpublish 被 token 策略 403 挡：bypass-2FA granular token 不允许 DELETE，与 12-08 的结论一致） | settings.json: ../../pi-plugins/pi-peer-agent ; npm:pi-peer-agent@0.3.0 ; CLI: bin/pi-peer-agent.mjs (本机入口 ~/.pi/agent/bin/pi-peer-agent 软链本仓) | 活跃 0.3.0（0.3.0 = **改名强调「对等」：`pi-session-spawn` → `pi-peer-agent`**（包名/目录/CLI/bin/扩展入口；运行期契约名不改：provider 符号 `pi.session.spawn.provider`、`PI_SESSION_SPAWN_*`/`PI_SPAWN_*`、状态目录 `state/session-spawn/**`、工具 `spawn_peer_session`、命令 `/spawn`）+ **后来者通报**：同 cwd 又起一个平级会话时，先起的那个收到 pi 自定义消息（`customType:pi-peer-agent:peer`、不带 triggerTurn；空闲时不传 deliverAs ⇒ 当场落进会话/显示，忙时 `deliverAs:nextTurn` 排到下一条用户输入；**不走 sendUserMessage**），正文只有后来者的加入时间 + pid；两条路径按 pid 去重（spawn 成功时写方直接落点名件 `state/session-spawn/peer-notices/<pid>/`，以及 presence 名册同 cwd 新条目）；基线邻居/自己/别的 cwd/hub dedupe 都不报；开关 `PI_SESSION_SPAWN_PEER_NOTICE=off`、间隔 `PI_SESSION_SPAWN_PEER_POLL_MS`（默认 5 s）；结果带可选 `peersNotified`；用例 48→53；0.2.0 = `./api` 零消费方摘掉 + `SPAWN_API_VERSION=1`（旧名 alias）+ `resolveSpawnProvider()` 区分 no-provider / version-mismatch；0.1.3 = 派活面口径写进 promptGuidelines+README（跨仓用 spawn_peer_session，别用 subagent 带外部 cwd） | `~/pi-plugins/pi-peer-agent`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-peer-agent | `-` |

## 本机扩展（2）

| 项目 | 作用 | 装在哪 | 状态 | 物理路径 / 仓库 | 原位软链 |
|---|---|---|---|---|---|
| **pi-web-search-local** | 多后端联网搜索/抓取（扩展与 MCP 共用同一套实现）（Firecrawl/Brave/Exa/Tavily/BrightData/AnySearch）+ 本地 Firefox 渲染兜底；jiti 仅为 MCP/bin 加载 node_modules 下 .ts 的声明依赖（无 pi 安装树回退）；用例 49（+1 条 live 连通性用例按环境 skip） | settings.json: ../../pi-plugins/web-search ; npm:pi-web-search-local@0.4.0 ; MCP: mcp.json 的 web-search（direct，3 tools） | 活跃 0.4.0（0.4.0 = `./tools` 零消费方摘掉（源码保留）；0.3.7 = 0.3.7 = repin kit 0.6.1（无行为变化）；0.3.6 = repin kit 0.6.0 + mcp-stdio-server 0.2.3；0.3.5 之后改的 README 随本版进包，代码无行为变化） | `~/pi-plugins/web-search`<br>github.com/xiaquwan1001/pi-plugins/tree/main/web-search | `-` |
| **pi-mailbox** | 外部脚本（收尾/watchdog/只读跟随）给正在跑的交互会话递一句话，文件信箱 + presence 名册（0.6.2 起清死 pid 名册文件）；支持 expiresAt 拦截过期件；投递时给未带标签的件加 `【pi:mailbox】`（来源标签，12-10）；0.4.0 起投递时机默认 steer（下一个窗口就插，不等整轮收尾）；contract 出口 pi-mailbox/contract 为纯 .mjs（mailboxRoot/writeMessage/readPresence/原子写/日志轮转），历史复用方已退役（2026-12-07）；pi-auto 1.x 换会话扣交接件的兼容读侧标 legacy-only（1.x 会话仍可能共存，不删代码）；0.9.1 自投闸：`--list` 标本会话 / `--all` 默认跳过自己 / `--pid` 指自己拒绝（判据=ppid 链上 comm=pi 的祖先，不猜 cwd）/ `--include-self` 放行；**2026-12-11 可寻址身份（contractVersion 1→2，未提交）**：presence 加可选 `labels`/`procStart`，`-C` 降级为范围（歧义门按自投过滤**前**计数，同 cwd >1 ⇒ exit 3 零件），新增 `--to/--to-role/--session-id`，写方盖 `toPid/toSessionId/toLabel`、读方 `wrongRecipientReason()` 校验并扣 `.wrong-recipient`；用例 138 | settings.json: ../../pi-plugins/pi-mailbox ; npm:pi-mailbox@0.11.1 ; CLI: bin/mailbox-send (本机入口 ~/.pi/agent/bin/mailbox-send 软链本仓) | 活跃 0.11.1（0.11.1 = 跟随 `pi-session-spawn` → `pi-peer-agent` 改名：`bin/mailbox-send` 的 `--spawn-if-missing` 默认 CLI 名改 `pi-peer-agent`（协议/字段/contractVersion 不变）；0.11.0 = 新增 `MAILBOX_API_VERSION=2`（旧名 `CONTRACT_VERSION` 同值 alias；`addressing` 保留为读方唯一入口）；0.10.5 = 0.10.5 = 补发 bin/contract-check.mjs 的 C26 换数据源（CI 矩阵唯一真源 = scripts/ci-matrix.json + 「ci.yml 不许再写静态 include」副判据；0.10.4 的 tarball 里是旧实现 ⇒ --content 长期红）+ 0.10.4 = 弃用登记表 `src/deprecations.mjs`（6 项 legacy 面，1.0.0 移除；README「弃用与不兼容预告」+ contract.md §9）+ `pi-mailbox/addressing` 随包发布 + repin kit 0.6.1；0.10.2 = repin kit 0.6.0；contract.md 路径锚改 `<root>` + contract-check C20 结构性匹配；0.10.1 = boot/bootSession 判据统一走 kit bootMarker（补认 PI_AUTO_SESSION_ID、trim）；0.10.0 = 可寻址身份：presence labels + --to/--to-role/--session-id；-C 降级为范围（同 cwd >1 即 exit 3）；写入 toPid/toSessionId/toLabel + 读侧 wrongRecipientReason 扣件；contractVersion 1→2） | `~/pi-plugins/pi-mailbox`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-mailbox | `-` |

## 配套工具（6）

| 项目 | 作用 | 装在哪 | 状态 | 物理路径 / 仓库 | 原位软链 |
|---|---|---|---|---|---|
| **pi-wechat-gateway** | **独立 npm CLI + 服务，不是 pi 插件**：一条微信通道多会话（iLink 长轮询/路由/[slug] 引用）；入站只有 stateDir/inbox-queue 一条路（0.5.0 删掉 PI_WECHAT_DELIVER=mailbox 投递与 pending 补投，不依赖 pi-mailbox）；`pi-wechat-gateway mcp` 提供 wechat_send/wechat_pull/wechat_status；入站 `【pi:wechat:in】` 前缀（人的话走通道，kind=in）+ 积压年龄 + 免打扰/合并/重试；bin 为 .mjs 包装器（Node 拒绝剥离 node_modules 下 .ts）；单元按本机 node/包根渲染（不再带本机路径），首装自检 ExecStart + linger 引导，退出码 0/2/3/4/78；用例 93（+1 条 live 联调用例按环境 skip） | systemd user: pi-wechat-gateway.service（模板渲染 ExecStart，首装后 loginctl enable-linger $USER）; npm:pi-wechat-gateway@0.8.7 ; MCP: mcp.json 的 wechat（enabled:true，入站由 wechat_pull 拉取） | 活跃 0.8.7（0.8.7 = README 随包发布 + repin kit 0.6.1；0.8.6 = 出站失败归因 context_token 过期（ret=-2 prepare failed ⇒ reason=context-stale + hint，status/wechat_status 新增 context.tokenAgeSec/stale，失败落 context-stale.json、成功清除）+ README 定「本仓=唯一真源、hub 只经 CLI/outbox 消费」；0.8.5 = repin kit 0.6.0 + mcp-stdio-server 0.2.3（slug 改自有语义、state-file 原子写走 kit，均在 0.8.4 之后才进包）；0.8.4 = mailboxRoot 的 `~` 与默认家目录改走 kit expandHome（`HOME` trim 后优先；仍不跟 `PI_CODING_AGENT_DIR`），删本地 expandHomeTilde；0.8.3 = 依赖 repin kit 0.5.0；0.8.2 = 12-11 加 `pi-package` keyword + `skills/wechat-gateway`；0.8.1 因 tarball 缺失半发布而跳过） | `~/pi-plugins/pi-wechat-gateway`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-wechat-gateway | `-` |
| **pi-auto** | **启动面 = `the hub project boot`**（外部项目 `~/pi-hub-suite`，按 boot-sessions.json 开会话；本包只驱动自己所在会话）。只做会话内无人值守：auto_switch 开关/idle 轻推/交接线提醒/夜间提醒 + auto_timer/auto_bg（`auto_bg` 带超时保底）。2.0：kit+policy+units 单元化（units 间零 import、分层机检），自唤醒用 pi 原生 sendUserMessage（不再当信箱写方，不装 pi-mailbox 也能被叫醒）；1.0 已删服务侧（CLI/daemon/lib.sh/tmux/plan.json/retired），跨天到点提醒用 systemd timer + mailbox-send；**boot-brief**：`PI_HUB_BOOT=1` 的开机会话由本包消费首轮简报（`.pi/boot/INBOX.md` 认领-rename + `.pi/boot/pointers` 指针，不拉会话、不解析项目文法）；**2026-12-11**：交接入口唯一化（`auto_switch` 去 `handoff`，保留一个发布周期 deprecated alias；交棒只走 `session_handoff`）+ 等待件按会话归属（`TimerEntry/BgJob` 加 `sessionId/origin`、v2 信封带 `procStart`；`/new` 无血缘不继承、`new(parentSession)`/`fork` 收养、`reload`/`resume` 继承；`off` 清本会话保留 shared；`shutdown` 仅 quit 删 state）；用例 174 | settings.json: ../../pi-plugins/pi-auto ; npm:pi-auto-unattended@4.0.1 | 活跃 4.0.1（4.0.1 = 修 `auto_bg` 退出码读窗口：rc 文件「先截断后写」的空文件不再当成 rc=""（新增 `readJobRc`，空=还没写），用例 173→174；4.0.0 = `./contract` 零消费方摘掉 + provider 版本失配改报 `version-mismatch:<got>:<want>`（原来说成「没加载」）+ 镜像常量 `HANDOFF_PROVIDER_API_VERSION`；用例 170→173（+1 = 假网关写盘顺序的结构不变量用例，2026-12-14）；3.4.1 = 3.4.1 = repin kit 0.6.1（无行为变化）；3.4.0 = 开机会话干完播报接微信通道（`PI_HUB_BOOT=1` 的 `auto_switch off` spawn 网关 CLI 发一条 ≤5 行摘要，sessionId 幂等，网关不可用/超时/失败不改 off 语义）；未发布：v1 老等待件退休（不再按时间窗猜归属）；3.3.0 = 首发（repin kit 0.6.0）；轮内 `sleep` 探针 `PI_AUTO_SLEEP_PROBE=off／notify／block`（默认 off = 旧行为）+ 裸 `off` 早收工提示 + 交接提醒文案；3.2.2 = auto_bg 的 timeout 时长不再被两次时钟读数吃掉 1 ms（300ms→299）；3.2.1 = audit.log 轮转改 kit rotateLogUnique（唯一名 .<pid>，多会话不再互相覆盖）+ 家目录口径改 expandHome；3.2.0 = 交接入口唯一（auto_switch 去 handoff，alias 一周期）+ 等待件按会话归属（TimerEntry/BgJob sessionId·origin、v2 信封、off 清本会话、shutdown 仅 quit 删 state）；单入口 + 单元化；自唤醒走 pi.sendUserMessage；唤醒文案统一带来源标签 `【pi:auto:<kind>】`，12-10；3.1.1 起超时保底杀进程组前核 procStart 身份；3.1.2 加 `PI_AUTO_HANDOFF=manual`：off 会话也把交接线递进 agent；3.1.3 加 `off` 的 `next/todo/human`：收工写 `state/auto/next/<sha8>.json` 意图 marker，由 `~/.pi/agent/bin/handoff-watch`（systemd timer）接手） | `~/pi-plugins/pi-auto`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-auto | `~/.pi/boot-agents` |
| **pi-reload-queue** | 把「忙时想 /reload」的意图排队：命令 /reload-later（别名 /rl）、快捷键 ctrl+shift+r、工具 reload_runtime；空闲立即 ctx.reload()，忙时只登记一次并在 agent_settled 后派发命令兑现（去重 + 底栏 reload queued）。内置 /reload 在 busy 时只 warn 且命令文本已被吃掉，扩展抢不到同名命令；用例 20 | settings.json: ../../pi-plugins/pi-reload-queue ; npm:pi-reload-queue@0.2.0 | 活跃 0.2.0（0.2.0 = `./queue` 零消费方摘掉（源码保留）；0.1.7 = 0.1.7 = repin kit 0.6.1（无行为变化）；0.1.6 = settle 派发权改 kit claimSettleDispatch 仲裁（被抢先就不 take，落 dispatch-deferred 审计，下周期重试）+ repin kit 0.6.0；0.1.5 = 审计轮转改 kit rotateLogUnique + repin kit 0.5.0） | `~/pi-plugins/pi-reload-queue`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-reload-queue | `-` |
| **pi-plugin-kit** | 零宿主依赖、零状态的叶子工具包：agentDir/expandHome/readJson/writeJsonAtomic/rotateLog/rotateLogUnique/procStart/pidAlive/shellQuote/once/localDate/inChildProcess/bootMarker/sessionIdentity/deliverAsOf/claimSettleDispatch。`/proc` stat 解析与原子 JSON 写（`writeJsonAtomic`，支持 `mode`）都只在这里出现，gate（`.pi/plans/plugin-audit-20261208/gate.sh --lane kit`）按「同文件 writeFileSync+renameSync 成对形状」机检防回流；唯一白名单是 `pi-mailbox/src/contract.mjs`（对外契约出口，被外部仓直接 import 的纯 .mjs，不能加 kit 依赖 ⇒ 第二真源而非重复）。pi-auto 两处 store 与 `pi-session-integrity/src/paths.mjs` 已于 2026-12-08 迁入。各包只留薄层；用例 44 | npm:pi-plugin-kit@0.6.1 ; workspace 内部依赖: pi-auto / pi-agent-handoff / pi-mailbox / pi-reload-queue / pi-file-write-guard / pi-session-integrity / pi-wechat-gateway / web-search（各包 dependencies 精确 pin 0.6.1；不是插件、不进 settings.json；先发本包再发消费包） | 活跃 0.6.1（0.6.1 = mergeBatchHeader 抬头精简（55→42 字符，随包发布）；0.6.0 = 12-12 加 claimSettleDispatch（settle 派发仲裁：同一 settle 周期只许一个派发者，槽挂 globalThis symbol）；0.5.0 = 12-11 加 rotateLogUnique/expandHome（多进程同写轮转与家目录口径）；0.4.0 = 2026-12-08 首发；12-09 加 mergeBatch；12-10 加消息来源标签 notifyTag/parseNotifyTag/tagMessage；12-11 加 inChildProcess/bootMarker/sessionIdentity/deliverAsOf） | `~/pi-plugins/pi-plugin-kit`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-plugin-kit | `-` |
| **mcp-stdio-server** | stdio MCP 骨架（零宿主 import）：换行分帧（容忍 \r、UTF-8 跨 chunk）、JSON_RPC_ERROR_CODES、initialize 版本协商 + ping/tools/list/tools/call 分发；两个 bin 只留各自工具表，协议版本仍由 contract-check C18 与已装 pi-mcp 对拍；用例 19 | npm:mcp-stdio-server@0.2.3 ; workspace 内部依赖: pi-wechat-gateway / web-search（各包 dependencies 精确 pin 0.2.3；不是插件、不进 settings.json；先发本包再发消费包） | 活跃 0.2.3（0.2.3 = 文档对齐后重发，代码无变化；2026-12-08 首发 npm） | `~/pi-plugins/mcp-stdio-server`<br>github.com/xiaquwan1001/pi-plugins/tree/main/mcp-stdio-server | `-` |
| **pi-plugins-ecosystem** | **生态入口（不是功能插件）**：让「只装了部分包」的机器看见全貌并补齐——`catalog.json` 是随包发布的数据（版本/种类 entry／plugin／tool／lib/tier core／optional／lib/依赖关系），`pi-ecosystem status` 按 `settings.json` 的 packages 对包名比对出已装/未装，`add --tier core` 打印 `pi install` 行（`--run` 才执行），`doctor` 查死路径/版本落后/依赖不在（有 fail 时 exit 1）；会话内 `/ecosystem` 只读。零运行时依赖（引导件不能依赖尚未安装的 kit）。用例 21 | npm:pi-plugins-ecosystem@0.2.2（本机未安装，按需 `pi -e npm:pi-plugins-ecosystem` 看全貌） | 活跃 0.2.2（0.2.2 = catalog 再刷（pi-auto-unattended 4.0.1，纯数据面）；0.2.1 = 改名跟进的 catalog/README 刷新（peer agent 0.3.0，纯数据面）；0.2.0 = `./status` 零消费方摘掉（`./catalog` 保留）+ catalog 版本随本批刷新；0.1.1 = 0.1.1 = README 把「元包形态」的实测结论写准（依赖资源永不自动加载；docs 要求手写 node_modules 路径，500 抽样里 3 个发布者这么做，但路径是手抄且与单独安装双载），代码无变化；首发 0.1.0：：生态入口——catalog.json 列全部 15 个包（版本/kind/tier/依赖）+ 只读 `pi-ecosystem list／status／doctor／add` CLI + `/ecosystem` 命令 + skill `pi-plugins-catalog`；**不做 bundle**：实测元包只写 dependencies 时 pi 不加载依赖资源，改指 ./node_modules 又与单独安装双载，故形态=目录+安装器） | `~/pi-plugins/pi-plugins-ecosystem`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-plugins-ecosystem | `-` |

## 加载顺序（谁在真正生效，refresh 时现读）

1. `settings.json` 的 `packages`（12）：`../../pi-plugins/context-meter`、`../../pi-plugins/pi-agent-handoff`、`../../pi-plugins/pi-auto`、`../../pi-plugins/pi-undo`、`../../pi-plugins/pi-mailbox`、`../../pi-plugins/web-search`、`../../pi-plugins/pi-file-write-guard`、`../../pi-plugins/pi-session-integrity`、`npm:@pi-archimedes/sudo@2.16.0`、`../../pi-plugins/pi-reload-queue`、`git:git@github.com:nicobailon/pi-subagents`、`../../pi-plugins/pi-peer-agent`
2. `~/.pi/agent/extensions/` 自动加载（1）：（无软链）
   目录内的非软链件（本地件/补丁/备份，不来自本仓）：`subagent`
3. `~/.pi/agent/local-packages/`：（目录不存在；只有 pi install 装本地包时才创建）
4. 不在这三处的（`pi-archimedes` 分支）只做源码维护，运行时装的是 npm 版或打过补丁的 dist

## 在入口目录里看/续这些会话

`cd ~/pi-plugins && pi --resume`（= `pi-plugins resume`）看到的就是这些会话。
相关会话的**实体文件**都在 pi 为这个目录生成的会话库 `~/.pi/agent/sessions/--home-xuqianhui-pi-plugins--/`（清单：同目录 `.pi-plugins-sessions.json`）。

**原目录不留软链**（本仓有 `.no-backlinks` 哨兵）：这些会话只在本目录的 `pi --resume` 里出现，外部同名软链已在 refresh 时清掉，还原清单 `.pi-plugins-outside-links.json`。

- 注意：会话文件里的 cwd 仍是原目录（多半是 `~`），续跑时工具上下文按原路径走
- 只想看清单不切会话：`pi-plugins sessions <项目> [-p]`
- 搬不动的例外：子代理 run 目录内的 `session.jsonl` 不动（父会话要靠它续跑）

## 相关会话

- 相关性判定：会话正文里出现该项目的**入口路径**或 registry `legacy` 列的原位路径（含 `/home/xuqianhui1001/` 旧家目录变体）≥2 次
- 换新机/搬迁前的老会话靠 legacy 路径才认得出来：新增项目时 `legacy` 列旧路径要填准
- 收藏清单与文档对账：`sessions.md` 列出的都是已物理收藏的（含本期没进项目 top-8 的那批）；末尾带 `⤬未收藏` 的是夜间 runner / 子代理转写件，只列表不搬
- 按项目分组的会话清单：[`sessions.md`](./sessions.md)（自动生成）
- 全库检索：`pi --resume` 的 picker（标题/项目，ctrl+s 排序）、`sess <关键词>`（正文，慢）
