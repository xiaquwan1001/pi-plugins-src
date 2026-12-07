# LANE web — web-search/**（§2.1 / §2.6 / §2.8 / §2.10）

## ① 边界
只改 `web-search/**`：`index.ts` `tools.ts` `client.ts` `config.ts` `providers.ts`、
`bin/jiti.mjs` `bin/websearch.mjs` `mcp-server.mjs`（未改）`package.json` `README.md` `test/**`。
未碰根 `package.json`/`package-lock.json`/`.github`/`README.md`/`registry.tsv`；无 `git add/commit/stash`；
无 `npm install`、无 bump version、无发布。`bin/browserfetch.mjs`、`bin/exec.mjs` 未改。

## ② 改动清单
- §2.1 `.js`→`.ts` 内部 specifier 共 10 处：`client.ts:7-8`、`index.ts:17-19,32`、`providers.ts:17`、`tools.ts:8,24,25`。
- §2.1 删 `test/ts-resolve.mjs`；`package.json:44` `test = node --test 'test/*.test.mjs'`（无 `--import` 钩子）。
- §2.1 `bin/jiti.mjs:1-34`：只 `require.resolve("jiti")`，删 pi 安装树回退/env 探测/相关注释；缺 jiti 时抛
  `npm i jiti`（`bin/websearch.mjs:32` 以 EXIT_ENV 退出）。jiti 保留为声明依赖（`package.json:27`）——
  MCP bin 在 node_modules 下跑，Node 拒绝剥离那里的 .ts。`mcp-server.mjs:42`/`bin/websearch.mjs:34-36` 仍是 `.ts`。
- §2.6 keyring 全异步：`config.ts:110-205`（`KEYRING_TIMEOUT_MS=5s`、`keyringTimeoutMs()` 读
  `PI_WEBSEARCH_KEYRING_TIMEOUT_MS`、`KeyringRunner`、promise 版 `spawnKeyringRunner`、`setKeyringRunner`），
  `keyringLookup` 232 行（miss TTL 30s 不变 + in-flight 合并）、`keyringStore` 262 行、`saveCredential` 553 行。
  `config.ts` 已无 `execFileSync`/`spawnSync`（gate S5）。`resolveRuntime` 452 行变 async，key+zone 两个 lookup
  并发（458 行）。调用点：`tools.ts:154,156,219,221,286,306`、`client.ts:268-287`（candidates async）、
  `index.ts:50-55`（扩展用 `pi.exec` 做 lookup；`secret-tool store` 需 stdin，保留异步 spawn）、
  `index.ts:150-151,167,193,219-220`、`bin/websearch.mjs:69-70,82,112-114,158-160`。
- §2.10 退出码：`bin/websearch.mjs:21-24` `EXIT_USAGE=2 / EXIT_PRECOND=3 / EXIT_ENV=4 / EXIT_CONFIG=78`（成功 0），
  映射见 32/64/80/111/119/139/145/153/157/165/181/208-237 行；78 由新增
  `config.ts:289 invalidConfigFiles()` 判定（JSON 文件存在但解析失败）。README 新增退出码表（`README.md:195-202`）。
- §2.8 `package.json`：`exports {".":"./index.ts","./tools":"./tools.ts"}`；`repository.url` = `https://github.com/xiaquwan1001/pi-plugins.git` + `directory:"web-search"`；
  `homepage`/`bugs` 同步到 monorepo；`files` 未含已删文件（pack 13 files）。

## ③ 验收读数
- `bash .pi/plans/plugin-audit-20261207/gate.sh --lane web` → **rc=0**，`SUMMARY pass=10 fail=0 skip=0 lane=web`
  （S1..S8 PASS；`test:web-search ℹ tests 44 ℹ pass 44 ℹ fail 0`；`pack:web-search total files: 13`）。
- `npm test -w web-search`（仓库根）→ `ℹ tests 44 / pass 44 / fail 0 / skipped 0`，无 `--import` 钩子；
  MCP 子进程用例真跑（jiti 在本仓 node_modules 内，未 SKIP）。
- `npm pack --dry-run -w web-search` → `package size 39.6 kB, total files 13`（含 5 个 .ts + 3 bin + mcp-server）。
- 新增/更新用例：`test/cli-exit-codes.test.mjs`（5 例：0/2/3/4/78 以真子进程 + 假 curl + 假 HOME 断言）；
  `test/keyring.test.mjs` 6→7 例（并发合并、runner 抛错按 miss、超时默认/覆盖、挂起时事件循环不被阻塞）；
  `test/project-config-trust.test.mjs`、`test/web-search.test.mjs` 改为 `await` 异步 API（语义/断言未改）。
- 临时 ad-hoc `tsc --strict --allowImportingTsExtensions` 只剩 `index.ts:85,101,117` 「params: unknown」三条，
  与原 `HEAD` 版本逐行相同（本次未改那段），属 types lane 的 tsconfig/类型工作。

## ④ 未做 / 风险 / 跨 lane
- 跨 lane（types）：`allowImportingTsExtensions` 必须开（`import "./x.ts"`），否则 `tsc` 报 TS5097；
  web-search 仍无 `tsconfig.json`（types lane 建）。
- 跨 lane（gates）：根 lock 需同步 `jiti` 仍在 web-search dependencies（本次未动 lock）；`CHANGELOG.md`
  的 `## Unreleased` 按 PLAN 归 gates lane，本 lane 未写。
- 行为变化（已记录，无调用方受影响）：`resolveRuntime`/`saveCredential`/`searchCandidates`/`fetchCandidates`
  的签名由同步变 `Promise`；包内调用点与测试全部同步更新，仓内无其它包 import 本包。
- `PI_WEBSEARCH_KEYRING_TIMEOUT_MS` 默认仍是 5s（任务口径「≤5s 且可配」）；无 key 机器上 6 provider ×
  key+zone 现在并发解析且 miss 缓存 30s，不再同步钉住事件循环，但最坏仍可能等一次 5s——未降到 800ms 以免
  在慢钥匙环上误判 miss（如需更激进，改 `KEYRING_TIMEOUT_MS` 默认值即可）。
