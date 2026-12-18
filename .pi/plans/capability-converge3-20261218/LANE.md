# LANE —— capability-converge3-20261218

- 阶段：**lane I 已完成复核（PASS，待收口）**；lane H 继续等触发门。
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
