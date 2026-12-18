# web-search 包改造：同时提供 MCP stdio server（2026-12-06）
commits 54714a9 / 9ba2335 / 29bacba · repo ~/pi-plugins/web-search

## 协议依据（读 pi-mcp 1.8.0 dist，不凭记忆）
- 帧：`transports/lines.js` —— stdout 每行一条 JSON-RPC，无 Content-Length，空行忽略。
- 版本：`protocol/types.js` LATEST=2025-11-25，兼容 2025-06-18 / 2025-03-26 / 2024-11-05。
- `initialize` 结果必须含 protocolVersion:string、capabilities:object、serverInfo{name,version}:string（client.js）。
- `tools/list` = `{tools:[{name,inputSchema:object,description?}]}`；`tools/call` = `{name,arguments}` →
  结果 `content[]`，工具失败用 `isError`（`validateCallToolResult`）。工具名 `mcp__web_search__web_search`，
  `exposure:"direct"` 才直接进模型。

## 改动文件（10 个，+846/−283）
- 新 `tools.ts`：三工具参数 JSON Schema + 实现（扩展与 MCP 共用默认值/错误文案）。
- 新 `mcp-server.mjs`（bin `pi-web-search-mcp`）：stdio JSON-RPC，initialize / initialized / ping /
  tools/list / tools/call（失败回 isError，progressToken 回 notifications/progress），stderr 只放诊断。
- 新 `bin/exec.mjs`（child_process.spawn 版 ExecFn，CLI+MCP 共用）、`bin/jiti.mjs`（jiti 查找：
  本地 → PI_PACKAGE_DIR → PI_MANAGED_INSTALL_ROOT/current-version）。
- 改 `index.ts`：handler 改调 tools.ts，`Type.Unsafe(<JSON Schema>)` 保留 TypeBox 校验；
  `pi.extensions = ./index.ts` 未动。`bin/websearch.mjs` 复用 exec/jiti。tests +5，package.json bin/files，
  README/CHANGELOG。

## Gate 命令与结果
- `npm test` → 23 pass / 0 fail（新增 5 条：initialize+tools/list、web_providers list、参数错误 isError、
  假 curl 的 firecrawl tools/call、AnySearch 真网络失败即 skip）。
- `/usr/bin/node mcp-server.mjs` 手打 initialize/tools/list → 2025-11-25 + 3 个工具 schema 正确。
- 扩展加载冒烟（jiti + 假 pi 对象）→ web_search,web_fetch,web_providers；TypeBox Compile 对
  `{query}` true、`{}` false。
- `pi mcp list` → `web-search: connected, 3 tools (direct, global)`，tools: web_search, web_fetch, web_providers。

## mcp.json 片段（~/.pi/agent/mcp.json，备份 .bak-20261206-web-search-mcp）
`"web-search": {"command":"/usr/bin/node","args":["/home/xuqianhui/pi-plugins/web-search/mcp-server.mjs"],
"exposure":"direct","description":"多后端网页搜索与正文抓取…（与 pi 扩展 web-search 同一套实现）"}`

## 遗留风险
1. 本仓无 node_modules（未 npm install）：jiti 来自 pi 安装树（靠 PI_MANAGED_INSTALL_ROOT / PI_PACKAGE_DIR）；
   脱离 pi 的裸环境会报错退出（有明确提示）。
2. `/usr/bin/node` v22.22.1（engines>=22 满足）；系统 node 变动需改 mcp.json。
3. MCP 进程 cwd 决定项目级 `.pi/web-search.json` / `.env` 来源，依赖客户端传对 cwd。
4. AnySearch 真网络测试按设计可能 skip；CI 无 jiti 时 5 条 MCP 测试整体 skip。
5. 未做：MCP resources/prompts、notifications/cancelled（SIGTERM 直接退出）。
