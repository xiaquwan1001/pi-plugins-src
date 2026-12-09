# pi-plugins

自研 [pi](https://pi.dev) 插件 / 扩展的源码（monorepo，每个子目录一个独立 npm 包）。
本仓是**干净快照**：不含本机计划、会话库与生成器；权威开发仓保持私有。

| 包 | 一句话 |
|---|---|
| **pi-agent-handoff** | session_handoff：写自包含 brief、自动换新会话、brief 当新会话首句 |
| **pi-auto** | **启动面 = `pi-hub boot`**（外部项目 `the hub project`，按 boot-sessions.json 开会话 |
| **pi-file-write-guard** | 拦住「read 截断后 write 全量覆盖」、未读就写、覆盖别人后改 |
| **pi-mailbox** | 外部脚本（收尾/watchdog/只读跟随）给正在跑的交互会话递一句话，文件信箱 + presence 名册（0.6.2 起清死 pid 名册文件） |
| **pi-plugin-kit** | 零宿主依赖、零状态的叶子工具包：agentDir/readJson/writeJsonAtomic/rotateLog/procStart/pidAlive/shellQuote/once/localDate |
| **pi-reload-queue** | 把「忙时想 /reload」的意图排队：命令 /reload-later（别名 /rl）、快捷键 ctrl+shift+r、工具 reload_runtime |
| **pi-session-integrity** | 会话「一个写者」守卫（不复制历史、不持锁、不拦输入）：0.5.0 加主人指针 `session-integrity/owners/<key>.owner.json`（O_EXCL 建，pid+starttime+45s 心跳，死主可接管），抢不到的进程登记为 follower（算不上写者、不触发告警 |
| **pi-undo** |  |
| **pi-wechat-gateway** | **独立 npm CLI + 服务，不是 pi 插件**：一条微信通道多会话（iLink 长轮询/路由/[slug] 引用） |
| **context-meter** |  |
| **web-search** |  |
| **mcp-stdio-server** | stdio MCP 骨架（零宿主 import）：换行分帧（容忍 \r、UTF-8 跨 chunk）、JSON_RPC_ERROR_CODES、initialize 版本协商 + ping/tools/list/tools/call 分发 |

安装面与 API 见各子目录的 `README.md`；许可证见各包的 `LICENSE`。
