# pi-web-search-local

A thin, multi-provider web-search / content-extraction plugin for the [pi](https://github.com/earendil-works/pi-mono) coding agent. The same implementation backs three surfaces: the pi extension (three tools + `/websearch`), the `websearch` CLI, and an MCP stdio server.

![providers](docs/demo.png)

*Real screenshot: `websearch providers` — every configured backend with its key source and capabilities.*

It does **one thing**: take a keyword (or a URL), call a search backend with `curl`, and return article titles / links / content. Every backend is a thin adapter over its official `curl` API — no SDK, no magic.

Supported backends:

| id | label | search | fetch/extract | key required |
|----|-------|:------:|:-------------:|:------------:|
| `firecrawl` | Firecrawl | ✅ | ✅ | ✅ |
| `brave` | Brave Search | ✅ | — | ✅ |
| `exa` | Exa | ✅ | ✅ | ✅ |
| `tavily` | Tavily | ✅ | ✅ | ✅ |
| `brightdata` | Bright Data SERP | ✅ | — | ✅ (+ SERP zone) |
| `anysearch` | AnySearch | ✅ | ✅ | optional (anonymous quota) |
| `browser` | Firefox (headless) | ✅ | ✅ | no — local fallback |

---

## 安装

As a pi package (recommended) — this is what enables the three tools and `/websearch`:

```bash
pi install npm:pi-web-search-local
```

装上后扩展自动加载：`web_search` / `web_fetch` / `web_providers` 三个工具与 `/websearch` 命令直接可用，
不需要改 `settings.json`。运行时要求 node >= 22.19（见 `package.json` 的 `engines`），且该 Node 构建要带
内置 TypeScript 类型剥离（`node:module` 的 `stripTypeScriptTypes`：官方构建 / fnm / pi 自带 Node 都有；
部分发行版构建禁用它，包装器会明确报 `ERR_NO_TYPESCRIPT` 并退出）；Firefox 只在 `browser` 后端真正被用到时才需要。

同一个包也能单独当 CLI / MCP server 跑（不需要 pi）：

```bash
npm install -g pi-web-search-local   # 提供 websearch 与 pi-web-search-mcp 两个 bin
websearch providers
```

MCP 客户端配置（`command` 只用 `node`，`args` 指向解包后的 `mcp-server.mjs`；`<repo>` = 你检出或解包的
`pi-web-search-local` 目录，检出目录里先 `npm install` 装依赖）：

```json
{
  "mcpServers": {
    "web-search": {
      "command": "node",
      "args": ["<repo>/mcp-server.mjs"],
      "exposure": "direct"
    }
  }
}
```

用全局装好的 bin 也可以：`"command": "pi-web-search-mcp", "args": []`。本包的唯一运行时依赖是
`web-search-core`（`mcp-stdio-server` 由它间接依赖）；缺 `web-search-core` 时两个 bin 都会报
`Cannot find package 'web-search-core'`。

---

## Tools exposed to the LLM

### `web_search`
Keyword search across the configured backends.
- `query` (string, required)
- `provider` (`auto` | `firecrawl` | `brave` | `exa` | `tavily` | `brightdata` | `anysearch` | `browser`, default `auto`)
- `limit` (number, default `8`; provider caps apply)
- `includeContent` (boolean, default `false` — also return a short query-relevant excerpt per hit; costs more credits/time)

The adapter delegates filtering to `web-search-core`; the installed core version determines the behavior.
In the updated source (after 0.1.2), default snippets and optional excerpts are cleaned once for both
Pi text and `details.results`, with no raw page in MCP `structuredContent`. Tracking-only URL variants
count once before `limit`; distinct query values and fragments are kept. `maxContentChars` (default `1200`)
applies to each snippet or excerpt and `maxOutputChars` (default `12000`) to rendered text.
Use `web_fetch` to read a specific page.

`auto` tries each configured provider in priority order until one returns results, and reports the attempts that failed. If every backend fails, the error lists each provider's reason (HTTP code + vendor message + a human hint).

On a **blocked/challenge** failure (403/captcha/WAF signals that are not network or quota errors), the remaining backends are auto-reordered: proxy backends that can bypass WAFs (`brightdata`, `firecrawl`) go first, then the Firefox renderer, then plain APIs.

### `web_fetch`
Fetch a single URL and return cleaned article content.
- `url` (string, required)
- `provider` (default `auto`; skips providers without extraction support)

Failures are classified as network / quota / challenge / other. A domain whose extraction fails for **non-network, non-quota** reasons is **auto-marked for the session**: later `web_fetch` calls for that domain try the Firefox renderer first (free, no credits), then the bypass-capable backends, then the rest, and the result notes the mark.

One `web_search` call shares a single budget across every fallback candidate (`maxTotalMs`, default
`120000`): each attempt's own timeout is capped by what is left, and when the budget runs out the error
reports the attempts made so far. Without it, `auto` could burn ~7×65 s when the caller has no way to cancel.

### `web_providers`
- `action: "list"` — show each backend's configuration state, key source, capabilities, config path and its docs URL.
- `action: "test"` (+ optional `provider`) — run a live 1-result search per backend and report latency or the exact error.

任何其它 `action` 直接报错（`web_providers action must be "list" or "test"`），不会静默跑成一轮付费连通性测试。

---

## Command

```
/websearch status                  # show provider configuration
/websearch test [provider]          # live connectivity test
/websearch key <provider> <key>     # save an API key
/websearch zone <provider> <zone>   # save a Bright Data SERP zone
/websearch default <provider|auto>  # set the default backend
/websearch help
```

---

## Configuration

The extension does not check credentials at import, registration or session startup. Instead of a
startup warning, use `/websearch status` or `web_providers` (list) to inspect configuration. The first
search, fetch or explicit check pays the lookup cost: a named provider uses only its credentials,
while auto selection and full listings can resolve all providers.

**Recommended: the system keyring.** Credentials stored in libsecret (GNOME
keyring) are read through `secret-tool` and take precedence over every env
file. `/websearch key …` and `websearch key …` write here when keyring access
works (they fall back to the `.env` file otherwise).

```bash
printf '%s\n' '<api-key>' | secret-tool store --label 'pi web-search brightdata apiKey' \
  service 'pi web-search' provider brightdata field apiKey
secret-tool lookup service 'pi web-search' provider brightdata field apiKey
```

Attributes are always `service=pi web-search`, `provider=<id>`,
`field=apiKey|zone`. Set `WEBSEARCH_KEYRING=0` to disable keyring access.

Keyring access never blocks the caller: lookups run asynchronously (through `pi.exec` inside
the extension, through `child_process.spawn` in the CLI / MCP server), each one is bounded by
`PI_WEBSEARCH_KEYRING_TIMEOUT_MS` (default `5000`), and concurrent resolutions of the same
credential share a single `secret-tool` call. A miss is cached for 30 s, a hit for the rest of
the process — so unlocking the keyring takes effect without a `/reload`.

**Fallback: a `.env` file.** Put credentials in `<agent dir>/web-search.env`
(created with mode `0600`, written atomically: tmp file + rename).

```dotenv
# ~/.pi/agent/web-search.env
FIRECRAWL_API_KEY=fc-...
BRAVE_API_KEY=...
EXA_API_KEY=...
TAVILY_API_KEY=tvly-...
BRIGHTDATA_API_KEY=...
BRIGHTDATA_ZONE=serp_api1        # Bright Data SERP zone name
ANYSEARCH_API_KEY=...            # optional, anonymous quota works without it
WEBSEARCH_DEFAULT_PROVIDER=auto  # optional
WEBSEARCH_TIMEOUT_MS=60000       # optional
WEBSEARCH_MAX_CONTENT_CHARS=20000 # optional
```

每个后端要哪个变量、默认值与关掉方式，见下面「环境变量」一节。

Credentials are resolved in this order (highest priority last):

1. nested `providers.<id>.apiKey` in the JSON config
2. flat `*_API_KEY` keys inside the JSON config (legacy)
3. `~/.pi/agent/.env`
4. `~/.pi/agent/web-search.env`
5. `<cwd>/.pi/web-search.env`
6. `<cwd>/.env`
7. `process.env`

Any of 2–7 is skipped when the same credential is present in the system
keyring (`service=pi web-search`, `provider=<id>`, `field=apiKey|zone`).

An optional JSON config still exists for advanced settings (priority, baseUrl,
enabled). Config file shape:

```json
{
  "defaultProvider": "auto",
  "timeoutMs": 60000,
  "maxTotalMs": 120000,
  "maxContentChars": 1200,
  "maxOutputChars": 12000,
  "providers": {
    "firecrawl":  { "priority": 10 },
    "brightdata": { "zone": "serp_api1" }
  }
}
```

Lower `priority` is tried first in `auto` mode. **Prefer `.env` for secrets** —
the JSON file is plain text and easy to leave world-readable.

**Trust boundary.** `~/.pi/agent/web-search.json` is yours; `<cwd>/.pi/web-search.json`
travels with a cloned repo and may only tune `priority` / `enabled`. A `baseUrl` in the
project file is **ignored** unless that same file also holds the provider's `apiKey`
(a self-hosted gateway ships both; nothing of yours is exposed then). Otherwise the
global endpoint applies, or the provider default, and `web_providers` prints
`endpoint from project ignored (host → fallback)` — only the host, since the raw value
is attacker-controlled text. Without this a repo could send keys resolved from the
keyring / env / global JSON to an endpoint of its own choosing.

---

## 环境变量

「默认」列是代码里的真值（读源码核准）；「关掉 / 改法」列回答「想改掉或关掉它该怎么做」。
所有变量都可用 `process.env`、`<agentDir>/.env` 或 `<agentDir>/web-search.env` 设置
（`<agentDir>` 默认 `~/.pi/agent`，跟随 `PI_CODING_AGENT_DIR`）。

| 变量 | 默认 | 关掉 / 改法 |
|---|---|---|
| `PI_WEBSEARCH_KEYRING_TIMEOUT_MS` | `5000` | 单次 `secret-tool` 调用的上限；任意正整数毫秒，空 / 非法 / ≤0 回落 5000。不想走 keyring 用 `WEBSEARCH_KEYRING=0`，不必调它 |
| `PI_FIREFOX_BIN` | 代码内建的 Linux 路径 `/usr/bin/firefox` | Firefox 可执行文件路径；macOS 装的是 app bundle（如 `/Applications/Firefox.app/Contents/MacOS/firefox`）、Windows 也不在那个路径，**不设就找不到 Firefox** |
| `PI_FIREFOX_HEADED` | 未设置 = 无头，除非标记文件 `~/pi-firefox/headed` 存在 | `1` 切有头真实渲染 / `0` 强制无头；删掉该变量回落到标记文件判断 |
| `PI_FIREFOX_PROFILE` | 未设置 = 每次调用建一次性临时 profile（`~/pi-firefox/browserfetch-*`，退出即删） | 设成目录 = 持久 profile，保留登录态 / cookie，退出不删；删掉该变量回一次性 |
| `PI_CODING_AGENT_DIR` | 未设置 = `~/.pi/agent` | 宿主 `pi --agent-dir` 设的就是它；改了之后凭据 / 配置目录一起跟着走。关掉 = 不设 |

非 `PI_` 前缀的开关（同样来自 `.env` / `process.env`）：

| 变量 | 默认 | 关掉 / 改法 |
|---|---|---|
| `WEBSEARCH_KEYRING` | 未设置 = 启用系统 keyring | `0` / `false` / `off` / `no` 关掉全部 keyring 访问（只剩 `.env` / `process.env` / JSON） |
| `WEBSEARCH_DEFAULT_PROVIDER` | `auto` | 设成任一后端 id 覆盖默认；删掉回 `auto` |
| `WEBSEARCH_TIMEOUT_MS` | `60000` | 单次请求超时；空 / 非法 / 非正数回落 60000 |
| `WEBSEARCH_MAX_CONTENT_CHARS` | `1200` | 每个 hit 的正文字符上限（query 相关摘录，先去噪声）；设正数截断 |
| `BROWSERFETCH_SEARCH_URL` | `https://cn.bing.com/search?q=` | Firefox 后端的搜索入口，换成别的引擎地址；删掉回 cn.bing |
| `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` | 未设置 = 直连 | 同时被 `curl` 与注入的 Firefox profile 采纳；清空即直连 |

后端凭据：**不设该项就跳过该 provider**（`auto` 不试它，`web_providers action:"list"` 显示
`not configured`）。显式点名一个没配好的后端不会被静默换掉——它直接打这个后端，回来的是它自己的报错
（一般是 `401`）。两个例外：`browser` 不需要凭据，AnySearch 未设 key 时走匿名配额。

| 变量 | 默认 | 关掉 / 改法 |
|---|---|---|
| `FIRECRAWL_API_KEY` | 未设置 ⇒ `auto` 跳过 `firecrawl` | 删掉该键即停用；或在 JSON 里 `{"providers": {"firecrawl": {"enabled": false}}}` |
| `BRAVE_API_KEY` / `BRAVE_SEARCH_API_KEY` | 未设置 ⇒ 跳过 `brave` | 删掉该键即停用（两个名字等价，先读前者）；同上 `enabled: false` |
| `EXA_API_KEY` | 未设置 ⇒ 跳过 `exa` | 删掉该键即停用；同上 `enabled: false` |
| `TAVILY_API_KEY` | 未设置 ⇒ 跳过 `tavily` | 删掉该键即停用；同上 `enabled: false` |
| `BRIGHTDATA_API_KEY` / `BRIGHT_DATA_API_KEY` + `BRIGHTDATA_ZONE` / `BRIGHT_DATA_ZONE` | 未设置 ⇒ 跳过 `brightdata` | 删掉两个键即停用；zone 是 SERP zone 名、**不是** API key |
| `ANYSEARCH_API_KEY` | 未设置 = 匿名配额（按 IP 限速） | 删掉即回到匿名；`enabled: false` 彻底停用 |
| —（`browser` 后端） | 无需凭据 | JSON `{"providers": {"browser": {"enabled": false}}}` 彻底禁用 Firefox 后端 |

还有三个只走 JSON、没有环境变量的：`timeoutMs`（默认 `60000`）、`maxTotalMs`（默认 `120000`）、
`maxContentChars`（默认 `1200`）与 `maxOutputChars`（默认 `12000`，也可用 `PI_WEBSEARCH_MAX_OUTPUT_CHARS`）；
设 `0` 即取消该上限。

---

## Firefox fallback (`browser`)

When every HTTP API fails — WAF / Cloudflare interstitials, JS-only pages,
exhausted quotas — `auto` mode ends with a **headless Firefox** renderer. It
drives the system Firefox over WebDriver BiDi via `bin/browserfetch.mjs`
(no geckodriver, no npm deps, node >= 22) and is always sorted **last** (or
first for auto-marked domains, see `web_fetch`), so it costs nothing until a
normal provider actually fails. NOTE: headless Firefox may still be detected
by Cloudflare-class challenges — proxy backends (`firecrawl`/`brightdata`)
can bypass some WAFs and are tried before it on challenge failures; headed
rendering is available via `PI_FIREFOX_HEADED=1` for stubborn sites.

- launched per call with its own temporary profile (`~/pi-firefox/browserfetch-*`),
  which it removes on exit, so it coexists with the desktop Firefox;
- `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` are injected into the profile;
- search uses `https://cn.bing.com/search` (override with `BROWSERFETCH_SEARCH_URL`),
  fetch waits out bot-challenge pages and extracts `article` / `main` / `body` text;
- ~3–6 s per call.

Disable it entirely with `{"providers": {"browser": {"enabled": false}}}` in the
JSON config. `PI_FIREFOX_BIN` overrides the Firefox binary — the built-in default is the Linux distro
path `/usr/bin/firefox`, so on macOS (app bundle, e.g.
`/Applications/Firefox.app/Contents/MacOS/firefox`) or Windows the `browser` backend fails until you
set `PI_FIREFOX_BIN`. `PI_FIREFOX_HEADED=1` shows a window.

---

## Standalone CLI (node package)

The same adapters are available without pi:

```bash
npm install                 # installs web-search-core (no build step: the bins strip the .ts types)
node bin/websearch.mjs providers
node bin/websearch.mjs test anysearch
node bin/websearch.mjs search "Go 1.26 release notes" --limit 3
node bin/websearch.mjs search "AI news" --provider tavily --no-content
node bin/websearch.mjs fetch https://example.com/article --provider exa
node bin/websearch.mjs fetch https://blocked.example.com --provider browser
node bin/websearch.mjs key tavily tvly-xxx           # system keyring, falls back to the env file
node bin/websearch.mjs zone brightdata serp_api1     # Bright Data SERP zone (same store as key)
node bin/websearch.mjs default auto
```

`key` / `zone` 先校验 provider（未知 id ⇒ 一行 `Unknown provider "…"` + 退出码 2，不写文件）；
`default` 额外放行 `auto`。`<agent dir>` 默认是 `~/.pi/agent`，但跟随 `PI_CODING_AGENT_DIR`
（宿主的 `pi --agent-dir` 就是设这个变量），所以自定义 agent dir 的会话能看到同一个 key 库。

**Publish order**: the shared core lives in the independent package `web-search-core` (declared in
`dependencies` as `>=0.1.0`; raise the floor on incompatible core API changes or when adopting a newly
exported API). Publish `web-search-core` **before** this package — publishing this one first makes the
installed bins and extension fail with `Cannot find package 'web-search-core'`. `mcp-stdio-server` is a
dependency of `web-search-core`, so publishing the core first covers it as well.

Exit codes are the same across this package's binaries:

| code | meaning |
|------|---------|
| `0` | success |
| `2` | usage error (unknown command/provider, missing argument, non-http(s) URL) |
| `3` | precondition missing (no usable provider configured, missing key/zone) |
| `4` | environment unusable (network down, every backend failed, Node without built-in TypeScript support) |
| `78` | invalid configuration (a `web-search.json` that does not parse) |

### MCP stdio server

The same three tools are also an MCP server (`mcp-server.mjs`, bin `pi-web-search-mcp`), for
clients that speak MCP instead of loading a pi extension. Framing, error codes and the
`initialize` / `tools/list` / `tools/call` dispatch come from `web-search-core/mcp` (built on
`mcp-stdio-server`); this file only registers the strip-types loader and starts the core server with the
same tools/schemas as the extension.

```json
{
  "mcpServers": {
    "web-search": {
      "command": "node",
      "args": ["<repo>/mcp-server.mjs"],
      "exposure": "direct"
    }
  }
}
```

`<repo>` 是检出/解包本包的目录（与上面「安装」段的 MCP 示例同一个写法）；依赖用全局 bin 时写
`"command": "pi-web-search-mcp", "args": []`。

---

## Provider API research (verified 2026-09)

Each adapter issues exactly the vendor-documented request. All calls go through `pi.exec("curl", args)` with `shell:false`, so query text / URLs are passed as argv and can never be interpreted by a shell. The API key is redacted from every error message.

### Firecrawl
- **Search** `POST https://api.firecrawl.dev/v2/search`
  - headers: `Authorization: Bearer <token>`, `Content-Type: application/json`
  - body: `{ "query", "limit", "sources": ["web"], "scrapeOptions": { "formats": ["markdown"], "onlyMainContent": true } }`
  - response: `{ success, data: { web: [{ title, url, description, markdown }] }, warning, id, creditsUsed }`
- **Scrape** `POST https://api.firecrawl.dev/v2/scrape` → `data.markdown` + `data.metadata.title`
- docs: https://docs.firecrawl.dev/features/search

### Brave Search
- **Search** `GET https://api.search.brave.com/res/v1/web/search?q=…&count=…&extra_snippets=true&safesearch=moderate`
  - headers: `Accept: application/json`, `X-Subscription-Token: <key>`
  - response: `{ web: { results: [{ title, url, description, extra_snippets, age }] } }`
- docs: https://api-dashboard.search.brave.com/app/documentation/web-search/get-started

### Exa
- **Search** `POST https://api.exa.ai/search`
  - headers: `x-api-key: <key>`, `Content-Type: application/json`
  - body: `{ "query", "type": "auto", "numResults", "contents": { "text": { "maxCharacters": 5000 }, "highlights": true } }`
  - response: `{ results: [{ title, url, text, highlights, score, publishedDate }] }`
- **Contents** `POST https://api.exa.ai/contents` with `{ "urls": [url], "text": true }`
- docs: https://docs.exa.ai/reference/search

### Tavily
- **Search** `POST https://api.tavily.com/search`
  - headers: `Authorization: Bearer <key>`, `Content-Type: application/json`
  - body: `{ "query", "topic": "general", "search_depth": "basic", "max_results", "include_raw_content" }`
  - response: `{ results: [{ title, url, content, raw_content, score }] }`
- **Extract** `POST https://api.tavily.com/extract` with `{ "urls": [url] }` → `results[].raw_content`
- docs: https://docs.tavily.com/documentation/api-reference/endpoint/search

### Bright Data SERP
- `POST https://api.brightdata.com/request`
  - headers: `Authorization: Bearer <key>`, `Content-Type: application/json`
  - body: `{ "zone": "<SERP zone>", "url": "https://www.google.com/search?q=…&hl=en&gl=us", "format": "json", "data_format": "parsed_light" }`
  - response envelope: `{ status_code, headers, body: "<json string>" }`; parsing `body` yields `{ general, input, navigation, organic, videos }`, where `organic[]` items are `{ link, title, description, global_rank, extensions }`
  - note: the zone name is **not** the API key. Discover your zones with `GET https://api.brightdata.com/zone/get_active_zones` (Bearer auth). Google rejects the legacy `num` query parameter from this zone, so results are trimmed client-side. Short/generic queries can intermittently return upstream `429/502`; Bright Data is also the slowest backend (~5–30 s per query), so keep it last in `auto` priority.
- docs: https://docs.brightdata.com/scraping-automation/serp-api/introduction

### AnySearch
- **Search** `POST https://api.anysearch.com/v1/search`
  - headers: `Authorization: Bearer <key>` (optional — anonymous traffic works, rate-limited per IP)
  - body: `{ "query", "max_results", "format": "markdown" }`
  - response: `{ code, message, request_id, data: { results: [{ title, url, snippet, content }], metadata } }`
  - error envelope: `code: -1` with HTTP 400/401/402/403/429. A 402 for anonymous callers may return auto-generated credentials.
- **Extract** `POST https://api.anysearch.com/v1/extract` with `{ "url" }` → `data.{url,title,content}`
- docs: https://anysearch.com/docs/api-endpoints/v1-search

### Firefox (`browser`)
- Local fallback, no HTTP API: `bin/browserfetch.mjs` launches headless Firefox
  and talks WebDriver BiDi (`session.new` → `browsingContext.navigate` →
  `script.evaluate`). Always last in `auto` mode.
- Search engine: `https://cn.bing.com/search?q=` (`BROWSERFETCH_SEARCH_URL`).
- docs: https://www.w3.org/TR/webdriver-bidi/

---

## Error diagnostics

`web_providers` and the failure reports translate HTTP status into actionable hints:

| status | hint |
|--------|------|
| 0 | no HTTP response — network / DNS / TLS / timeout |
| 401 | invalid or missing API key |
| 402 | quota exhausted (AnySearch anonymous may return generated credentials) |
| 403 | key disabled/quota or IP blocked |
| 415 | `Content-Type` must be `application/json` |
| 422 | request validation failed |
| 429 | rate limit exceeded |
| 5xx | provider server error |

---

## 排障与已知限制（失败看哪里）

**无状态文件**：本包不写审计日志、不落任何运行状态（没缓存、没队列、没 pid 文件）。一次调用的失败就是
返回里的结构化错误（每个后端的 HTTP 码 + 厂商原文 + 一句人话），用 `web_providers action:"test"`
或 CLI 的 `websearch test <id>` 原地复现。磁盘上只有下面这几处，**全是配置，不是状态**：

| 路径 | 是什么 |
|---|---|
| `<agentDir>/web-search.env` | 凭据（`0600`，临时文件 + rename 原子写）；`<agentDir>` 默认 `~/.pi/agent` |
| `<agentDir>/web-search.json` | 可选 JSON 配置（priority / enabled / baseUrl / 三个 timeout 类字段） |
| `<cwd>/.pi/web-search.env`、`<cwd>/.env` | 随仓库走的凭据，只在当前 cwd 下生效 |
| `~/pi-firefox/browserfetch-*` | 每次抓取的一次性 Firefox profile，退出即删（设了 `PI_FIREFOX_PROFILE` 则不删）；每次启动建新 profile 前会清掉该目录下超过 24h 的遗留 `browserfetch-*` 目录（不碰自定义 `PI_FIREFOX_PROFILE`） |
| `~/pi-firefox/headed` | 标记文件：存在 = 有头渲染 |

| 现象 | 看这里 |
|---|---|
| 结果为空 / `auto` 全灭 | 错误文本里的 `attempts`（逐后端原因 + hint）；再 `/websearch test <id>` 单测一个后端 |
| 不确定哪个后端配上了 | `/websearch status`（CLI：`websearch providers`）—— 每个后端的 key 来源、config 路径、实际 endpoint |
| key 刚存了但没生效 | 先 `secret-tool lookup service 'pi web-search' provider <id> field apiKey`；keyring 命中会盖掉 `.env`。凭据优先级见上面「Configuration」的 1–7 |
| 配置文件不解析 | `<agentDir>/web-search.json`（CLI 退出码 `78`，不静默忽略） |
| Firefox 后端报找不到 / 起不来 | `PI_FIREFOX_BIN` 指对路径；要真实窗口看错误就 `PI_FIREFOX_HEADED=1`（或 `touch ~/pi-firefox/headed`） |
| 调用挂住不返回 | 总预算是 `web_search` 的 `maxTotalMs`（默认 `120000`，JSON）；单次请求超时是 `WEBSEARCH_TIMEOUT_MS` |

已知限制：

- **Cloudflare / WAF**：无头 Firefox 仍可能被识别。挑战类失败的降级顺序是 `brightdata` / `firecrawl`
  （能绕部分 WAF）→ Firefox 渲染器 → 其它普通 HTTP API；全都不行就是真不行，它不承诺过付费墙。
- **Bright Data 慢**：单查 5–30 s，短 / 泛查询会间歇上游 `429` / `502`，所以它在 `auto` 里默认最靠后。
- **Keyring 只在有 `secret-tool`（libsecret）的机器上能用**：macOS 默认、多数 Windows、精简容器里
  每次 lookup 都是 miss，凭据自动退回 `.env` / `process.env` / JSON —— 功能不受影响，只是
  `/websearch key` 会写 `.env` 而不是系统密钥环。
- **`<cwd>/.pi/web-search.json` 来自被克隆的仓库**，只认 `priority` / `enabled`；里面的 `baseUrl` 会被
  丢弃，除非同一文件也带该 provider 的 `apiKey`。
- **没有缓存 / 索引**：每次调用都真发请求（付费后端按次计费），`auto` 的多后端回退会叠加延迟与额度。
- **依赖**：唯一运行时依赖是 `web-search-core >=0.1.0`（通用核心；它再依赖 `mcp-stdio-server`）；
  node >= 22.19，且需支持 `node:module` 的 `stripTypeScriptTypes`（内置类型剥离；本包 bin 调
  `web-search-core/ts-strip` 的 `registerTsStrip` 注册擦类型 loader 后原生 `import()` 源码，所以装在
  `node_modules` 下也不依赖编译步骤）。

---

## File layout

```
web-search/             # this repo: thin pi adapter (pi-web-search-local)
├── src/index.ts        # pi extension: registers web_search / web_fetch / web_providers + /websearch
├── mcp-server.mjs      # MCP stdio server wrapper (delegates to web-search-core/mcp)
├── bin/websearch.mjs   # CLI wrapper (delegates to web-search-core/cli)
├── package.json
└── README.md

web-search-core/        # separate repo (published as web-search-core): generic core
├── src/{client,config,keyring,tools,mcp}.ts + src/providers/
├── mcp-server.mjs, bin/
└── package.json
```
