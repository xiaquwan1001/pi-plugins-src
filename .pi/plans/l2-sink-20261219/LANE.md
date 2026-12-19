# LANE a —— L2 剩余 4 项下沉 pi-plugin-kit（2026-12-19）

## 现状

### 改了什么

- **S1 glob→regex**：`pi-plugin-kit/index.mjs` 新增并导出 `globToRegExp(pattern): RegExp`（实现取自 file-write-guard 版本：`*` / `?` / `**`，`**/` 展开 `(?:[^/]+/)*`，跨点目录，整串锚定且接受可选前导 `/`，反斜杠先归一成 `/`）。
  - `pi-file-write-guard/src/glob.ts`：删本地 `globToRegExp`，改 import kit 并原样转出（保留 `matchesAnyGlob` 相对模式补 `**/` 锚定）。
  - `pi-project-rules/src/engine.mjs`：删本地 `globToRegExp`，改 import kit；`matchRule` 的 `pathGlob` 走统一实现。
  - **语义变化（已登记）**：engine 旧实现把 `**/` 展开成 `(?:.*/)?`，现统一为 `(?:[^/]+/)*`；两者对正常路径等价，仅 `foo//bar` 这类空段路径旧实现会匹配、新实现不匹配。另统一把模式中的反斜杠归一为 `/`。project-rules 现有用例全过。
- **S2 sha256 + canonicalJson**：kit 新增 `sha256Hex(value: string|Uint8Array): string`（string 按 UTF-8，字节按原始）、`canonicalJson(value): string`（键排序、循环引用 → null，逐字搬自 project-rules）。
  - `pi-taskboard/src/core.mjs`：删本地 `sha256`，`boardForCwd` 改 `sha256Hex(real).slice(0, 8)`。
  - `pi-auto/src/kit/paths.ts`：删 `node:crypto` 的 `createHash`，`cwdTag` 保留导出名并改 `sha256Hex(cwd).slice(0, 8)`。
  - `pi-project-rules/src/engine.mjs`：删本地 `sha256`/`canonicalJson`，改 import kit 并保留原导出名（`sha256Hex as sha256` + `export { canonicalJson, sha256 }`）。
- **S3 sessionIdOf(ctx)**：kit 新增并导出 `sessionIdOf(ctx): string`（`sessionManager.getSessionId()` 优先，其次 `ctx.sessionId`，全程 try/catch，不可用返回 `""`，不抛）。
  - `pi-project-rules/src/gate.mjs`：删本地 `sessionIdOf` 改 import kit（原语义即空串）。
  - `pi-auto/src/units/bg/index.ts`、`pi-auto/src/units/timer/index.ts`：删本地 `sessionIdOf` 改 import kit；调用点保留 `|| "unknown"` 兜底（现有测试不依赖 `"unknown"`，保留是为维持 auto 旧缺省；唯一细微差异：`getSessionId()` 明确返回 `""` 时旧 `??` 保留空串，现经 `||` 归为 `"unknown"`，生产不可达）。
- **S4 countSpawnsThisHour**：kit 新增并导出 `countSpawnsThisHour(records, now): number`（跳过 `reused === true`，`at ∈ [now-3600000, now]` 计数；非数组返回 0，坏项/null/数组项跳过，不改入参）。
  - `pi-peer-agent/src/state.mjs`：删本地实现，改 import kit 并原导出名转出。
  - `pi-taskboard/src/pump.mjs`：保留读 `<agentDir>/state/session-spawn/spawns/*.json` 目录（`readSpawnRecords`，坏 JSON 跳过），`countSpawnsThisHour(env, now)` 改为薄箭头包装委托 kit，保留原导出名与签名。
- **G5 / 文档**：`tools/boundary-gates.mjs` 的 `CAPABILITIES` 新增 4 条：`glob-match` / `hash-canonical-json` / `session-id` / `spawn-count`（owner 均 `pi-plugin-kit/index.mjs`，`legacy: []`，pattern 按实现体判，薄转出/薄包装不命中）；`docs/capabilities.md` §3 能力表同步新增 4 行（id 一一对应）。
- **测试**：新增 `pi-plugin-kit/test/sink-primitives.test.mjs`（5 条，覆盖 5 个新导出：正例/边界/异常/防御）。

### 测试数字（`bash .pi/plans/l2-sink-20261219/legs/a1-sink.sh`，各包 `npm test --silent`）

- pi-plugin-kit：tests 69 / pass 69
- pi-file-write-guard：tests 100 / pass 100
- pi-project-rules：tests 23 / pass 23
- pi-taskboard：tests 120 / pass 120
- pi-auto：tests 194 / pass 194
- pi-peer-agent：tests 62 / pass 62
- 附加：`npm run typecheck -w pi-file-write-guard`、`-w pi-auto`、`-w pi-project-rules` 均 rc=0；`g5` 输出 `G5 capabilities=17 violations=0`。

### gate 退出码

- 命令：`bash .pi/plans/l2-sink-20261219/gate.sh`
- 结果：`GATE_RC=0`，`SUMMARY pass=2 fail=0 skip=0`（`PASS a1 sink`、`PASS a2 negative`）。
- 备注：计划自带 `legs/a1-sink.sh` 行 30 缺闭合单引号，已由父会话先做最小修复（bash -n rc=0），本 lane 未改该文件。

### 阴性控制命令与结果

- 脚本：`.pi/plans/l2-sink-20261219/legs/a2-negative.sh`（rc 0 = 阴控成立）
- 命令：`bash .pi/plans/l2-sink-20261219/legs/a2-negative.sh`
- 结果：rc=0。
  - 正常仓：`node tools/boundary-gates.mjs g5` ⇒ rc=0，`G5 capabilities=17 violations=0`。
  - 临时 root（`--root "$BAD"`，workspaces=`["legacy"]`）注入 `git show HEAD:<file>` 的 9 份旧本地实现 ⇒ rc=1；逐项命中：`glob-match`（file-write-guard glob.ts、project-rules engine.mjs）、`hash-canonical-json`（project-rules engine.mjs、taskboard core.mjs、auto paths.ts）、`session-id`（project-rules gate.mjs、auto bg/index.ts、auto timer/index.ts）、`spawn-count`（peer-agent state.mjs、taskboard pump.mjs）。
- 边界核对：本 lane 未改 package.json / registry.tsv / README.md / sessions.md，未 bump 版本、未发布、未 commit/push。
