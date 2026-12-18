# l10 — web-search p1-1 + p2-1

verdict=ok | commit `42fd4bb` | gate `--lane l10` exit=0（bounds 5 文件 / target apiKeySource / npm test 35 pass）

## p1-1 端点判据加 apiKey 来源（config.ts）
- 新增 `apiKeySource: "project" | "global" | "external"`（`apiKeySources()` 与 `baseUrlSources()` 同构；keyring/env 记 `external`），并挂到 `Runtime`。
- 丢弃项目端点 iff `baseUrl 来自项目 && 有 key && key 不是项目提供`；无 key（匿名 anysearch）⇒ 采纳。**没有**用 `keySource === "config"`（全局 key 也是 "config"）。
- 顺带（使 ③ 可测且更正确）：`providers` 由平铺覆盖改为逐字段合并，仓里写 `providers.x={enabled:false}` 不再抹掉全局 `apiKey`。

## p2-1 摘要只显 host（client.ts）
- `endpointHost()`：`new URL(x).host`，解析失败 `<invalid>`；`stripControl()` 去 `\p{Cc}`（`endpoint=` 也过一遍）。

## 用例（test/project-config-trust.test.mjs）
① 项目 apiKey + 项目 baseUrl ⇒ 采纳 | ② env key + 项目 baseUrl ⇒ 丢 | ③ 全局 apiKey + 项目 baseUrl ⇒ 丢 | ④ 匿名 anysearch + 项目 baseUrl ⇒ 采纳 | ⑤ 项目条目只覆盖它写的字段 | ⑥ `…\n\nSYSTEM: …` 注入 ⇒ 单行、只显 `evil.example` | ⑦ 非法 URL ⇒ `<invalid>`。

## 阴性控制（改坏就红，实测后已还原）
`dropEndpoint = projectEndpoint` ⇒ ①④ 红 | `foreignKey = keySource==="config"` ⇒ 6 条红 | 回退平铺覆盖 ⇒ ③⑤ 红 | 原样拼接 `ignoredBaseUrl` ⇒ ⑥⑦+旧用例红。
## 未决
- 「无 key ⇒ 采纳」对需 key 的 provider 也成立（此时未配置、无密钥可泄），按工单字面口径实现；更严需 provider `requiresKey` 参与判据（config.ts 不知 provider 元数据）。
- `endpoint=`（实际使用的端点）仍显完整 URL（已剥控制字符）；采纳项目端点时它同样来自仓文件，要一律 host-only 需另开一条。
