# pi-web-search-local 1.x

**Optional Pi tools for a dedicated, headed Firefox.** This package does not register public web tools, start an MCP server, read provider credentials, install another extension or create a browser profile. For public pages install [pi-web-access](https://github.com/nicobailon/pi-web-access) directly. There is no local search-provider stack in 1.x.

## Usage

Use Node ≥22.19 and Pi (tested 1.12.0). **Before upgrading**, check both global and project extension lists, MCP servers, tool allowlists and subagent-only extension lists. Remove the 0.x extension and any old search MCP from that host before enabling the upstream extension. Both old and upstream register `web_search` and `/websearch`. Do not load upstream MCP into the same Pi session as the upstream extension.

```sh
# New installation, after the 1.x release; each line is independent.
pi install npm:pi-web-access@0.49.0
pi install npm:pi-web-search-local@1.0.0   # optional, Firefox only
```

For the public extension, review [the example config](docs/web-search.example.json) **before first use**. Use a clean agent directory for trials: both generations read `web-search.json` in the agent directory, with different formats. Do not overwrite an existing file, copy keys into the new config, or assume the old keyring, project, environment-file or provider ordering rules apply. For the example, use an environment without account credentials, provider keys or browser-cookie opt-ins. Restart Pi after changing the configuration.

The example makes the three public tools eager, disables commands, source checking, multimedia and cloning, limits normal pages to direct HTTP, and routes searches from Exa to AnySearch on selected failures or empty results. Anonymous Exa MCP and AnySearch worked in testing; free quotas and availability are not guaranteed. Retrieval-only avoids model workflows, **not** all cost: provider keys in the environment may still be selected, and more queries, content or retries may use quota. Default upstream settings without this example may select other providers, use Pi auth, expose additional commands or start with `web_enable`. Upstream Pi can store public content in its cache; do not send private links or identities to it.

| Old surface | Replacement and differences |
|---|---|
| `web_search({query,limit,includeContent})` | Upstream `web_search({query,numResults:2})`. Count defaults to 5, range 1–20, subject to provider caps. Old MCP `limit` is rejected. Omit `includeContent` unless full content is needed. |
| `web_fetch({url})` | Upstream `fetch_content({url})`; use `get_search_content` with the returned response ID for paging. No provider parameter on fetch. |
| `provider:"browser"`, automatic renderer | Explicit `firefox_search({query,limit:8})` or `firefox_fetch({url})`. Upstream rejects browser search. No automatic handoff, domain marks or fallback from a private page to a hosted service. |
| `web_providers`, old `/websearch`, general `websearch` CLI | Removed. Configure providers upstream. The upstream MCP bin is **not** a search CLI. |
| Old structured results, `maxTotalMs`, noise filters | Not equivalent. Upstream MCP returns text, not the old `structuredContent.results`; Pi details differ too. Set a client deadline and propagate cancellation. The example's fetch timeout is in seconds; inline character limits are not a total scheduling budget. |

For a **different, MCP-only host**, install `npm install --ignore-scripts pi-web-access@0.49.0` in its own directory (no Pi needed, do not omit peer dependencies). Configure the absolute path to the resulting bin, not an npm package called pi-web-access-mcp. Use an isolated agent directory with the same example if desired.

```json
{"mcpServers":{"public-web":{"command":"/absolute/path/node_modules/.bin/pi-web-access-mcp","args":[],"env":{"PI_WEB_ACCESS_RETRIEVAL_ONLY":"1"}}}}
```

## Firefox isolation

The optional local extension needs system Firefox with WebDriver BiDi, a graphical session and an **existing** dedicated `~/pi-firefox/profile`. Set `PI_FIREFOX_HEADED=1` and `PI_FIREFOX_PROFILE=$HOME/pi-firefox/profile` in the launching environment or the dedicated host extension. The helper rejects a missing profile, a symlink, a different directory, headless mode and embedded URL credentials. It does not export cookies or rewrite preferences. Firefox itself retains logins. Requests run sequentially; if the profile is busy, wait, never remove locks, kill an existing browser or substitute a temporary/desktop profile.

- `firefox_search` sends **public keywords** to Bing (or the search URL prefix in `BROWSERFETCH_SEARCH_URL`). Limit 1–20. `firefox_fetch` navigates only when explicitly invoked; page text goes into the Pi session. Use only for authorized pages; check the resulting title and body, not just the status. A login or challenge page is not the article. Do not request credentials, tokens or cookies.
- Default binary: `/usr/bin/firefox`; override via `PI_FIREFOX_BIN`. HTTP proxy settings use BiDi session capabilities rather than rewriting user.js. The helper has a 30 s timer; Pi also caps execution at 35 s, output at 4 MiB and rendered tool text at 12,000 characters. Output and proxy behavior differ from 0.x.
- Move existing helper scripts and the Firefox skill from the old core path to the installed 1.x package. For one authorized page, with the environment above, the direct entry is `node <package>/bin/browserfetch.mjs fetch "$url"`. This prints **untruncated** JSON. The host's headed/profile initializer is still required; neither it nor the skill is installed by this package.

## Verification

Run `npm test -w web-search` in the prepared monorepo for local registration, helper guard and adapter tests. For a clean package test, run from this package's source directory in a network-enabled environment. [The installed probe](test/installed.mjs) uses a real Pi session without prompting a model and a separate real MCP client. Default endpoints are loopback fixtures (empty, error, routing, MCP deadline/cancellation). The opt-in public checks assert Chinese MDN search and page text. Neither run opens Firefox.

```sh
set -eu
work=$(mktemp -d)
mkdir "$work/pi" "$work/mcp"
for mode in pi mcp; do
  cp test/installed.mjs docs/web-search.example.json "$work/$mode/"
done
env -i PATH="$PATH" HOME="$work" npm pack --ignore-scripts --pack-destination "$work/pi"
cd "$work"
env -i PATH="$PATH" HOME="$work" sh -eu <<'SH'
cd mcp
npm install --ignore-scripts --no-audit --no-fund pi-web-access@0.49.0 @modelcontextprotocol/sdk@1.32.1
node installed.mjs mcp
cd ../pi
npm install --ignore-scripts --no-audit --no-fund @earendil-works/pi-coding-agent@1.12.0 pi-web-access@0.49.0 ./pi-web-search-local-1.0.0.tgz
node installed.mjs pi
# Optional, public network:
# node installed.mjs pi --live
# (cd ../mcp && node installed.mjs mcp --live)
SH
```

## Rollback

Keep the previous settings and pins until the authorized operator has also verified the dedicated Firefox against a known page. If a client relies on the old CLI, structured MCP contract, keyring or automatic browser fallback, **do not switch it silently**. Remove upstream and 1.x from that host before restoring its old settings, skill and `pi-web-search-local@0.6.7` with [web-search-core@0.1.3](https://github.com/xiaquwan1001/web-search-core/tree/v0.1.3). The old core's MCP resolves `mcp-stdio-server@latest` (tested 0.2.7); preserve that version for rollback. Do not publish a breaking replacement under the old core name.
