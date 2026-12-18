# REPORT —— capability-extract-20261218（2026-12-18）

## 结果（四 lane 串行 A→B→C→D）

- **lane A**（`47129cf0`）
  - A1：G5 `pid-alive.legacy` 删除过期条目 `pi-mailbox/src/presence.mjs`（已纯转出）；docs 同步。
  - A2：`pi-wechat-gateway/src/gateway.ts` 审计日志改走 kit `appendAuditLine(logFile, { kind, ...fields }, { maxBytes: Number.MAX_SAFE_INTEGER })`，保持 `{ts, kind, ...fields}` 顺序 / 不轮转 / 失败静默；`audit-log.legacy` 删除 wechat；wechat 用例 93→94；pin `pi-plugin-kit` 0.6.1→0.6.3 + lock 同步。
- **lane B**（`f00aff47`）
  - 新建 `pi-hub-client@0.1.0` 零依赖库（8 导出：`HUB_CLIENT_API_VERSION`/`DEFAULT_HUB_PORT`/`hubConfigDir`/`normalizeHubHost`/`resolveHubEndpoint`/`authHeaders`/`isLocalEndpoint`/`hubManaged`；17 用例）。
  - handoff/peer/taskboard 3 处 resolver 迁移（薄包装/转出；HTTP 层不搬）；`pi-auto/src/units/lease/index.ts` 保留严格门槛不动；G5 `hub-endpoint.legacy` 收紧为仅 lease。
  - 已知行为边界：taskboard 非法 `listen.json` 端口且无 port 覆盖时旧回退 6768 → 现按统一口径 undefined；显式 `PI_HUB_URL` 保留去尾斜杠原串（旧经 URL 重写）；authHeaders 小写 `authorization`（对齐现有调用点）。
- **lane C**（`0a89c33c`）
  - 新建 `pi-source-gate@0.1.0` 零依赖库（`SOURCE_GATE_API_VERSION`/`UNATTENDED_SOURCES`/`parseAllowDocument`/`allowWorkspace`/`resolveAllowFile`/`sourceAllowed`；17 用例）。
  - peer `policy.mjs` 改 re-export；taskboard `pump.mjs` 保留薄适配（剥 `problem`、内部 realpath、`PI_TASKBOARD_ALLOW_FILE`）；3 处差异保持；G5 `source-gate` legacy 清空。
- **lane D**（`e81cdc70`）
  - kit 新增 `parseDurationMs`（严格：trim + `/^(\d+)(s|m|h|d)$/i`，失败 null，`isSafeInteger` 守卫）与 `writeFileAtomic(file, text, {mode, dirMode})`（文本原样、失败清理 tmp、返回 boolean）。
  - taskboard `boot.mjs` 转出 kit `parseDurationMs`；`pointer.mjs` 薄包装调 `writeFileAtomic`（`mode:0o644, dirMode:0o700`，false 时 throw 保持原行为）；G5 `duration-parse.legacy` 清空、`atomic-rename.legacy` 删 taskboard（仅留 mailbox 稳健性待办）；kit 用例 53→59（registry.tsv 同步），taskboard 仍 103。
  - 环境清理：删除 4 处未跟踪的 nested `node_modules/pi-plugin-kit@0.6.1` 实体副本（让根 workspace 0.6.3 软链生效；未改受跟踪源码/pin）。

## 验证数字
- `bash .pi/plans/capability-extract-20261218/gate.sh` → **pass=11 fail=0 skip=0**（rc=0）
- `node tools/boundary-gates.mjs g5` → `capabilities=11 violations=0`；`g4` → `dispatchers=2 listed=2 violations=0`
- `node pi-mailbox/bin/contract-check.mjs` → pass=33 fail=0
- 新包/hub 17、source-gate 17；wechat 94；taskboard 103；kit 59；peer 61；handoff 133 pass/6 skip；auto 194；ecosystem 21
- typecheck / check-catalog / registration-matrix 全绿
- 旧门（verify.sh / prepublish-scan / pre-push hook）按用户口径封存，不作为验收。

## 稳健性待办（未动，见 docs/capabilities.md §5）
- mailbox `atomicWriteJson` / `rotateLog` 与 kit 语义差异；registry `pidAlive`/`readProcStart`/`writePresenceJsonAtomic`；`web-search/config.ts` 内联原子写；未来设计留可注入接口。
- 未在 G5 pattern 补漏前把第三/四份原子写偷加 legacy。

## 后续
- 复核 reviewer 后收口 commit / dual-push（含此前本地未推的 9e216f0）。
- 发版：本轮新包 pi-hub-client 0.1.0、pi-source-gate 0.1.0 与 kit/taskboard/handoff/peer/wechat/auto 等改动未发版（等下一发版批）。

## reviewer 首轮 FAIL 与处置（65c1539c，P0=2 P1=2 P2=8）
- P0-1 taskboard pin 仍 0.6.1 / lock nested → **已修**：pin 提 0.6.3，lock 同步（nested 条目 0），`npm ls -w pi-taskboard` 解析 workspace 0.6.3。
- P0-2 registry wechat 用例数 93→94 → **已修**，`check-release-face.sh --tests` pass=20 fail=0。
- P1-1 G2 未登记 pi-source-gate reader → **已修**：STATE_ROOTS state/auto readers + docs/ownership.md 同步（已加入 expected-paths）。
- P1-2 boot.mjs `endpoint.port` 无守卫 → **已修**：`endpoint?.port ?? "?"`（--wait-ready 超时文案不再 TypeError）。
- 复跑：g2/g4/g5 violations=0；gate pass=11 fail=0；contract 33/0；已派 reviewer 复查（8cd0de0f）。
