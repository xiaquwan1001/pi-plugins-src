# pi-plugins

自研 [pi](https://pi.dev) 插件 / 扩展的源码（monorepo，每个子目录一个独立 npm 包）。

## 生态全貌：先装 `pi-plugins-ecosystem`

本仓一共 **27 个独立 npm 包**。只装了其中一两个时，装这一个就能看见全貌：

```bash
pi install npm:pi-plugins-ecosystem
pi-ecosystem list     # 全部包：版本 / 分层 / 装没装 / 一句话
pi-ecosystem status   # 本机装了哪些、还缺哪些（会话内 = /ecosystem）
pi-ecosystem add --tier core --run   # 补齐核心包；--run 才真的装
```

- **核心（无外部服务依赖，装完即用）**：`pi-mailbox`、`pi-auto-unattended`、`pi-auto-timer`、`pi-auto-bg`、`pi-agent-handoff`、`pi-context-readout`、`pi-file-write-guard`、`pi-session-integrity`、`pi-reload-queue`、`pi-undo-stack`、`pi-web-search-local`、`pi-pool-signal`、`pi-bash-timeout-guard`
- **可选（要先有外部服务）**：`pi-project-rules`、`pi-peer-agent`、`pi-taskboard`、`pi-hub-live-relay`、`pi-last-report`
- **依赖库（不要手装，随消费包带下来）**：`pi-session-inject`、`pi-source-gate`、`pi-auto-core`、`pi-auto-lease`、`pi-auto-boot`、`pi-bash-guard`、`pi-session-registry`、`pi-plugin-kit`

为什么不是「一个元包装全家」：pi 会安装包的 `dependencies`，但**不会加载**依赖包自己的 extensions/skills；要加载只能把 `node_modules/<包>/...` 逐条手写进 `pi` manifest，且与单独安装同一个包并存时会双载。所以入口做成「目录 + 安装器」，每个包保持独立发版。

## 全部包

| 目录 | npm 包 | 一句话 |
|---|---|---|
| `pi-agent-handoff` | `pi-agent-handoff` | session_handoff：写自包含 brief、自动换新会话、brief 落盘、新会话首句默认是指针；pi-subagents 换会话提示交由上游 sessionSwitch（本机钉带 #3383 的 fork，上游发版后切回）… |
| `pi-auto-unified/pi-auto` | `pi-auto-unattended` |  |
| `pi-file-write-guard` | `pi-file-write-guard` | 拦住「read 截断后 write 全量覆盖」、未读就写、覆盖别人后改；含 bash 变异拦截（dd/truncate 硬拦，sed/perl/redirect/tee 首次拦、之后 warn_after_block）；图片读不按截断处理… |
| `pi-mailbox` | `pi-mailbox` | 给正在跑的交互会话递消息（含 presence writer 入口，用户只需配置本包）：文件信箱 + 可寻址 presence 名册（pid/cwd/labels/session id）+ 过期件拦截… |
| `pi-plugin-kit` | `pi-plugin-kit` | 零宿主依赖、零模块级状态的叶子工具包（L0）：agentDir / expandHome / canonPath / readJson / fileMtimeMs / fileFingerprint / createFingerprintC… |
| `pi-reload-queue` | `pi-reload-queue` | 已退役（DEPRECATED：不再改活跃工具面，已从 settings.json 移除，不再加载）；原职责把「忙时想 /reload」的意图排队（/reload-later、/rl、ctrl+shift+r、reload_runtime… |
| `pi-session-integrity` | `pi-session-integrity` | 会话「一个写者」守卫（不复制历史、不持锁、不拦输入）：原子 owner 指针（首写者胜出）+ claim 心跳 + /proc 写 fd 检测 + follower 只读登记 + 分歧点快照；用例 82 |
| `pi-peer-agent` | `pi-peer-agent` | 拉起一个完全对等的平级 pi 会话（不是 subagent/子会话）：进程内 provider（pi.session.spawn.provider）+ JSON CLI + spawn_peer_session 工具 + /spawn + … |
| `pi-undo` | `pi-undo-stack` | `/tree` 的快捷入口（同一套原生 navigateTree 导航）：`/undo`（alt+u）栈式撤回当前分支最后一条 user 消息并回填编辑器，可连按逐级回退（含首条消息：回根由宿主 resetLeaf + 刷新内存视图）… |
| `context-meter` | `pi-context-readout` | 纯测量、不催办：`context_usage` 工具 + `/context` 命令 + 底栏 40/60/80% 阈值标记（按当前读数现算，读数掉回线下即消失）。 |
| `web-search` | `pi-web-search-local` | pi 薄适配包（通用核心拆到独立仓 ~/agent-utility/agent-tools/web-search-core）：多后端联网搜索/抓取（扩展与 MCP 共用核心实现：Firecrawl/Brave/Exa/Tavily/Brig… |
| `pi-plugins-ecosystem` | `pi-plugins-ecosystem` | 生态入口（不是功能插件）：catalog.json 随包发布全部包的 npm 名/种类/tier/依赖（不记版本）（由 registry.tsv 生成，--check 机检）… |

装任意一个：`pi install npm:<包名>`（本地检出则让 `<agent dir>/settings.json` 的 `packages` 指向该目录）。

## 包的可移植性契约（别人机器上应该怎么表现）

- **自包含**：tarball 里带全部运行代码；运行时依赖只有 `dependencies` 里声明过的 npm 包。宿主提供包（`@earendil-works/*`、`typebox`）只写 `peerDependencies`，绝不带副本（带副本会造出第二份类/注册表）。
- **环境无关**：不硬编码作者路径；配置只从 `PI_CODING_AGENT_DIR`/`HOME`/项目 `.pi/` 与各包自己的环境变量读，缺省就走默认值。
- **零配置**：装完即用，不需要写额外配置。需要外部服务的包（`pi-peer-agent` 要 pi-hub）在各自 README 顶部写明前置，缺前置时只给一条可执行提示、不崩。
- **幂等发布**：同一份源码 `npm pack` 两次逐字节相同（tarball sha256 一致），拿到包的人行为一致。
- **平台差异（如实写）**：Linux 专有读取只有两处 —— `/proc/<pid>/stat` 用于排除 pid 复用、`/proc/<pid>/fd` 用于找「以写方式打开着会话文件的进程」。非 Linux 上它们**降级**：pid 判活退回 `kill(pid, 0)`（证明不了 starttime，宁可不接管活进程），写 fd 检测返回空（不假装检测过）。

安装面与 API 见各子目录的 `README.md`；许可证见各包的 `LICENSE`。
