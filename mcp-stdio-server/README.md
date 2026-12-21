# mcp-stdio-server

pi 的两个 stdio MCP server（`pi-wechat-gateway` 的 `mcp` 子命令、`web-search/mcp-server.mjs`）共用的骨架。
**本包不单独启用**：它没有 bin、没有 pi 安装面，只是被那两个 bin `import` 的库 ——
`npm i mcp-stdio-server` 装成自己 MCP server 的依赖（或跟着那两个包装进来），然后按下节那样 `serveStdio({…})`。
装上就能验：

```bash
npm i mcp-stdio-server
node --input-type=module -e 'const m = await import("mcp-stdio-server"); console.log(Object.keys(m))'
# => [ 'JSON_RPC_ERROR_CODES', 'createRequestHandler', 'serveStdio', 'textResult' ]
```

骨架做的事：

- **分帧**：换行分隔的 JSON-RPC 2.0（MCP stdio 的传输就是这么切的，不是 LSP 的 `Content-Length` 头）；
  容忍行尾 `\r`，跨 chunk 的 UTF-8 边界用 `StringDecoder` 接（否则一个汉字会变成两个替换符）。
- **分发表**：`initialize`（版本协商，见下）/ `ping` / `tools/list` / `tools/call`；通知（无 `id`）不回包。
- **取消**：`notifications/cancelled` 的 `params.requestId` 命中在途 `tools/call` 时，骨架 abort 那个调用的
  `AbortController`，并把 `signal` 放进 `callTool` 的第三个参数（`{ progressToken, emit, signal }`）——
  工具自己决定怎么停（curl 的 `--max-time`、Firefox 渲染器、`spawnExec` 的 abort 监听）。未知 `requestId`
  算无操作。取消后仍回一条包：客户端已不等它时多一条无害，不回包会破「一个请求恰好一条响应」。
- **错误码**：`JSON_RPC_ERROR_CODES` = `parseError -32700` / `invalidRequest -32600` / `methodNotFound -32601` /
  `invalidParams -32602` / `internalError -32603`。
- **工具结果形状**：`textResult(text, structuredContent?, isError?)` 造 `{ content: [{ type: "text", text }], structuredContent?, isError? }`
  （`structuredContent` 只在有值时带、`isError` 只有 true 时带）—— 两个 MCP server 的 `callTool` 都用它，
  不要在消费包里再手写一份。
- **两条通路**：stdout 只有协议（一行一条），诊断走 `log`（默认 stderr）。
- **输入流报错**（客户端崩了、管道断了）：不再读，但不把异常抛给调用方——已收到的帧与在途请求照常结算。

```js
import { serveStdio } from "mcp-stdio-server";

await serveStdio({
	serverInfo: { name: "my-server", version: "1.0.0" },
	protocolVersions: ["2025-11-25", "2025-06-18"], // 由调用方给，第一项当「最新」
	tools: [{ name: "ping_it", description: "…", inputSchema: { type: "object", properties: {} } }],
	callTool: (name, args, { progressToken, emit, signal }) => ({ content: [{ type: "text", text: "ok" }] }),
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
| `pi-wechat-gateway`（`dependencies: mcp-stdio-server@0.2.0`） | `src/mcp.ts` 里绑定工具表后 `serveStdio()` | 安装态必须有本包，否则 `pi-wechat-gateway mcp` 起不来（CLI 其余子命令不受影响） |
| `web-search`（`pi-web-search-local`，`dependencies: mcp-stdio-server@0.2.0`） | `mcp-server.mjs`（bin `pi-web-search-mcp`）直接 `serveStdio()` | 同上：安装态缺本包则只有 MCP bin 崩，`websearch` 不受影响 |

**发布顺序**：先发本包、再发上面两个包（本批不发布、不 bump 版本）。反序发布的结果就是安装态
`Cannot find package 'mcp-stdio-server'` —— `pi-wechat-gateway/test/npm-install.test.mjs` 把这条写成了用例
（web-search 侧没有这个文件，靠它 README 的「Publish order」一段说明）。

## 已知限制 / 排障（失败看哪里）

- **无状态文件**：本包不写任何文件（不落盘、无队列、无锁）、不读环境变量、不访问网络，因此没有
  `<agentDir>/state/…` 可查；传给 `log` 的东西就是全部诊断面（默认 stderr）。
- 失败分两层：工具层错误由 `callTool` 自己包成 `{ content, isError: true }`（模型看见、连接不断）；
  骨架真抛出才回 `-32603`，同时打一条 `log`。先看那条 `log` 重新拿到了什么参数。
- 调用方（`pi-wechat-gateway mcp`）起不来时，看它的 `<stateDir>/gateway.log`（默认
  `~/.pi/wechat/gateway.log`）与 `pi-wechat-gateway status`；本包自身没有可看的文件。
- 不要指望本包做鉴权/隔离/超时：它只是分帧 + 分发，一个进程一个 stdio。
