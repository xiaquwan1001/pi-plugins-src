# l1 — web-search 信任边界 + keyring 性能
**P1 信任边界**（REPORT §1.1 已实证密钥会被发到项目端点）：`config.ts:loadConfig` 记录每个 provider 的
`baseUrl` 来源（`baseUrlSource`: global/project）+ 全局端点（`globalBaseUrl`）；`resolveRuntime` 见 `project`
就丢弃端点（回退全局 → provider 默认），置 `baseUrlIgnored:"project"`/`ignoredBaseUrl`；`providerSummary` 打印
`endpoint from project ignored (<丢弃值> → <实际端点>)`，`web_providers` details 多 `endpointIgnored`；
`priority`/`enabled` 照旧可调；README/CHANGELOG 同步写明。
**P2 keyring**（REPORT §2.2）：`keyringLookup` 的 miss 也缓存 30s（`KEYRING_MISS_TTL_MS`，时钟可注入 `now`），
命中值仍整个进程有效；`web_providers list` 每 provider 只解析一次 runtime（14→7 次）。
**用例**：新增 `test/project-config-trust.test.mjs`（假 HOME+临时 cwd：项目端点被忽略 / 全局端点仍生效 /
回退全局 / priority·enabled 仍可调 / 摘要标注）；`test/keyring.test.mjs` 改 miss 计数 + TTL 重查。
改坏实测：还原 `baseUrl: pc.baseUrl` ⇒ 3 红；去掉 miss 缓存 ⇒ 2 红；去掉 TTL ⇒ 1 红。
**gate**：`timeout -k 5 600 npm test` exit 0（29/29）；`gate.sh --lane l1` pass=3 fail=0。尾巴 3 行：
```
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1670.384052
```
**commit**：`f9362ab fix(l1): 项目级 baseUrl 一律忽略（信任边界）+ keyring miss 缓存 30s`（7 文件，ahead=1，干净）
**未决项**：① 无 key 机器首轮仍会走 12 次同步 `secret-tool`（5s/次），本 lane 只做负缓存，未改异步/按需过滤；
  ② 未改版本号、未发版（PLAN 约定由 L0 收口）。
