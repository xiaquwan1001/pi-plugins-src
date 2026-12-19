# 下一轮方向备注（用户口径，2026-12-19）

> 记录用户对后续重构方向的预告，供拆分/数据流迁移批次排期时对照；本轮不改代码。

- **pi-auto 这类「太重」的包后续可能拆**：`pi-auto`（5,083 行，27 文件）是明确候选。
- **loop 功能可能加回**：历史上 loop 已退役/并入 boot-agents，后续可能恢复为独立能力或重新挂回。
- **timer、bg task 等会拆开**：`pi-auto/src/units/timer/*`、`pi-auto/src/units/bg/*` 等可能与 auto 主循环解耦成独立包/独立模块。

## 对本轮四份审计结论的约束

1. **A（拆分）**：`pi-auto` 的拆分从 P2 提级为「等用户点名」；先看 `units/timer`（`src/units/timer/index.ts` 401 行 + `store.ts` 266 行）与 `units/bg`（`src/units/bg/index.ts` 491 行 + `store.ts` 339 行）同 `units/session`/`kit/wake` 的耦合点，拆分顺序优先「timer / bg 独立 → 主循环瘦身」。
2. **D（状态机→数据流）**：`pi-auto` 的 runtime/settle/wake 状态机**在拆分落地前不做深改**（避免边拆边迁）；若先动，只做「数据流化不改变模块边界」的准备（纯函数抽取、事件记录），不搬文件。
3. **loop 回归接口**：新增 loop 能力走既有通道（`agent_before_settle` / `claimSettleDispatch` 仲裁 / `agent_settled` 派发权登记在 `docs/ownership.md` §1），不要绕开 ownership 表；timer/bg 拆出后 `auto_timer`/`auto_bg` 工具名与 `state/auto/**` 状态根归属需同步改 `docs/ownership.md` §2/§3 与 `tools/boundary-gates.mjs` 的 `STATE_ROOTS`。
4. **C（契约外置）**：与 pi-auto 拆分不冲突；`pi-auto/src/contract.mjs`（判活视图出口，`pi-hub` 消费）是运行期 ABI，若拆分需保留该出口稳定（`AUTO_API_VERSION`）。
