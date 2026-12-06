# pi-wechat-gateway → 独立 CLI 包 + 可选 pi-mailbox + MCP（wechat-cli-mcp lane）

**结论**：两阶段完成；gate `npm run validate` 全绿（73 用例 / 0 失败）；线上 systemd 服务零变更（active+enabled，17:06 心跳在刷新）。
6 个小 commit（005c975…ed93b5b），未 push / 未 publish / 未改 `~/.pi/agent/mcp.json`。
## 阶段 1 解耦（pi-mailbox 降为可选）

- `src/deliver.ts` 投递适配器，`PI_WECHAT_DELIVER=mailbox|queue`：`mailbox`（默认，线上在跑的就是它，逻辑与 0.3.2 一致：在线→`inbox/<pid>/`、
  离线→`pending/` 后补投）；`queue`→`<stateDir>/inbox-queue/<slug>/<到达毫秒>-<seq>.json`（`slug/text/sentAt/arrivedAt`），**不读 presence**，
  拉走=原子 rename 进 `inbox-queue-read/<slug>/`。认不出的值一律回 `mailbox`。`src/status.ts` 抽出载荷供 CLI/MCP 共用，新增
  `delivery.mode` + `delivery.queue.depth|slugs[].oldestAgeSec`。
- 纯 CLI 包：`bin` 改 `bin/pi-wechat-gateway.mjs`（只做 `register()`+`stripTypeScriptTypes()` 擦类型再 import 源码）。**实测**：
  `bin: src/main.ts` 在 `npm i -g` 后必崩 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`（v24.22.0、v22.23.4 均复现）；shebang 用
  `--disable-warning=ExperimentalWarning` 定向静音（两版本实测可用，未全局屏蔽）；`files` 补 `bin`/`docs`、`keywords` 补 `cli`/`mcp`，
  `engines` 不变（>=22.19），无 `pi` 字段/无扩展面。
## 阶段 2 stdio MCP（零新增依赖）

- 子命令 `pi-wechat-gateway mcp`（`src/mcp.ts`）：换行分隔 JSON-RPC 2.0，stdout 只有协议帧、诊断进 stderr；照 `@earendil-works/pi-mcp@1.8.0`：
  `initialize` 回声 `SUPPORTED_PROTOCOL_VERSIONS`、`capabilities.tools`、`tools/list` 带 `inputSchema`、`tools/call` 回 `{content:[…]}`、`ping` 回 `{}`。
- 工具：`wechat_send{slug|pid,text,priority?,reply?}`（落 outbox，daemon 唯一发送者）、`wechat_pull{slug?,limit?=20}`（拉队列即已读，
  积压前缀按**拉取时刻**算）、`wechat_status`（与 CLI 同一份载荷）。与 daemon 只通过 `stateDir` 文件协作，不 import 网关运行时状态。
## Gate 输出摘要

`npm test` 73 pass / 0 fail（原 53）：deliver +7、mcp +10（含 pi 客户端 `McpClient`+`StdioTransport` 真握手）、npm-install +2
（真实 `npm pack → npm install --offline → .bin/… status` 共 15 条断言 + MCP 握手，并守住 unit 仍跑 `src/main.ts`）、config/ops +2。
`npm run check` → `check ok`；`npm run smoke` → `import smoke ok`。
## 待接的 mcp.json 片段（L0 接线，本 lane 未写）

```json
"wechat": { "command": "pi-wechat-gateway", "args": ["mcp"], "env": { "PI_WECHAT_STATE": "/home/xuqianhui/.pi/wechat", "PI_WECHAT_DELIVER": "queue" }, "description": "微信网关：wechat_send / wechat_pull / wechat_status" }
```
## 线上服务为何不受影响

进程 2309 仍在跑（`pollOkAt` 17:06），内存里是 0.3.2 代码，磁盘改动不追溯已运行进程；unit 与 `~/.local/bin` 软链均未改
（`git diff v0.3.2 -- systemd/` 为空），unit 直跑 `node src/main.ts` 的路径仍有用例守；unit 无 `PI_WECHAT_DELIVER` ⇒ 下次重启仍是 `mailbox`。
## 遗留风险

包装器依赖 `node:module.stripTypeScriptTypes`（实验性，22.13+，engines 已覆盖）：API 若被撤，`bin` 需改构建产物，门禁会先红。
`queue` 模式目前只有 `wechat_pull` 一个消费者、`inbox-queue-read/` 无清理策略；`wechat_send` 的 `pid` 分支仍依赖 pi-mailbox
presence（queue 模式请用 slug）；`wechat_status` 每次调只读 `systemctl show/is-active`；`mcp.json` 未接线 ⇒ 会话内点名调用尚未实机验证（L0）。
