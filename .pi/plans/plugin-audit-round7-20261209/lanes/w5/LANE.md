# w5 lane — web-search × mcp-stdio-server（2026-12-09）
**结论**：A2-F5/F6/F7/F8/F11/F12/F13/F14/F17/F19/F20/F21 全部落地；两包 68 条用例全绿（web-search 49 / mcp 19），全局 `tsc --noEmit` rc=0。未 bump 版本、未 commit、未 `npm install`。

## gate 读数
- `gate.sh --lane w5` → **pass=15 fail=0 skip=0**（`--fast`：pass=13 fail=0 skip=2）。
- `node --test 'web-search/test/*.test.mjs'` → 49 tests / 48 pass / 1 skip（AnySearch 真网络，本机无外网）/ 0 fail。
- `node --test 'mcp-stdio-server/test/*.test.mjs'` → 19 tests / 19 pass / 0 fail（14 → 19）。
- `cd web-search && npm pack --dry-run` → 14 文件，含 `CHANGELOG.md`。

## 阴性控制（gate 之外实测，可复跑）
1. F11：MCP `web_providers{action:"bogus"}` → `isError` `action must be "list" or "test"`，不再真打一次付费 API。
2. F12：`maxTotalMs:200` + 3s 慢 curl → `All providers failed … (total budget 200ms exhausted)` + 已有 attempts。
3. F20：PATH 里没有 curl → `command failed to run (spawn error …): spawn curl ENOENT`（不再是 HTTP 0）。
4. F6：3s 慢 curl + 300ms 后 `notifications/cancelled{requestId:2}` → **302ms** 回包（在途 curl 真被杀）。
5. F19/F8：`zone brightdata serp_api1` → `$HOME/.pi/agent/web-search.env` 0600、无 `.tmp`；`PI_CODING_AGENT_DIR` 生效（各一条用例）。

## 残留 / 待 L0
- 顺带修 `test/mcp-server.test.mjs` 真网络用例：`t.skip()` 后缺 `return`，断网即假红（本机无外网才暴露）。
- 取消打断的那次 attempt 仍按 `HTTP 0 (network…)` 记账（`exec.mjs` 只把 spawn 失败标 code=-1；被 SIGTERM 的 curl 是 status 0）。
- 两包 `CHANGELOG.md` 都写进 `## Unreleased`；wave C bump（web-search 0.3.3 / mcp 0.2.0）时改标题即可。
