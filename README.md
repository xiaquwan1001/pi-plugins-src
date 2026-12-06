# 本机 pi 插件 / 扩展 统一入口

自己和深度改过的 [pi](https://pi.dev) 插件/扩展的**唯一物理位置**就在这里；老路径（`~/pi-*`、`~/.pi/agent/extensions/*`、`~/.pi/boot-agents`）全部保留为软链，所以记忆/技能/AGENTS.md/systemd 里的旧引用照旧能用。

```bash
pi-plugins            # 总表（含安装方式 / 版本 / 相关会话数）
pi-plugins path loop  # 模糊匹配名字 -> 打印绝对路径（cd 过去）
pi-plugins sessions   # 每个项目哪些会话做过它
pi-plugins doctor     # 路径 / git 状态 / settings.json 接线体检
pi-plugins refresh    # 改完 registry.tsv 重建本文件 + sessions.md，并把新会话实体搬进来
pi-plugins resume     # 在入口目录里 pi --resume（下面这些会话已在列表里）

```bash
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
| 原创 | **pi-auto** | — |
| 原创 | **pi-session-lock** | core 由 pi 扩展与 pi-hub 共用 |
| 原创 | **pi-session-follow** | 2026-12-06 从 pi-session-lock 拆出 |

计数：原创 9、fork 0、附属 0、仅参考 0。
口径：**原创** = 自己写的独立实现；**fork** = 已有上游仓的分支；**附属** = 缺父插件就没意义；**仅参考** = 留档/已被别处取代，不再单独生效。

## 目录里未登记在册的条目

- `.git` — （未写说明）
- `.github` — （未写说明）
- `.gitignore` — （未写说明）
- `.no-backlinks` — 哨兵：不在原 session slug 目录留软链
- `.pi` — 本目录的 pi 项目元数据
- `README.md` — 生成产物：总表 + 来源分类 + 加载顺序
- `__pycache__` — （未写说明）
- `archive` — 归档区（只读留档，不是插件；索引见 archive/README.md）
- `build.py` — 本文件生成器（registry.tsv -> README.md / sessions.md）
- `node_modules` — （未写说明）
- `package-lock.json` — （未写说明）
- `package.json` — （未写说明）
- `pi-budget` — 兼容软链 -> ~/host-budget（宿主机资源调度，2026-12-05 迁出，非插件）
- `registry.tsv` — 注册表 SSOT
- `sessions.md` — 生成产物：按项目分组的会话清单

## 自研插件（5）

| 项目 | 作用 | 装在哪 | 状态 | 物理路径 / 仓库 | 原位软链 |
|---|---|---|---|---|---|
| **pi-agent-handoff** | session_handoff：写自包含 brief、自动换新会话、brief 当新会话首句 | settings.json: ../../pi-plugins/pi-agent-handoff | 活跃 0.2.0 | `~/pi-plugins/pi-agent-handoff`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-agent-handoff | `~/pi-agent-handoff` |
| **pi-context-readout** | context_usage 工具 + /context + 40/60/80% 自动注入实测读数（替代模型自估上下文） | settings.json: ../../pi-plugins/context-meter ; npm:pi-context-readout@0.1.4 (原 pi-context-meter：npm 包名/GitHub 仓名都已改名，本地目录仍叫 context-meter) | 活跃 0.1.4 | `~/pi-plugins/context-meter`<br>github.com/xiaquwan1001/pi-plugins/tree/main/context-meter | `-` |
| **pi-file-write-guard** | 拦住「read 截断后 write 全量覆盖」、未读就写、覆盖别人后改；含 bash 变异告警 | settings.json: ../../pi-plugins/pi-file-write-guard（2026-12-05 从 extensions 软链迁入）；npm:pi-file-write-guard@0.3.3 | 活跃 0.3.3 | `~/pi-plugins/pi-file-write-guard`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-file-write-guard | `~/pi-file-write-guard` |
| **pi-session-lock** | 单会话单写者建议锁（只做锁）：core.mjs 一份实现（pi 扩展与 pi-hub 共用）+ 死锁/孤儿锁回收（pruneLocks、releaseClaimed、/session-lock-gc）；冲突时组合 pi-session-follow（只读跟随）/ lib/fork.mjs（fork+重放，0.7.1 吸收已删除的 pi-session-fork）；paseo/hub 按轮持锁与让锁；/session-lock 查状态 | settings.json: ../../pi-plugins/pi-session-lock ; npm:pi-session-lock@0.7.1 (仅依赖 pi-session-follow；fork+重放已并入 lib/fork.mjs) | 活跃 0.7.1 | `~/pi-plugins/pi-session-lock`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-session-lock | `~/.pi/agent/extensions/session-lock.ts` |
| **pi-session-follow** | 只读跟随另一个进程正在写的 pi 会话：增量 tail session.jsonl（(ino,size) 判重扫、只吃完整行、只还原当前分支）、pi-tui 文本浮层、输入经 pi-mailbox 转给持有者；不持锁、不写被跟随会话。库接口 pi-session-follow/read／mailbox／overlay／target，pi-session-lock 的 /session-lock-follow 复用读取面 | 依赖: pi-session-lock（本地 node_modules 软链；单独安装则启用 /follow） ; npm:pi-session-follow@0.1.1（0.1.1 修只读跟随浮层退出崩溃） | 活跃 0.1.1 | `~/pi-plugins/pi-session-follow`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-session-follow | `-` |

## 本机扩展（2）

| 项目 | 作用 | 装在哪 | 状态 | 物理路径 / 仓库 | 原位软链 |
|---|---|---|---|---|---|
| **pi-web-search-local** | 多后端联网搜索/抓取（扩展与 MCP 共用同一套实现）（Firecrawl/Brave/Exa/Tavily/BrightData/AnySearch）+ 本地 Firefox 渲染兜底 | settings.json: ../../pi-plugins/web-search ; npm:pi-web-search-local@0.3.0 ; MCP: mcp.json 的 web-search（direct，3 tools） | 活跃 0.3.0 | `~/pi-plugins/web-search`<br>github.com/xiaquwan1001/pi-plugins/tree/main/web-search | `-` |
| **pi-mailbox** | 外部脚本（收尾/watchdog/微信网关）给正在跑的交互会话递一句话，文件信箱 + presence 名册；支持 expiresAt 拦截过期件；0.4.0 起投递时机默认 steer（下一个窗口就插，不等整轮收尾） | settings.json: ../../pi-plugins/pi-mailbox ; npm:pi-mailbox@0.4.1 ; CLI: bin/mailbox-send (本机入口 ~/.pi/agent/bin/mailbox-send 软链本仓) | 活跃 0.4.1 | `~/pi-plugins/pi-mailbox`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-mailbox | `-` |

## 配套工具（2）

| 项目 | 作用 | 装在哪 | 状态 | 物理路径 / 仓库 | 原位软链 |
|---|---|---|---|---|---|
| **pi-wechat-gateway** | **独立 npm CLI + 服务，不是 pi 插件**：一条微信通道多会话（iLink 长轮询/路由/[slug] 引用）；投递 PI_WECHAT_DELIVER=mailbox／queue（queue 不依赖 pi-mailbox presence）；`pi-wechat-gateway mcp` 提供 wechat_send/wechat_pull/wechat_status；入站【微信】前缀 + 积压年龄 + 免打扰/合并/重试；bin 为 .mjs 包装器（Node 拒绝剥离 node_modules 下 .ts） | systemd user: pi-wechat-gateway.service ; npm:pi-wechat-gateway@0.4.0 ; MCP: mcp.json 的 wechat（enabled:true，PI_WECHAT_DELIVER=queue，入站由 wechat_pull 拉取） | 活跃 0.4.0 | `~/pi-plugins/pi-wechat-gateway`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-wechat-gateway | `-` |
| **pi-auto** | 只做无人值守持续自动化：按 plan.json 拉起/保活会话（今日补充次日自清；auto_switch 续轮、abort/error 走 pi-mailbox 轻推；0.9.3 起首装默认 auto on + 守护进程缺位只提醒一次；夜间收尾/watchdog/wrapup 已退役）。预算/槽位工具已迁出到宿主机侧 ~/host-budget（非插件）；日志轮转 = scripts/trim-logs.sh + systemd/pi-auto-trim-logs.timer（追加型 logs/ 此前只增不减，245 MB→40 MB） | settings.json: ../../pi-plugins/pi-auto ; npm:pi-auto-unattended@0.11.5 ; systemd user: pi-auto.service | 活跃 0.11.5（src/contract 已按语义拆分） | `~/pi-plugins/pi-auto`<br>github.com/xiaquwan1001/pi-plugins/tree/main/pi-auto | `~/.pi/boot-agents` |

## 加载顺序（谁在真正生效，refresh 时现读）

1. `settings.json` 的 `packages`（9）：`npm:pi-subagents`、`../../pi-plugins/context-meter`、`../../pi-plugins/pi-agent-handoff`、`../../pi-plugins/pi-auto`、`../../pi-plugins/pi-mailbox`、`../../pi-plugins/web-search`、`../../pi-plugins/pi-file-write-guard`、`../../pi-plugins/pi-session-lock`、`npm:@pi-archimedes/sudo@2.16.0`
2. `~/.pi/agent/extensions/` 自动加载（1）：（无软链）
   目录内的非软链件（本地件/补丁/备份，不来自本仓）：`subagent`
3. `~/.pi/agent/local-packages/`：空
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
