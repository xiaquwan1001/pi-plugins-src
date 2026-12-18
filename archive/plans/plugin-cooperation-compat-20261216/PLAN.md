# PLAN — 插件间协作与兼容性审计（2026-12-16）

目标（用户口径）：① 只对外暴露有意义的 API；② 一个功能不要耦合太多插件；③ 职责按语义分摊。

范围：`~/pi-plugins` 16 个 workspace 包 + 仓外消费面（`~/pi-hub*` 只读核对，不做外仓改动）。
方式：先读 `docs/ownership.md` / `tools/boundary-gates.mjs` / `contract-check.mjs`，再按「跨包 touchpoint」逐条对拍：
- npm `exports` 与包入口实际 `export`（含 `export *` 泄漏）；
- `globalThis` provider（handoff / spawn）key、版本、失配诊断；
- 只读共享状态（mailbox presence、state/session-spawn quota）的 resolver/字段/语义；
- CLI 消费方（mailbox-send / pi-peer-agent / pi-orch）的参数与退出码；
- 文档 owner 矩阵与真实注册面/代码行号（`registration.tsv` 为注册面真源）。

约束：不联网（网络提示：无手机热点）；本轮只修可机检的兼容/边界问题，不改发布版本、不发布 npm。

## 验收

- `node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=34 fail=0`（新增 C30–C32，C1/C28 扩展）
- `bash tools/verify.sh --tests` → `SUMMARY pass=13 skip=0 fail=0 mode=full`
- 受影响包单测：`pi-orchestrator` 31/31（新增 2 条 + 1 条 provider 失配断言）
- 新增用例含阴性控制：死 pid 不算活会话；子代理 run 会话不占 peer 配额；version=2 provider 必报 `version-mismatch:2:1`
- 文档：`docs/ownership.md` 的 §1/§2/§3/§4 与注册面/源码一致（含 pi-orchestrator 与独立读方白名单）
