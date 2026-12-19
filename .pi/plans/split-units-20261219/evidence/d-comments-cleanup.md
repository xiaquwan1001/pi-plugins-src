# D1 注释清理总结（只改注释，不改行为）

**日期**：2026-12-19｜**范围**：lane D（注释面 + 旧路径引用 + registration.tsv 受影响行号）

## P0（流水账/过程记录删除或压缩）

- `tests/contracts/contract-check.mjs` 头部 47 行逐轮增删流水账 → 16 行（保留用法/退出码/纪律 + C1–C34 当前映射；head45 注释 44→22 行）。
  另清掉 C23/C28/C34 说明里的 lane/日期过程标记。
- `pi-taskboard/src/boot/hub.mjs` 头注释去掉 `lane B/lane H` 与重复委托说明（6→3 行）；`pi-taskboard/src/pointer.mjs` 去掉 `2026-12-18 lane D`。
- `pi-session-registry/src/registry.mjs` 头部 20 行对照映射 → 7 行契约要点（head25 注释 20→12 行）。
- `pi-auto/src/units/session/idle.ts` 头注释 10→5 行（保留 deprecated/默认 0/退避口径）。
- `pi-peer-agent/src/transports/hub.mjs` 去掉 `2026-12-18 lane B / lane H` 句；`pi-peer-agent/src/{spawn-api,state}.mjs` 去掉 lane/日期过程标记。
- `pi-agent-handoff/src/providers/hub.ts`、`pi-hub-client/index.mjs` 去掉 lane/日期过程标记。

## P1（长头注释压缩为 why + 不变量）

- `web-search/src/config.ts` 头部 53→28 行（head60 注释 55→32 行；凭据优先级/keyring 异步/trust boundary 保留，示例留给 README）。
- `pi-agent-handoff/extensions/pi-agent-handoff.ts` 头部 44→23 行（head45 注释 44→24 行；why/机制四步/boundaries 保留）。
- `pi-session-integrity/core.mjs` 头部 28→11 行（head30 注释 28→16 行；导出契约与 `CORE_API_VERSION` 锚点保留）。
- `pi-file-write-guard/src/readkind.ts` 头部 25→8 行 + `isImageRead` JSDoc 压缩（head28 注释 25→14 行；fail-closed 与 branch-5 why 保留）。
- `pi-auto-timer/src/store.ts` 头注释 14→9 行、v1 退休说明 16→8 行（保留退休 vs 迁移的 why 与 pid 复用边界）。

## 旧路径引用修正（只改引用文字/文档）

- `pi-mailbox/bin/contract-check.mjs` → `tests/contracts/contract-check.mjs`：`pi-wechat-gateway/src/{mcp,main,config}.ts`、`pi-hub-client/README.md`、`web-search/mcp-server.mjs`、`mcp-stdio-server/index.mjs`、`pi-auto/README.md`、`pi-session-integrity/core.mjs`、`pi-mailbox/src/{addressing.mjs,contract.mjs}`。
- `pi-mailbox/contract.md` → `docs/contract-mailbox.md`：`pi-mailbox/index.ts`、`pi-mailbox/src/{attachments.ts,contract.mjs}`、`pi-session-registry/src/registry.mjs`、`pi-session-registry/README.md`。
- `.pi/responsibility/registration.tsv`：仅更新 `pi-agent-handoff/extensions/pi-agent-handoff.ts` 6 行的 `path:line` 数字（行号因头部压缩前移），归属/名称未改。

## 验证

- `bash .pi/plans/split-units-20261219/gate.sh --lane d` → rc=0（D1 PASS；verify.sh fail=0；9 个包 npm test 全过）。
- `bash tools/verify.sh` → rc=0（SUMMARY pass=12 fail=0）。
- `node tests/contracts/contract-check.mjs` → `SUMMARY pass=34 fail=0`。
- `node scripts/check-registration-matrix.mjs` → rc=0（warn=0）。
- 改动均为注释/文档文字与 registration.tsv 行号；未改任何代码 token、导出、测试断言、版本号。

## 粗计删除/压缩注释行

约 151 行整删（contract-check ~31、registry ~13、readkind ~23、config ~26、handoff ~21、core ~17、timer ~13、idle ~5、taskboard ~2），另有多处日期/lane 文本改写；改动文件 28 个（含本报告 29 个）。
