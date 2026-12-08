# mcp-stdio-server

pi 的两个 stdio MCP server（`pi-wechat-gateway` 的 `mcp` 子命令、`web-search/mcp-server.mjs`）共用的骨架：

- **分帧**：换行分隔的 JSON-RPC 2.0（MCP stdio 的传输就是这么切的，不是 LSP 的 `Content-Length` 头）；
  容忍行尾 `\r`，跨 chunk 的 UTF-8 边界用 `StringDecoder` 接（否则一个汉字会变成两个替换符）。
- **分发表**：`initialize`（版本协商，见下）/ `ping` / `tools/list` / `tools/call`；通知（无 `id`）不回包。
- **错误码**：`JSON_RPC_ERROR_CODES` = `parseError -32700` / `invalidRequest -32600` / `methodNotFound -32601` /
  `invalidParams -32602` / `internalError -32603`。
- **两条通路**：stdout 只有协议（一行一条），诊断走 `log`（默认 stderr）。

```js
import { serveStdio } from "mcp-stdio-server";

await serveStdio({
	serverInfo: { name: "my-server", version: "1.0.0" },
	protocolVersions: ["2025-11-25", "2025-06-18"], // 由调用方给，第一项当「最新」
	tools: [{ name: "ping_it", description: "…", inputSchema: { type: "object", properties: {} } }],
	callTool: (name, args, { progressToken, emit }) => ({ content: [{ type: "text", text: "ok" }] }),
	log: (message) => console.error(message),
});
```

**协议版本为什么由调用方传入**：版本表是 MCP 客户端（`@earendil-works/pi-mcp`）的事实，本包零宿主 import
（standalone bin 里宿主包不可假定存在）。各 server 自己持有常量，`contract-check` 的 C18 与 pi-mcp 对拍。

**工具层失败 vs 协议故障**：可纠正的参数/环境错误请由 `callTool` 自己包成 `{ content, isError: true }` 结果
（客户端回给模型，不会重连）；`callTool` 真抛出才由骨架回 `-32603` 并打一条 `log`。

## 消费者与发布顺序

本包是**内部包**（不进任何 pi 安装面，只被仓库里的 bin 依赖）：

| 消费者 | 用法 | 安装态要求 |
|---|---|---|
| `pi-wechat-gateway`（`dependencies: mcp-stdio-server@0.1.0`） | `src/mcp.ts` 里绑定工具表后 `serveStdio()` | 安装态必须有本包，否则 `pi-wechat-gateway mcp` 起不来（CLI 其余子命令不受影响） |
| `web-search`（`pi-web-search-local`，`dependencies: mcp-stdio-server@0.1.0`） | `mcp-server.mjs`（bin `pi-web-search-mcp`）直接 `serveStdio()` | 同上：安装态缺本包则只有 MCP bin 崩，`websearch` 不受影响 |

**发布顺序**：先发本包、再发上面两个包（本批不发布、不 bump 版本）。反序发布的结果就是安装态
`Cannot find package 'mcp-stdio-server'` —— 两个包的 `test/npm-install.test.mjs`（wechat）与 README 都把这条写明了。
