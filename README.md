# pi-plugins

自研 [pi](https://pi.dev) 插件 / 扩展的源码（monorepo，每个子目录一个独立 npm 包）。
本仓是**干净快照**：不含本机计划、会话库与生成器；权威开发仓保持私有。

## 生态全貌：先装 `pi-plugins-ecosystem`

本仓一共 **17 个独立 npm 包**。只装了其中一两个时，装这一个就能看见全貌：

```bash
pi install npm:pi-plugins-ecosystem
pi-ecosystem list     # 全部包：版本 / 分层 / 装没装 / 一句话
pi-ecosystem status   # 本机装了哪些、还缺哪些（会话内 = /ecosystem）
pi-ecosystem add --tier core --run   # 补齐核心包；--run 才真的装
```

- **核心（无外部服务依赖，装完即用）**：`pi-mailbox`、`pi-auto-unattended`、`pi-agent-handoff`、`pi-context-readout`、`pi-file-write-guard`、`pi-session-integrity`、`pi-reload-queue`、`pi-undo-stack`、`pi-web-search-local`
- **可选（要先有外部服务）**：`pi-peer-agent`、`pi-orchestrator-plugin`、`pi-wechat-gateway`、`pi-hub-status`、`pi-taskboard`
- **依赖库（不要手装，随消费包带下来）**：`pi-plugin-kit`、`mcp-stdio-server`

为什么不是「一个元包装全家」：pi 会安装包的 `dependencies`，但**不会加载**依赖包自己的 extensions/skills；要加载只能把 `node_modules/<包>/...` 逐条手写进 `pi` manifest，且与单独安装同一个包并存时会双载。所以入口做成「目录 + 安装器」，每个包保持独立发版。

## 全部包

| 目录 | npm 包 | 一句话 |
|---|---|---|
| `pi-agent-handoff` | `pi-agent-handoff` | session_handoff：写自包含 brief、自动换新会话、brief 落盘、新会话首句默认是指针（`kickoffMode:"pointer"`；带 `【pi:handoff:kickoff】` 标签… |
| `pi-auto` | `pi-auto-unattended` | 启动面 = `pi-hub boot`（外部项目 `the hub project`，按 boot-sessions.json 开会话；本包只驱动自己所在会话）。 |
| `pi-file-write-guard` | `pi-file-write-guard` | 拦住「read 截断后 write 全量覆盖」、未读就写、覆盖别人后改；含 bash 变异拦截（0.4.0 起默认 block；临时根 = $TMPDIR + /tmp + /var/tmp）；图片读不按截断处理（0.4.1）；用例 87 |
| `pi-mailbox` | `pi-mailbox` | 外部脚本（收尾/watchdog/只读跟随）给正在跑的交互会话递一句话，文件信箱 + presence 名册（0.6.2 起清死 pid 名册文件）；支持 expiresAt 拦截过期件… |
| `pi-plugin-kit` | `pi-plugin-kit` | 零宿主依赖、零状态的叶子工具包：agentDir/expandHome/readJson/writeJsonAtomic/rotateLog/rotateLogUnique/procStart/pidAlive/shellQuote/onc… |
| `pi-reload-queue` | `pi-reload-queue` | 把「忙时想 /reload」的意图排队：命令 /reload-later（别名 /rl）、快捷键 ctrl+shift+r、工具 reload_runtime；空闲立即 ctx.reload()… |
| `pi-hub-status` | `pi-hub-status` | pi-hub（the hub project，独立项目）的薄配套：一个 `/hub` 命令摊开本机 hub 状态——地址解析与 hub 的 `src/listen.mjs` 同优先级（`PI_HUB_HOST`/`PI_HUB_PORT` … |
| `pi-session-integrity` | `pi-session-integrity` | 会话「一个写者」守卫（不复制历史、不持锁、不拦输入）：0.5.0 加主人指针 `session-integrity/owners/<key>.owner.json`（O_EXCL 建，pid+starttime+45s 心跳，死主可接管）… |
| `pi-peer-agent` | `pi-peer-agent` | 把「在一个项目里拉起一个完全对等的平级 pi 会话（另一个 pi 进程，不是 subagent… |
| `pi-orchestrator` | `pi-orchestrator-plugin` | 薄编排插件：主会话只下发 goal 包保留指针；编排 peer 用 orch_plan 落任务 DAG（brief 落盘）、orch_tick 按预算批量派发（同仓 subagent tasks[]… |
| `pi-undo` | `pi-undo-stack` | `/tree` 的快捷入口（同一套原生 navigateTree 导航）：`/undo`（alt+u）栈式撤回当前分支最后一条 user 消息并回填编辑器，可连按逐级回退（含首条消息：回根由宿主 resetLeaf + 刷新内存视图）… |
| `pi-wechat-gateway` | `pi-wechat-gateway` | 独立 npm CLI + 服务，不是 pi 插件：一条微信通道多会话（iLink 长轮询/路由/[slug] 引用）… |
| `context-meter` | `pi-context-readout` | 纯测量、不催办：`context_usage` 工具 + `/context` 命令 + 底栏 40/60/80% 阈值标记（按当前读数现算，读数掉回线下即消失）。 |
| `web-search` | `pi-web-search-local` | 多后端联网搜索/抓取（扩展与 MCP 共用同一套实现）（Firecrawl/Brave/Exa/Tavily/BrightData/AnySearch）+ 本地 Firefox 渲染兜底… |
| `mcp-stdio-server` | `mcp-stdio-server` | stdio MCP 骨架（零宿主 import）：换行分帧（容忍 \r、UTF-8 跨 chunk）、JSON_RPC_ERROR_CODES、initialize 版本协商 + ping/tools/list/tools/call 分发… |
| `pi-plugins-ecosystem` | `pi-plugins-ecosystem` | 生态入口（不是功能插件）：让「只装了部分包」的机器看见全貌并补齐——`catalog.json` 是随包发布的数据（版本/种类 entry|plugin|tool|lib/tier core|optional|lib/依赖关系）… |

装任意一个：`pi install npm:<包名>`（本地检出则让 `<agent dir>/settings.json` 的 `packages` 指向该目录）。

## 包的可移植性契约（别人机器上应该怎么表现）

- **自包含**：tarball 里带全部运行代码；运行时依赖只有 `dependencies` 里声明过的 npm 包。宿主提供包（`@earendil-works/*`、`typebox`）只写 `peerDependencies`，绝不带副本（带副本会造出第二份类/注册表）。
- **环境无关**：不硬编码作者路径；配置只从 `PI_CODING_AGENT_DIR`/`HOME`/项目 `.pi/` 与各包自己的环境变量读，缺省就走默认值。
- **零配置**：装完即用，不需要写额外配置。需要外部服务的三个包（`pi-peer-agent`、`pi-hub-status` 要 pi-hub，`pi-wechat-gateway` 要微信登录 + systemd `--user`）在各自 README 顶部写明前置，缺前置时只给一条可执行提示、不崩。
- **幂等发布**：同一份源码 `npm pack` 两次逐字节相同（tarball sha256 一致），拿到包的人行为一致。
- **平台差异（如实写）**：Linux 专有读取只有两处 —— `/proc/<pid>/stat` 用于排除 pid 复用、`/proc/<pid>/fd` 用于找「以写方式打开着会话文件的进程」。非 Linux 上它们**降级**：pid 判活退回 `kill(pid, 0)`（证明不了 starttime，宁可不接管活进程），写 fd 检测返回空（不假装检测过）。

安装面与 API 见各子目录的 `README.md`；许可证见各包的 `LICENSE`。
