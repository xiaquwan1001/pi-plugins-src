# lane mcp（D5.2：两个 stdio MCP server 共用一份骨架）

## ① 边界
本 lane 内：`mcp-stdio-server/**`（新建）、`pi-wechat-gateway/{src/mcp.ts,test/mcp.test.mjs,test/npm-install.test.mjs,package.json,README.md,CHANGELOG.md}`、`web-search/{mcp-server.mjs,test/mcp-server.test.mjs,package.json,README.md,CHANGELOG.md}`、根 `package.json`/`package-lock.json`（workspace）、`.pi/plans/monorepo-20261206/pkgjson-expected/{pi-wechat-gateway,web-search}.json`（后两项 = supervisor 放权的发布面依赖 + 快照同步）。

## ② 改动清单
- `mcp-stdio-server/index.mjs:25` `JSON_RPC_ERROR_CODES`（-32700/32600/32601/32602/32603）；`:63` `createRequestHandler`（initialize 版本协商·ping·tools/list·tools/call；`name` 缺失 / `arguments` 非对象 → -32602；`callTool` 抛出 → -32603 + `log`；通知不回包）；`:121` `serveStdio`（换行分帧、容忍 `\r`、StringDecoder 接 UTF-8 边界、坏 JSON -32700、非 JSON-RPC 2.0 -32600、请求并行、stdin 结束等完在途）
- `mcp-stdio-server/{package.json,README.md,CHANGELOG.md}`（消费者 + 发布顺序）、`test/stdio-server.test.mjs`（14 例）
- `pi-wechat-gateway/src/mcp.ts:33` 协议版本常量原位不动（C18 正则读它）/`:62` `MCP_TOOLS`/`:161` `callTool`/`:183` `serverOptions`/`:193` `handleRequest`/`:201` `serveMcp`；删掉本地 framing + 错误码 + 分发（251→208 行）
- `web-search/mcp-server.mjs:31` 版本常量原位/`:59` `callTool`（未知工具改 `isError`）/`:83` `serveStdio`
- `pi-wechat-gateway/package.json`、`web-search/package.json`：`+ "mcp-stdio-server": "0.1.0"`
- `pi-wechat-gateway/test/mcp.test.mjs`：只补 `await`（`handleRequest` 变 async），断言未改；`test/npm-install.test.mjs:66` 安装态按 npm 布局链接工作区内部包（断言一条未改）

## ③ 验收读数
- `bash .pi/plans/plugin-audit-20261208/gate.sh --lane mcp` → **rc=0**，`SUMMARY pass=5 fail=0 skip=0 lane=mcp`（A:wechat/web-search 用共享骨架、A:骨架包存在、`test:pi-wechat-gateway` 84 tests/83 pass、`test:web-search` 45/45）
- `node pi-mailbox/bin/contract-check.mjs` → `PASS C18 … 2 处与 pi-mcp[2025-11-25…] 逐字一致`；`SUMMARY pass=18 fail=1`（唯一 FAIL = C15，见 ④）
- `npm test -w pi-wechat-gateway` 84/83 pass/0 fail；`npm test -w web-search` 45/45；`cd mcp-stdio-server && node --test 'test/*.test.mjs'` 14/14；`npm run typecheck -w pi-wechat-gateway` rc=0
- 阴性控制（改坏 → rc=1 → 还原 → rc=0）：
  1. `methodNotFound -32601→-32600` ⇒ 骨架 `rc=1`（fail 2）、web-search `rc=1`；还原 `rc=0`（14/14）
  2. 版本协商改成恒回 latest ⇒ wechat mcp.test `rc=1`、骨架 `rc=1`；还原 `rc=0`（10/10、14/14）
  3. `mv mcp-stdio-server/package.json` ⇒ gate `rc=1`（`FAIL A:mcp 骨架包存在`）；还原 `rc=0`
  4. wechat 依赖 key 打错 ⇒ npm-install.test `rc=1`（`工作区内部依赖目前只有 mcp-stdio-server…`）；还原 `rc=0`
- 未 `git add`（`git diff --cached` 空）、未 commit/stash、未 bump 版本、未发布。

## ④ 跨 lane / 风险
- 新增发布面依赖（L0 会专门看）：`mcp-stdio-server` **必须先发**，再发 wechat/web-search；安装态只有 `pi-wechat-gateway mcp` 与 `pi-web-search-mcp` 需要它（CLI 其余子命令/`websearch` 不受影响）。因为它未发布，wechat 的 npm-install 用例现在始终走 tarball 解包降级路径（`npm install --offline` = ENOTCACHED），已按 npm 布局链接内部包、断言未改。
- 跨 lane 红项（非本 lane，未越界改）：`contract-check` 的 C15（正则只读 `pi-agent-handoff/extensions/pi-agent-handoff.ts`，`MAX_BRIEF_BYTES` 已被 split-handoff lane 迁到 `src/brief.ts`）；monorepo `A:blob:pi-agent-handoff`、`A:blob:pi-file-write-guard`、`B:registry` —— kit / docs lane。
- gate `A:mcp` 的 hasgrep 允许 `@earendil-works/pi-mcp` 也命中（两文件头部注释里有），实质判据落在两包用例；建议 gates lane 收成「必须出现 `serveStdio|createRequestHandler`」并加 `pkgtest mcp-stdio-server`（gate.sh 不在本 lane 边界，未改）。
- 行为差异（已在各自 CHANGELOG 写明）：wechat `arguments` 非对象改回 -32602；web-search 未知工具 -32602 → `isError`（与 wechat 同口径）；分发改为并行、stdin 结束等在途。
- `package-lock.json` 同时带出 kit lane 的 workspace/dep 条目（他们的 package.json 已改、锁是旧的，`npm install` 一次补齐）。
