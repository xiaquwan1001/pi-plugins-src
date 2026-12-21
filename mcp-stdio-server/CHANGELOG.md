# CHANGELOG

## 0.2.5 — 2026-12-21（发布面：新增 `textResult` 导出随包发布）

- 新增导出 `textResult(text, structuredContent?, isError?)`：构造 MCP 工具结果（必有 `content`，有值才带 `structuredContent`，`isError` 为工具层错误）；导出集 3→4 名。
- `web-search/mcp-server.mjs` 与 `pi-wechat-gateway/src/mcp.ts` 改调共享实现。
- 版本 `0.2.4 → 0.2.5`：已发布 0.2.4 没有 `textResult`；两个消费方下限抬到 `^0.2.5`；用例 19→20。

## 0.2.4 — 2026-12-19（注释与旧路径引用清理）

- 清理 `index.mjs` 注释与旧路径引用；无代码/行为变化；用例 19 未变。

## 0.2.3 — 2026-12-12

- 纯重发（代码无变化）：0.2.2 之后补的 README（「本包不单独启用」+ 排障段）随本版进入 npm 包。

## 0.2.2 — 2026-12-09

- 补 `LICENSE`（MIT，与本仓其它 11 包同文）并加进 `files`：此前 `package.json` 写 `license: MIT` 但 tarball 里没有许可正文。

## 0.2.1 — 2026-12-09

- README 的消费者依赖表更正为 `mcp-stdio-server@0.2.0`（原写 0.1.0，与实际 pin 不符）。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（此前指向私有开发仓，npm 页面上的链接对读者是 404）。
- 注意：引用本包的 `pi-wechat-gateway` / `pi-web-search-local` 同批把 pin 抬到 0.2.1。

## 0.2.0 — 2026-12-09

- 初始包：stdio MCP 骨架 —— 换行分帧（容忍 `\r`、跨 chunk 的 UTF-8 边界）、`JSON_RPC_ERROR_CODES`
  （`-32700/32600/32601/32602/32603`）、`createRequestHandler`（`initialize` 版本协商 / `ping` / `tools/list` /
  `tools/call` 分发）与 `serveStdio`（stdout 只走协议，诊断走 `log`）。协议版本由调用方传入，本包零宿主 import。
- **`notifications/cancelled`（第 7 轮审计 A2-F6）**：`tools/call` 处理期间把自己的 `AbortController` 登记在
  在途表（`finally` 删），`notifications/cancelled` 的 `params.requestId` 命中就 `abort()`，`callTool` 的 io
  新增 `signal`。未知 `requestId` 是 no-op；取消后仍回一条包。
- **输入流报错不再往外抛（A2-F21）**：`for await (const chunk of input)` 包 `try/catch`，只打一行 `log`，
  已收到的帧与在途请求照常结算——顶层 `await serveStdio()` 不再带一个未处理的 rejection 退出。
- **README（A2-F14）**：删掉「两个包都有 `test/npm-install.test.mjs`」这个假前提（只有
  `pi-wechat-gateway` 有）；补取消与输入流报错的契约。
- **测试**：14 → 19 条（取消在途 / 未知 requestId 无害 / 正常调用拿到未 abort 的 signal /
  最后一行不带 `\n` 也回包 / 输入流先 error 再结束）。
