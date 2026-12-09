# pi-web-search-local

A thin, multi-provider web-search / content-extraction plugin for the [pi](https://github.com/earendil-works/pi-mono) coding agent.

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

## Tools exposed to the LLM

### `web_search`
Keyword search across the configured backends.
- `query` (string, required)
- `provider` (`auto` | `firecrawl` | `brave` | `exa` | `tavily` | `brightdata` | `anysearch` | `browser`, default `auto`)
- `limit` (number, default 5)
- `includeContent` (boolean, default true — also return extracted main-content text)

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

| provider | env var(s) |
|----------|-----------|
| firecrawl | `FIRECRAWL_API_KEY` |
| brave | `BRAVE_API_KEY` / `BRAVE_SEARCH_API_KEY` |
| exa | `EXA_API_KEY` |
| tavily | `TAVILY_API_KEY` |
| brightdata | `BRIGHTDATA_API_KEY` + `BRIGHTDATA_ZONE` |
| anysearch | `ANYSEARCH_API_KEY` (optional) |
| browser | — (uses the local `firefox` binary) |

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
  "maxContentChars": 20000,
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
JSON config. `PI_FIREFOX_BIN` overrides the Firefox binary
(default `/usr/bin/firefox`; `PI_FIREFOX_HEADED=1` shows a window).

---

## Standalone CLI (node package)

The same adapters are available without pi:

```bash
npm install                 # installs jiti (the only runtime dep; it compiles the .ts sources)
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

**Publish order**: the MCP server's protocol skeleton comes from the workspace package `mcp-stdio-server`
(pinned exactly in `dependencies`). Publish `mcp-stdio-server` **before** this package — publishing this one
first makes the installed `pi-web-search-mcp` bin fail with `Cannot find package 'mcp-stdio-server'`
(`websearch` itself is unaffected). npm's `0.3.1` predates that dependency (0.3.2 added it); this batch's new
dependency `pi-plugin-kit@0.2.0` (agent-dir resolver) is already on npm, so the order stays the same.

Exit codes are the same across this package's binaries:

| code | meaning |
|------|---------|
| `0` | success |
| `2` | usage error (unknown command/provider, missing argument, non-http(s) URL) |
| `3` | precondition missing (no usable provider configured, missing key/zone) |
| `4` | environment unusable (network down, every backend failed, jiti missing) |
| `78` | invalid configuration (a `web-search.json` that does not parse) |

### MCP stdio server

The same three tools are also an MCP server (`mcp-server.mjs`, bin `pi-web-search-mcp`), for
clients that speak MCP instead of loading a pi extension. Framing, error codes and the
`initialize` / `tools/list` / `tools/call` dispatch come from the workspace package `mcp-stdio-server`;
this file only holds the tools table, `callTool` and the server identity. Parameters, defaults and
error text come from the same `tools.ts` as the extension.

```json
{
  "mcpServers": {
    "web-search": {
      "command": "/usr/bin/node",
      "args": ["/path/to/web-search/mcp-server.mjs"],
      "exposure": "direct"
    }
  }
}
```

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

## File layout

```
web-search/
├── index.ts        # pi extension: registers web_search / web_fetch / web_providers + /websearch
├── tools.ts        # the three tools' schemas + behaviour, shared by index.ts and the MCP server
├── mcp-server.mjs  # MCP stdio server (same tools; child_process ExecFn)
├── client.ts       # framework-agnostic core (curl execution, fallback, parsing, formatting)
├── providers.ts    # the 6 provider adapters (request builder + response parser)
├── config.ts       # .env + JSON config resolution, credential storage
├── bin/websearch.mjs
├── bin/exec.mjs    # child_process ExecFn for both bins
├── bin/jiti.mjs    # loads the TS sources through the declared jiti dependency
├── package.json
└── README.md
```
