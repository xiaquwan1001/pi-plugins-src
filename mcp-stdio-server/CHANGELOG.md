# CHANGELOG

## Unreleased

- 初始包：stdio MCP 骨架 —— 换行分帧（容忍 `\r`、跨 chunk 的 UTF-8 边界）、`JSON_RPC_ERROR_CODES`
  （`-32700/32600/32601/32602/32603`）、`createRequestHandler`（`initialize` 版本协商 / `ping` / `tools/list` /
  `tools/call` 分发）与 `serveStdio`（stdout 只走协议，诊断走 `log`）。协议版本由调用方传入，本包零宿主 import。
