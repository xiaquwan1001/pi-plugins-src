# LANE —— capability-converge3-20261218

- 阶段：**lane I 已完成复核（PASS，待收口）**；lane H 触发门已于 2026-12-18 由用户打开（旧 hub 实例收尾），已拉协议商议 peer（session `2a50bf43-5ca8-474d-a768-294b3156e684`，cwd `~/pi-hub`，报告 `~/pi-hub/.pi/plans/hub-protocol-discuss-20261218/REPORT.md` 已出）；**协议结论：可收敛传输机制，失败语义/响应校验留调用方**；待按该契约实施 lane H。
- lane：H = hub HTTP 合并（**等触发门**，见 `HUB-HTTP.md`）；I = 5 处内联存量（可随时启动）。
- 允许面：见 `expected-paths.txt`（各 lane 子集）；启动时再按实际写面收紧。
- 收口判据：`bash .pi/plans/capability-converge3-20261218/gate.sh --lane I`（或 H，触发后）rc=0；`gateplan check` 无 FAIL；`g5 violations=0`；各包测试 + `verify.sh` 绿；reviewer 独立复核 PASS。
- 子代理：lane I 已派 worker（完成）；产出方之外的 reviewer 独立复核 PASS（P0/P1=0，1 条 P2 文档措辞已修）。

## 现状

- 前置：capability-converge2 已收口并已发版（commit `a2a9f5e`，kit 0.6.5 + 14 包已 publish；回填 `33e29d8`）。
- `docs/capabilities.md §5` 的 5 处内联存量即 lane I 工单来源。
- **lane I 已实现并经 reviewer 独立复核 PASS**：4 处内联迁 kit/薄包装（pointer `agentDir(env)`、attachments `expandHome("~", env)`、settings `expandHome(source, env)`、web-search `readJson`），hub-status `configDir` 登记 G5 `path-json-io` 唯一 legacy 例外；G5 pattern 扩内联写法并有阴/阳控制（i1-inline.sh 14 项全 PASS），各包用例数 105/143/23/50/16（均不减）。
- 本地实测：`gate.sh --lane I` rc=0、`gate.sh --lane E` rc=0、`g5 violations=0`、`verify.sh` pass=12 fail=0、release-face --tests pass=20 fail=0、`gateplan check` FAIL=0（WARN=4 既有）。
- **后续合并（2026-12-18 用户点名）**：`pi-hub-status` configDir 改走 `pi-hub-client#hubConfigDir`（G5 `path-json-io` legacy 清空）；`canonPath`/`canonCwd` 下沉 kit `canonPath(p, env?)`（registry 薄委托、taskboard 直接用）；`verify.sh` pass=12、`gate.sh --lane I` rc=0。
- **lane H 协议商议结论（2026-12-18，peer 报告）**：实测 `protocolVersion=1`、端点 80（stable 74 / legacy 5 / internal 1）、SSE 事件 38、错误码 121（服务端源码 120）、字段 schema 覆盖 21/80；版本 protocol 1.11.0 / server 0.67.1 / web 0.65.0 / android 0.55.0。可收敛同形搬运（URL/鉴权头/fetch/超时参数/文本→JSON/通用错误信封 `hubFetchJson`+`hubErrorOf`+路径常量）；`timeoutMs`/重试谓词/401·404·429 词表/非 JSON 与空响应判定/成功字段校验/reason 映射必须由调用方注入；`handoff`/`handoff-capability`/`usage` 无字段 schema，字段校验下沉需先在协议仓补 schema。
- **hub 侧登记待收**：pi-hub-server 0.67.1 已发布（commit eba6910 + 79ac899，tag v0.67.1 双推），`resolveConfigDir` 收口 trim/env.HOME 与 `pi-hub-client#hubConfigDir`（0.1.3）同口径；XDG_CONFIG_HOME 暂不引入。
