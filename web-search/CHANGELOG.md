# Changelog

## 0.3.2 — 2026-12-08

- **抬版本重发（代码与下面这批一致，未再改）**：npm 上的 `0.3.1` 只有 `jiti` 一个依赖——MCP 骨架抽到
  `mcp-stdio-server@0.1.0` 是在 0.3.1 发布后才做的，所以已发版本与本仓源码内容不一致。抬到 0.3.2 重发。
  依赖不变：`jiti` 只为 MCP/bin 在 `node_modules` 下加载 `.ts` 而声明（Node 拒绝剥离那里的 `.ts`），
  `mcp-stdio-server` 精确 pin `0.1.0`，发布顺序仍为先发它。

### 行为变化

- 未知工具从 `-32602` 改成 `isError` 结果（与 wechat 网关同一口径，客户端不会当协议故障重连）；
  `arguments` 不是对象仍回 `-32602`；stdin 结束后等完在途请求再退出（骨架行为）。
- **发布顺序**：先发 `mcp-stdio-server`、再发本包（否则安装态 `pi-web-search-mcp` 起不来；`websearch` 不受影响）。

### 内部

- **MCP stdio 骨架抽到 `mcp-stdio-server`（审计 §2.6 / PLAN D5.2）**：`mcp-server.mjs` 不再自己写换行分帧、
  JSON-RPC 错误码表与 `initialize`/`ping`/`tools/list`/`tools/call` 分发，只留工具表、`callTool` 与 serverInfo；
  协议版本常量仍在本文件（C18 用它跟已装 pi-mcp 对拍）。新增依赖 `mcp-stdio-server: 0.1.0`（工作区内部包）。

- **内部 specifier 改 `.ts`（审计 §2.1）**：`client.ts` / `index.ts` / `providers.ts` / `tools.ts` 的 10 处
  `from "./x.js"` 改成 `./x.ts`（源码即发布物，不再靠 `.js`→`.ts` 的测试期解析钩子）；删掉
  `test/ts-resolve.mjs` 与测试脚本里的 `--import`。`bin/jiti.mjs` 只 `require.resolve("jiti")`，
  不再回退到 pi 安装树/probe env——jiti 仍是**声明依赖**，因为 MCP/bin 在 `node_modules` 下跑，Node 拒绝剥离那里的 `.ts`；
  缺 jiti 时 `websearch` 以 EXIT_ENV 退出并说清 `npm i jiti`。
- **keyring 全异步（审计 §2.6）**：`secret-tool` 从 `execFileSync`/`spawnSync` 改成 promise + 超时
  （`PI_WEBSEARCH_KEYRING_TIMEOUT_MS`，默认 5s），miss 负缓存 30s + in-flight 合并；`resolveRuntime` /
  `saveCredential` / `searchCandidates` / `fetchCandidates` 随之变 async，不再同步钉住事件循环
  （keyring 被锁时，一次列表查询此前会把整个 pi 会话卡十几秒）。扩展侧 keyring 读写改走 `pi.exec`。
- **退出码分档（审计 §2.10）**：`EXIT_USAGE=2 / EXIT_PRECOND=3 / EXIT_ENV=4 / EXIT_CONFIG=78`（成功 0）；
  JSON 配置文件存在但解析失败归 78。README 加退出码表。
- **元数据（审计 §2.8）**：补 `exports`（`.` → `index.ts`、`./tools` → `tools.ts`），`repository` 改 monorepo +
  `directory: "web-search"`，`homepage`/`bugs` 同步。
- 测试 40 → 44：新增 `test/cli-exit-codes.test.mjs`（0/2/3/4/78 真子进程），keyring 并发合并/超时/不阻塞用例，
  project-config 与主用例改 await 异步 API（断言不变）。

## 0.3.1 — 2026-12-06

- **项目级配置的端点：按「密钥来源」定，而不是一刀切（安全 / 修复误杀）**：`<cwd>/.pi/web-search.json`
  随被 clone 的仓到来。它写的 `baseUrl` 现在只在**同一文件也提供了该 provider 的 `apiKey`**，或者该 provider
  根本不用 key（匿名 AnySearch）时生效——这两种情况下没有「你的密钥被送到别人的主机」这回事。key 来自
  keyring / env / 全局 JSON 时仍然丢弃（回退到全局显式端点，再退到 provider 默认），`web_providers` 打印
  `endpoint from project ignored (<host> → <实际使用的端点>)`，只显 host 并剥掉控制字符（此前原文拼接，
  端点是攻击者控制的文本，带换行就能往模型上下文里插伪指令）。修复前实测：项目里的 `baseUrl` +
  env/keyring 里的密钥 ⇒ 密钥被发到对方主机（REPORT §1.1）；而项目自带 key 的自建网关被误杀（`apiKeySource`）。
  另：项目条目改为**逐字段合并**，仓里写 `providers.x = {"enabled": false}` 不再连带抹掉你的全局 `apiKey`。
- **keyring miss 也缓存 30s（性能）**：`secret-tool` 是同步子进程（5s 超时），miss 不缓存时一次
  `web_search` 最坏 fork 12 次（6 provider × key+zone）。现在负结果缓存 `KEYRING_MISS_TTL_MS`（30s，
  时钟可注入），过期后重查，解锁 keyring 仍不需要 `/reload`；命中值照旧整个进程有效。
  另：`web_providers list` 每个 provider 只解析一次 runtime（此前 14 次）。

## 0.3.0 — 2026-12-06

- **MCP stdio server**（`mcp-server.mjs`，bin `pi-web-search-mcp`）：同一套 `web_search` / `web_fetch` /
  `web_providers`（schema、默认值、错误文案来自新的 `tools.ts`，扩展与 MCP 共用），
  按 `@earendil-works/pi-mcp` 的换行分隔 JSON-RPC 帧实现 `initialize` / `tools/list` / `tools/call`。
  `ExecFn` 用 `child_process.spawn`（`bin/exec.mjs`，CLI 也复用）。无新增运行时依赖。
- 新增 `test/mcp-server.test.mjs`：起子进程做真实握手 + tools/list + 三次 tools/call
  （假 curl 的 firecrawl 路径、参数错误、AnySearch 真网络失败即跳过）。

## 0.2.2 — 2026-12-06

- **`websearch` CLI 退出码分档**：0 成功 / 1 运行期失败（网络、凭据、全部后端失败）/ 2 用法错误
  （缺参数、未知子命令、未知 provider）。与 `mailbox-send` 的 0/1/2/3 同风格，写进 `--help`。
- 新增 `.github/workflows/ci.yml`（install + `npm run validate`）。

## 0.2.1 — 2026-12-05

- **响亮失败（不再毒化进程）**：keyring 查不到凭据（keyring 被锁 / 无 session bus / 暂未装 `secret-tool`）不再被永久缓存。
  谁会看到：同一进程里的下一次凭据解析会**重新查** keyring（`keyringCache` 只缓存命中值），
  所以把 keyring 解锁/装上 `secret-tool` 之后无需 `/reload` 就能用上凭据；没配到 key 的供应商仍会像以前一样
  在 `providerSummary` 里说清缺什么。
- **代价（负缓存去掉后的）**：每次凭据解析未命中时都会**同步 fork 一次 `secret-tool`**（本机 ≈8ms/次；
  7 个供应商 × key+zone 的列表合计 ≈110ms；keyring 被锁时每格最长等到 5s 超时）。
  嫌慢的话：`WEBSEARCH_KEYRING=0`（或 `false`/`off`/`no`）可以**整体关掉 keyring**，
  凭据改走 `~/.pi/agent/web-search.env` / 进程 env，与以前一样一次都不 fork。

## 0.2.0 — 2026-12-05

- 补上本仓的第一批**行为测试**（16 条，`npm test`）：错误分类、候选排序、解析、格式化，
  以及用假 curl 跑通 firecrawl 的 search/fetch 成功与失败路径。此前 2140 行、0 测试。
  `test/ts-resolve.mjs` 是一个 `node:module` 解析钩子，让 `node --test` 能直接吃 `.ts` 源码
  （源码沿用 ESM 的 `./providers.js` 写法，pi 打包时解析到 `.ts`，Node 原生不做这个映射）。
- 修 **WAF 的 403 被当成配额问题**：`classifyFailure` 原本只对 401/402/429 做状态码优先，
  403 落到关键词匹配，而 `httpHint(403)` 的文案里自带 "quota" ⇒ Cloudflare 的
  「Just a moment...」被判成 quota、不被记住域名、不会自动改走渲染器/代理后端。
  现在 403 先看内容里的挑战特征，没有才是真·密钥失效。
- `package.json` 补 `scripts.test` / `scripts.validate`（此前没有）。

## 0.1.1

- 多后端搜索/抓取 + 本地 Firefox 渲染兜底；失败分类后重排候选（Plan B/C）。
