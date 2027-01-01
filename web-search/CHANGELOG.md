# Changelog

## 1.0.0 — breaking (unreleased)

- Public search, extraction and stdio now use `pi-web-access` directly. Remove the old tools, `/websearch`, `websearch`, `pi-web-search-mcp` and `web-search-core` dependency.
- Keep only `firefox_search` and `firefox_fetch` with an explicit dedicated headed profile. [Migration and rollback](README.md).

## 0.6.7 — 2026-12-31

- 启动不再检查全部后端凭据，仅在使用后端或显式检查状态时解析。

## 0.6.6 — 2026-12-29（README 同步 + search-core 适配单测）

- README 同步 web-search-core 委派/清洗口径与 `>=0.1.0` 依赖说明；新增 search-core 适配单测夹具。行为不变（28）。

## 0.6.5 — 2026-12-28（内部依赖改宽松范围）

- 内部依赖范围由 `^x.y.z` 改为宽松下限 `>=x.y.z`（不锁大版本；仅内部 API 不兼容变更时抬下限）；无代码/行为变化，用例数不变。

## 0.6.4 — 2026-12-23（删重复核心逻辑测试）

- 删除与独立核心仓 `web-search-core` 纯重复的 3 个测试文件（keyring / project-config-trust / web-search，均为直测 core 实现）；保留适配层专属 dependency-floors 与两个 bin/入口契约测试（cli-exit-codes、mcp-server）。
- 行为无变化；用例 51→16。

## 0.6.3 — 2026-12-23（web-search-core 目录说明同步）

- README/依赖下限测试中的独立核心仓路径同步为 agent-extras 四类布局（`agent-tools/published-npm-packages/web-search-core`）；行为无变化，用例 51 未变。

## 0.6.2 — 2026-12-22（拆分为薄 pi 适配包，通用核心发到 web-search-core ^0.1.0）

- 包拆分为薄 pi 适配层：通用搜索/抓取、keyring/.env 凭据、Firefox 兜底、`websearch` CLI 与 MCP stdio server 迁到独立仓 `web-search-core`（首发 `0.1.0`）；本包只保留 pi 扩展入口 `src/index.ts`、`bin/websearch.mjs` 与 `mcp-server.mjs` 包装。
- `dependencies` 改为唯一运行时依赖 `web-search-core ^0.1.0`（原 `pi-plugin-kit` / `mcp-stdio-server` 经由核心包使用，不再直接声明）。
- npm 名/导出/bin/peerDeps 保持；用例 51 未变。
- 发布顺序：先发 `web-search-core@0.1.0`，再发本包（tarball 唯一运行时依赖）。

## 0.6.1 — 2026-12-21（发布面：依赖下限抬到 kit ^0.6.13 / mcp-stdio-server ^0.2.5）

- `dependencies` 下限抬升：`pi-plugin-kit ^0.6.7 → ^0.6.13`（`bin/websearch.mjs` / `mcp-server.mjs` 使用 `registerTsStrip` / `isTypeScriptUnsupported`）、`mcp-stdio-server ^0.2.3 → ^0.2.5`（`mcp-server.mjs` 使用 `textResult`）。
- 版本 `0.6.0 → 0.6.1`：无新增可见行为，仅让安装面能解析到含新导出的 provider 版本；用例 50 未变。

## 0.6.0 — 2026-12-19（去掉 jiti 依赖：包内 TS 源码加载改走 `stripTypeScriptTypes` loader）

- **不再依赖 `jiti`**：新增 `bin/ts-strip-loader.mjs`（`node:module` 的 `stripTypeScriptTypes` load hook，照 `pi-wechat-gateway` 同款实现）；`bin/websearch.mjs` 与 `mcp-server.mjs` 启动时 `register()` 该 loader，再用原生 `import()`（`pathToFileURL`）加载 `src/*.ts`；两个入口的 shebang 加 `--disable-warning=ExperimentalWarning`。
  - 装在 `node_modules` 下也可用（Node 内置类型剥离拒绝 node_modules 下的 `.ts`）。
  - 错误语义保留：Node 构建没有内置 TypeScript 支持（`ERR_NO_TYPESCRIPT`）时输出明确报错 —— CLI 退出码 `4`（环境不可用），MCP 退出码 `1`。
  - 前提：Node >= 22.19 且该构建启用 `stripTypeScriptTypes`（官方构建 / fnm / pi 自带 Node）。
- `package.json` 删 `dependencies.jiti`；删掉不再需要的 `bin/jiti.mjs`；`files` 的 `bin` 已含新 loader，无需改动。
- `test/mcp-server.test.mjs` 去掉以 jiti 存在性为条件的 skip 门（`resolveJiti` 导入已删），6 条 MCP 用例恒运行；用例 50 未变。
- README 同步：安装前提（Node 需支持 `stripTypeScriptTypes`）、退出码表 `4` 的含义、依赖说明与布局行。

## 0.5.8 — 2026-12-19（剥离预注入提示字段 + 清理 24h 残留 profile）

- `web_search` / `web_fetch` / `web_providers` 工具注册对象删除 3 处 `promptSnippet` 与 `web_search` 的 `promptGuidelines`（预注入提示字段已剥离）；`description` / `parameters` / 执行行为不变。
- `bin/browserfetch.mjs` 启动时清理 `browserfetch-*` 且 mtime 超 24h 的残留临时 profile（`PI_FIREFOX_PROFILE` 不动）；用例 50 未变。

## 0.5.7 — 2026-12-19（providers.ts 按 provider 拆分）

- `src/providers.ts` 拆 `src/providers/{shared,firecrawl,brave,exa,tavily,brightdata,anysearch,browser,index}.ts` + barrel（2 导出+5 类型不变）；browser 的 `HELPER_PATH` 改 `../../bin/browserfetch.mjs`；`tsconfig.json` include 改 `src/**/*.ts`；README 布局行同步；无行为变化；用例 50 未变。

## 0.5.6 — 2026-12-19（config 提 keyring 子模块）

- `src/config.ts` 的 keyring 部分提到 `src/keyring.ts`，`config.ts` 保留原导出（20 个符号含 type-only 重导出）；同步 `mcp-server.mjs` 等路径引用与头注释压缩；无行为变化；用例 50 未变。

## 0.5.5 — 2026-12-19（源码移入 src/ 形态收敛）

- 包根 5 个 `.ts` 源码（index/config/providers/client/tools）移入 `src/`；同步相对 import（含 `providers.ts` 的 `../bin/browserfetch.mjs`、`bin/websearch.mjs`、`mcp-server.mjs` 与测试）；`package.json` 的 `pi.extensions` / `exports["."]` 改 `./src/index.ts`、`files` 用 `src` 替换根条目；无行为变化；用例 50 未变。

## 0.5.4 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 50 未变。

## 0.5.3 — 2026-12-18（描述/README 刷新）

- kit pin 0.6.7（无代码/行为变化）；用例 50 未变。

## 0.5.2 — 2026-12-18（capability-converge3 收口）

- capability-converge3 lane I：config.ts 删内联 readJsonFile 改走 kit readJson（invalidConfigFiles/坏 JSON 报 78 保留）；kit pin 0.6.6；用例 49→50。

## 0.5.1 — 2026-12-18（capability-converge2）

- `config.ts` 的内联原子写（tmp+rename）改为委托 `pi-plugin-kit` `writeFileAtomic`（保留 0600 权限/失败清理/抛错语义）。
- `pi-plugin-kit` pin 0.6.1 → 0.6.5。
- 用例 49（未变）。

## 0.5.0 — 2026-12-18

- **默认不设内容/输出/结果数上限**：`maxContentChars` 20000 → 0（不限制）、`MAX_OUTPUT_CHARS` 40000 → 0
  （新增 `PI_WEBSEARCH_MAX_OUTPUT_CHARS` / `config.maxOutputChars` 可设）、`limit` 未传时不再客户端截 5
  （各 provider 上限仍在；limit=0 时各 provider 取自身最大）；snippet 截断改按 `maxContentChars` 口径。README 同步；用例 49（未变）。

## 0.4.0 — 2026-12-14

- **`./tools` 从 `package.json` 的 `exports` 摘掉**（`tools.ts` 保留：扩展与 MCP 都在包内相对 import）：
  全仓 + 三个外部仓零 import 命中。不兼容变更，抬 minor；工具/命令行为无变化。

## 0.3.7 — 2026-12-13

- 依赖 `pi-plugin-kit` 0.6.1（纯 repin，代码与行为无变化）。

## 0.3.6 — 2026-12-12

- 纯重发（代码无行为变化）：依赖 pin 对齐 —— `pi-plugin-kit` 0.2.1 → 0.6.0（只用 `agentDir()`）、
  `mcp-stdio-server` 0.2.1 → 0.2.3。
- 0.3.5 之后改的 README（安装段、env 与排障表、去掉 `/usr/bin/node` 与 `/path/to`）随本版进入 npm 包。
  用例 49（1 条真网络 live 用例断网时 skip）。

## 0.3.5 — 2026-12-09

- **LICENSE 署名统一为 `Qianhui Xu`**（原写的是另一种拼法，与本包自己的 `author` 不一致）。
- `files` 补 `LICENSE` 与 `docs`（README 首行引 `docs/demo.png`，此前不在 tarball 里 ⇒ npm 页面图裂）。
- `peerDependencies["@earendil-works/pi-coding-agent"]` `"*"` → `">=1.8.0"`（按实测最低可用版本收紧；`typebox` 仍是 `*`）。

## 0.3.4 — 2026-12-09

- `description` 重写：补本地 Firefox 渲染兜底、keyring/`.env` 凭据来源，以及「扩展 / `websearch` CLI / MCP server 共用同一实现」；补 `keywords`（原来为空）与 `author`。
- **发布面（无代码变化）**：`homepage` / `bugs` 改指公开源码快照 `xiaquwan1001/pi-plugins-src`（此前指向私有开发仓，npm 页面上的链接对读者是 404）。
- 依赖 pin：`pi-plugin-kit` 0.2.1、`mcp-stdio-server` 0.2.1。

## 0.3.3 — 2026-12-09

- `mcp-stdio-server` 依赖 0.1.0 → 0.2.0（`notifications/cancelled` 取消能力只在 0.2.0 里）。
第 7 轮审计整改（A2-F5/F7/F8/F11/F12/F13/F17/F19/F20 + F6/F14/F21 的消费者侧）。

### 行为变化

- **CLI `key` / `default` 校验 provider（A2-F5）**：未知 id 现在是一行 `Unknown provider "…"` + 退出码 2，
  不再抛栈退 1（`key`）或把坏值写进 `WEBSEARCH_DEFAULT_PROVIDER` 再退 0（`default`，之后所有
  `search`/`fetch` 都会退 2）。`saveCredential` 的抛错在调用点包成退出码 2，用户看不到栈。
- **新子命令 `websearch zone <provider> <zone>`（A2-F19）**：纯 CLI 用户不再需要手改 `.env` 才能配
  Bright Data 的 SERP zone（与 `/websearch zone` 写同一个位置）。
- **`web_providers` 非法 `action` 报错（A2-F11）**：schema 的 enum 只是 advertise，服务端以前把
  `action: "bogus"` 当 `test` 跑（真烧一轮额度）；现在直接报 `action must be "list" or "test"`。
- **`web_search` 总预算（A2-F12）**：一次调用跨所有 fallback 候选共用一个 `maxTotalMs`（默认 120 s），
  每轮 timeout 被剩余预算截断，到点就带已有 attempts 报错——没有 `signal` 的 MCP 客户端不再可能
  卡 ~7×65 s。
- **`web_providers list` 带每个后端的 docs URL（A2-F17）**：`Provider.docs` 之前零消费者。
- **执行失败不再讲成网络故障（A2-F20）**：`spawn` 失败（curl 没装 / 不可执行 / ENOENT）现在报
  `command failed to run (spawn error …)`，不再变成 `HTTP 0 (network / DNS / TLS / timeout)`。
- **MCP 取消真的会传下去（A2-F6）**：`mcp-stdio-server` 把 `notifications/cancelled` 变成 abort，
  `callTool` 再把 `signal` 透进 `tools.ts` 的 `ToolSession`——在途 curl / Firefox 会被停掉，
  而不是“客户端不等了、服务端跑满 60 s”。

### 内部

- **`setEnvValue` 原子写（A2-F7）**：`<path>.<pid>.tmp` + `renameSync`，失败 `rmSync(tmp, {force:true})`；
  `.env` 不再可能被并发写截成半截（以前扩展 + CLI 同时写就会，后果是下次全部 401）。
- **尊重 `PI_CODING_AGENT_DIR`（A2-F8）**：`GLOBAL_ENV_PATH` / `GLOBAL_CONFIG_PATH` / `<agent dir>/.env`
  三处改走 `pi-plugin-kit` 的 `agentDir()`，新增依赖 `pi-plugin-kit@0.2.0`。用 `pi --agent-dir` 起的
  会话从此能找到同一个 key 库。
- **发布面（A2-F13/F17）**：`files` 补 `CHANGELOG.md`（tarball 里终于带上）；删掉零 import 的
  `@earendil-works/pi-ai` peer + 对应 `peerDependenciesMeta`；`engines.node` 对齐 `>=22.19.0`；
  删 `bin/browserfetch.mjs` 里未使用的 `target`。
- **`bin/exec.mjs`（A2-F20）**：加 `proc.on("error")` → `code: -1`（并把 `e.message` 放进 stderr），
  每条结算路径都摘掉 abort 监听（以前每次调用都往共享 signal 上挂一个、`close` 时不摘）。
- **测试**：`test/cli-exit-codes.test.mjs` 加 4 条（`key` / `default` 未知 provider 不吐栈不建文件、
  `zone` 写入 0600 且不留 `.tmp`、`PI_CODING_AGENT_DIR` 生效）；`test/mcp-server.test.mjs` 的真网络用例
  改成 `t.skip()` 后 `return`（以前断网时会变成假红）。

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
