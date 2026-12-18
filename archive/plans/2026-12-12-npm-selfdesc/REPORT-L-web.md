# REPORT — L-web（`web-search/`）

批次：2026-12-12-npm-selfdesc · 范围：**只改 `web-search/README.md`**（未改源码、未改 package.json、未 commit、未动 `allow-undeclared-env.txt`）。

## 1. 改动文件

| 文件 | 变化 |
|---|---|
| `web-search/README.md` | +133 / −14；补 `## 安装`、`## 环境变量`、`## 排障与已知限制（失败看哪里）`；清 MCP 示例里的本机路径；Firefox 默认路径标注平台差异；首段补「三个面」一句 |

其它文件 0 改动（`git status` 里其它包的 M 属并发 lane）。

## 2. gate 读数（`bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh web-search`）

改前：

```
FAIL web-search：A=FAIL B=FAIL C=FAIL D=FAIL
  - A：README 没有公开安装方式（`pi install npm:<name>` / `npm i <name>`），也没声明「本包不单独启用」
  - B：README 没有「变量｜默认｜关掉方式」表（表头要含「默认」，行首写 `PI_…`）
  - B：README 未提及代码里读的 env：PI_FIREFOX_PROFILE
  - C：没有「已知限制 / 失败看哪里」段
  - D：命中本机专有事实：README.md:236 「command": "/usr/bin/node"
== 合计：PASS=0 FAIL=1 SKIP=0
rc=1
```

改后：

```
PASS web-search：A=PASS B=PASS C=PASS D=PASS
== 合计：PASS=1 FAIL=0 SKIP=0
rc=0
```

## 3. 测试读数

- `cd web-search && npm test`（= `node --test 'test/*.test.mjs'`）：**tests 49 / pass 49 / fail 0**（改前改后一致；`grep -rn README test/` 无命中 ⇒ 文档改动不可能影响断言）。
- `node --test test/`（任务是「有 test/ 就跑这个」）在本机 **node v24.22.0 直接报 `Cannot find module '<pkg>/test'`**，即该调用形式在当前 node 上不可用（把目录当模块解析），不是测试失败；因此以包自带 `npm test` 为准。

## 4. 逐条对应（A/B/C/D）

- **A** 新增 `## 安装`：`pi install npm:pi-web-search-local` + 一句「装上后三个工具与 `/websearch` 自动可用」；另给 CLI/MCP 的独立跑法（`npm install -g pi-web-search-local`、MCP 示例 `"command": "node"` + `"args": ["<repo>/mcp-server.mjs"]`，并写明全局 bin 写法 `pi-web-search-mcp`、缺 `mcp-stdio-server` 时的报错边界）。
- **B** 新增 `## 环境变量`，三张表（PI_ 前缀 / 非 PI_ 前缀 / 后端凭据），表头均为「变量 | 默认 | 关掉 / 改法」。覆盖代码实际读到的全部变量：
  `PI_CODING_AGENT_DIR`、`PI_FIREFOX_BIN`、`PI_FIREFOX_HEADED`、`PI_FIREFOX_PROFILE`、`PI_WEBSEARCH_KEYRING_TIMEOUT_MS`（= gate 读到的全集），加 `WEBSEARCH_KEYRING` / `WEBSEARCH_DEFAULT_PROVIDER` / `WEBSEARCH_TIMEOUT_MS` / `WEBSEARCH_MAX_CONTENT_CHARS` / `BROWSERFETCH_SEARCH_URL` / `HTTPS_PROXY|HTTP_PROXY|NO_PROXY` 与 6 组 `*_API_KEY`。默认值逐个读源码核准（`config.ts:99-129,428-432`、`bin/browserfetch.mjs:29,45-55,234`、`providers.ts:449-459`、`tools.ts:26-28`、`config.ts:103-110`）。旧 provider 表合并进凭据表，每行写明「未设置 ⇒ `auto` 跳过该 provider」。
- **C** 新增 `## 排障与已知限制（失败看哪里）`：先写「**无状态文件**：不写审计日志、不落运行状态」（源码只写 `<agentDir>/web-search.env`、`<agentDir>/web-search.json`、`~/pi-firefox/browserfetch-*`、`~/pi-firefox/headed`，均已在表内），再给「现象 → 看这里」六行，最后「已知限制」六条含 WAF/Cloudflare 降级顺序（`brightdata`/`firecrawl` → Firefox → 普通 API）、Bright Data 5–30 s、keyring 无 `secret-tool` 时退化为 miss（→ `.env`/`process.env`/JSON）、cwd 项目配置只认 `priority`/`enabled`、无缓存、node ≥ 22.19。
- **D** `/usr/bin/node` 与 `/path/to/web-search/mcp-server.mjs` 已删（两处 MCP 示例均改为 `node` + `<repo>/mcp-server.mjs`）；无 `/home/<user>`、`/Users/…`、`PiliPlus`。`/usr/bin/firefox` 保留但标注为「代码内建的 Linux 路径」，并写明 macOS 需设 `PI_FIREFOX_BIN`（app bundle 举例）——这属**代码真值**，删掉会让读者以为是别的东西。
- **E（人工）**：`package.json` 的 description 说「thin multi-provider web search + content extraction for pi、curl 上的 6 家 + 本地 Firefox 兜底、凭据来自 keyring 或 0600 `.env`、同一实现支撑扩展/CLI/MCP」。README 首段现在同样四件事（多 provider + 取正文、`curl` 薄适配、`browser` 兜底、keyring/`.env`、三个面），且默认行为一致（`auto` 默认、Firefox 排最后）。**结论：一致，未改 description。**

## 5. 残余 / 需要父会话决策的

1. **不需要 env 豁免**：`allow-undeclared-env.txt` 未改，代码读到的 `PI_*` 全部进了 README 表。
2. **E 的弱不一致（不在本 lane 权限内）**：`index.ts:77` 的 `web_search` **promptSnippet** 只列 6 家 HTTP 后端、漏 `browser`，而 `promptGuidelines` 讲了 Firefox 回退。属源码（改则违 POLICY §5.1「只改文档」），建议父会话记入 CLOSE OUT 的 E 尾项。
3. **`node --test test/` 形式在 node 24 不可用**（见 §3）；若批次模板要求该命令，建议改为 `npm test`。
4. gate D 的正则含 `/usr/bin/node` 但不含 `/usr/bin/firefox`，所以 `PI_FIREFOX_BIN` 的默认值不会打红；这一处已人工补齐平台说明。
