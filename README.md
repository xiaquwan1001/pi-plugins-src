# pi-plugins

自研 [pi](https://pi.dev) 插件 / 扩展的源码（monorepo，每个子目录一个独立 npm 包）。
本仓是**干净快照**：不含本机计划、会话库与生成器；权威开发仓保持私有。

| 目录 | npm 包 | 一句话 |
|---|---|---|
| `pi-agent-handoff` | `pi-agent-handoff` | session_handoff：写自包含 brief、自动换新会话、brief 当新会话首句（kickoff 带 `【pi:handoff:kickoff】` 标签；audit.log 写 `goal`（≤200 字符… |
| `pi-auto` | `pi-auto-unattended` | 启动面 = `pi-hub boot`（外部项目 `the hub project`，按 boot-sessions.json 开会话；本包只驱动自己所在会话）。 |
| `pi-file-write-guard` | `pi-file-write-guard` | 拦住「read 截断后 write 全量覆盖」、未读就写、覆盖别人后改；含 bash 变异拦截（0.4.0 起默认 block；临时根 = $TMPDIR + /tmp + /var/tmp）；图片读不按截断处理（0.4.1）；用例 78 |
| `pi-mailbox` | `pi-mailbox` | 外部脚本（收尾/watchdog/只读跟随）给正在跑的交互会话递一句话，文件信箱 + presence 名册（0.6.2 起清死 pid 名册文件）；支持 expiresAt 拦截过期件… |
| `pi-plugin-kit` | `pi-plugin-kit` | 零宿主依赖、零状态的叶子工具包：agentDir/expandHome/readJson/writeJsonAtomic/rotateLog/rotateLogUnique/procStart/pidAlive/shellQuote/onc… |
| `pi-reload-queue` | `pi-reload-queue` | 把「忙时想 /reload」的意图排队：命令 /reload-later（别名 /rl）、快捷键 ctrl+shift+r、工具 reload_runtime；空闲立即 ctx.reload()… |
| `pi-hub-status` | `pi-hub-status` | pi-hub（the hub project，独立项目）的薄配套：一个 `/hub` 命令摊开本机 hub 状态——地址解析与 hub 的 `src/listen.mjs` 同优先级（`PI_HUB_HOST`/`PI_HUB_PORT` … |
| `pi-session-integrity` | `pi-session-integrity` | 会话「一个写者」守卫（不复制历史、不持锁、不拦输入）：0.5.0 加主人指针 `session-integrity/owners/<key>.owner.json`（O_EXCL 建，pid+starttime+45s 心跳，死主可接管）… |
| `pi-undo` | `pi-undo-stack` | `/tree` 的快捷入口（同一套原生 navigateTree 导航）：`/undo`（alt+u）栈式撤回当前分支最后一条 user 消息并回填编辑器，可连按逐级回退（含首条消息：回根由宿主 resetLeaf + 刷新内存视图）… |
| `pi-wechat-gateway` | `pi-wechat-gateway` | 独立 npm CLI + 服务，不是 pi 插件：一条微信通道多会话（iLink 长轮询/路由/[slug] 引用）… |
| `context-meter` | `pi-context-readout` | 纯测量、不催办：`context_usage` 工具 + `/context` 命令 + 底栏 40/60/80% 阈值标记（按当前读数现算，读数掉回线下即消失）。 |
| `web-search` | `pi-web-search-local` | 多后端联网搜索/抓取（扩展与 MCP 共用同一套实现）（Firecrawl/Brave/Exa/Tavily/BrightData/AnySearch）+ 本地 Firefox 渲染兜底… |
| `mcp-stdio-server` | `mcp-stdio-server` | stdio MCP 骨架（零宿主 import）：换行分帧（容忍 \r、UTF-8 跨 chunk）、JSON_RPC_ERROR_CODES、initialize 版本协商 + ping/tools/list/tools/call 分发… |

装任意一个：`pi install npm:<包名>`（本地检出则让 `<agent dir>/settings.json` 的 `packages` 指向该目录）。
安装面与 API 见各子目录的 `README.md`；许可证见各包的 `LICENSE`。
