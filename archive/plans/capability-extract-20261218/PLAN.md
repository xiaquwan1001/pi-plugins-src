# capability-extract-20261218 PLAN —— L0/L1 剩余重叠的全局唯一化（先服务/库重构，旧实现暂留记待办）

**最后核实**：2026-12-18｜**状态**：active
**BASE** = `9e216f0`｜**扁平**：1 层（串行 A→B→C→D；写面含共享元数据，不并行）

## 依据

`.pi/plans/capability-overlap-20261218/ASSESSMENT.md` + 用户裁定（2026-12-18）：
- 不做「契约出口永久例外 + 对拍门」；mailbox `atomicWriteJson`/`rotateLog`、registry `pidAlive`/`writePresenceJsonAtomic`、`web-search` 内联写 → 诚实登记 `docs/capabilities.md §5 稳健性待办`，暂不动。
- 优先功能服务重构 → 下面四 lane 全是**库**（不新增插件）。
- 期间旧门（`tools/verify.sh`、`prepublish-scan`、export-public-snapshot、pre-push hook）封存，不作为放行条件；验收用本计划 gate + 轻量门（typecheck/catalog/registration/g4/g5/相关包测试）。

## lane 表（文件互斥，串行）

| lane | 写面 | 做什么 | 验收 |
|---|---|---|---|
| **A** | `tools/boundary-gates.mjs`、`docs/capabilities.md`、`pi-wechat-gateway/src/gateway.ts`、`pi-wechat-gateway/test/**` | A1 收紧过期 legacy：`pid-alive.legacy` 删 `pi-mailbox/src/presence.mjs`（已纯转出）；A2 wechat `log` 闭包改走 kit `appendAuditLine(logFile, {kind, ...fields}, { maxBytes: Number.MAX_SAFE_INTEGER })`（保持现状「无轮转」与 `{ts, kind, ...fields}` 字段顺序），`audit-log.legacy` 删 wechat 条目 | `gate.sh --lane A` 绿；`g5 violations=0`；wechat 用例数不降；无 `appendFileSync` JSONL 残留 |
| **B** | 新建 `pi-hub-client/**`；`pi-agent-handoff/src/providers/hub.ts`、`pi-peer-agent/src/transports/hub.mjs`、`pi-taskboard/src/boot.mjs`、`pi-auto/src/units/lease/index.ts`；4 包 `package.json`；根 `package.json`/`package-lock.json`/`tsconfig.json`、`registry.tsv`、`pi-plugins-ecosystem/catalog.json`、`.pi/responsibility/registration.tsv`、`scripts/ci-matrix.json`、`docs/capabilities.md`、`tools/boundary-gates.mjs` | 建 L1 `pi-hub-client@0.1.0`（零 runtime 依赖纯 `.mjs`+`.d.mts`，只做 resolver 家族：`DEFAULT_HUB_PORT`、`hubConfigDir(env)`、`normalizeHubHost(host)`、`resolveHubEndpoint(env, opts?)`（返回含 `port`）、`authHeaders`、`isLocalEndpoint`、`hubManaged`；不搬 HTTP 层）；handoff/peer 改薄转出；taskboard 走 opts `{port, configDir}`；lease 保留严格门槛 wrapper（`resolveLeaseEndpoint` 只调 `hubConfigDir` 等公共件），G5 `hub-endpoint.legacy` 收紧到仅剩 lease（或清空若可）；C33 保持绿，可加 taskboard/lease 夹具 | `gate.sh --lane B` 绿；`g5` 绿；4 包测试全绿；`contract-check` 全绿；`typecheck`/`catalog`/`registration` 绿 |
| **C** | 新建 `pi-source-gate/**`；`pi-peer-agent/src/policy.mjs`、`pi-taskboard/src/pump.mjs`；2 包 `package.json` 与受影响测试；根接线同 B；`docs/capabilities.md`、`tools/boundary-gates.mjs` | 建 L1 `pi-source-gate@0.1.0`（零依赖，导出 `parseAllowDocument`（带 `problem`）、`allowWorkspace(allow, cwdReal)`、`resolveAllowFile(env, opts?)`、`sourceAllowed`）；peer 改转出并保留现有导出名；taskboard pump 保留薄适配（内部 realpath、剥 `problem`、保留 `PI_TASKBOARD_ALLOW_FILE` 优先级）；两条精确 `deepEqual` 断言不变；G5 `source-gate.legacy` 清空 | `gate.sh --lane C` 绿；`g5` 绿；peer 61 + taskboard 103 用例不变绿；`contract-check` 绿 |
| **D** | `pi-plugin-kit/index.mjs`、`pi-plugin-kit/test/**`、`pi-taskboard/src/boot.mjs`、`pi-taskboard/src/pointer.mjs`、`registry.tsv`（kit 用例数/说明）、`docs/capabilities.md`、`tools/boundary-gates.mjs` | kit 新增严格 `parseDurationMs(text) → number\|null` 与 `writeFileAtomic(file, text, {mode,nodeMode?,dirMode})`（文本写、可指定文件/目录 mode、失败清理 tmp+抛/返回按 kit 惯例但保持 pointer 行为） ；taskboard `parseDurationMs`/`writeAtomic` 改薄转出并显式传 `mode:0o644, dirMode:0o700`；G5 `duration-parse.legacy` 删 taskboard、`atomic-rename.legacy` 删 taskboard pointer；kit 单测补阴性样本 + registry.tsv 用例数同步 | `gate.sh --lane D` 绿；`g5` 绿；taskboard 103 绿且 `pointer check` 字节一致；kit 用例数只增不减 |

## 硬约束

- 行为保持（字段顺序/权限/格式/失败语义/用例数）；不改默认值；不 bump/不发布/不 push（收口后视需要再决定发版）。
- 不在补 G5 pattern 前把 `writePresenceJsonAtomic`/`web-search` 内联写塞进 legacy；不宣称永久例外。
- 旧门封存：不因 `verify.sh`/`prepublish-scan`/pre-push hook 阻塞。
- 子代理各自只改本 lane 写面；`registry.tsv` 用例数变化必须同步。

## 验收

1. `bash .pi/plans/capability-extract-20261218/gate.sh` 全 lane PASS、FAIL=0。
2. `node tools/boundary-gates.mjs g5` 绿且 legacy 按 lane 收紧。
3. `gateplan check .pi/plans/capability-extract-20261218` 无 FAIL。
