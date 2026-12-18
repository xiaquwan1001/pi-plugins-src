# 插件精简与边界审计 — REPORT（2026-12-12）

范围：`/home/xuqianhui/pi-plugins` 的 13 个目录 + 实际生效配置（settings.json 12 项、mcp.json 3 个 MCP）。
lane 记录：A/B/C 三份 FINDINGS 均过 `gate.sh`（PASS A 37 锚点 / B 42 / C 31）；lane 子代理三次被网关 502 打断，由父会话代跑。

## 结论（数字先行）

- **实际插件面 = 12 个**（settings.packages），其中 2 个是共享库（pi-plugin-kit、mcp-stdio-server 未进 settings，按依赖计）。
- **真正可以立刻精简的只有 2 处**：web-search 的 MCP 双面注入（1 处配置，零代码）、pi-hub-status 台账退役（本机未装）。
- **边界真正的债是 3 类**：`agent_settled` 四方共管无顺序契约；存活判据三套实现；kit 15 个公开原语有 7 个被本地重写（1 个有正当理由）。
- **一条假门已实证**：wechat↔pi-auto 的 slug 对拍用例**永久 skip**（`skipped 1 / pass 0`），而注释仍声称同源 —— pi-auto 2.0 已删 `slugFor`。

## 1. 可以删/退的（低风险，先做）

| 动作 | 位置 | 收益 | 验收 |
|---|---|---|---|
| 删 `web-search` MCP 条目 | `~/.pi/agent/mcp.json:11` | 主会话少 3 个 tool schema + 一个常驻子进程（子代理面已由 `settings.json:73` 覆盖） | 工具表无 `mcp__web_search__*`；`npm test -w web-search` 49 绿；一次真实搜索 |
| pi-hub-status 退出插件台账 | `registry.tsv` 该行 group → 仅参考 | 台账与 README 不再把一个本机不装的包算插件 | `pi-plugins doctor` 不计入；`pi -e` 仍可临时用 |

不删代码包本身（都还在 npm/公开快照里，删仓成本大于收益）。

## 2. 边界要收紧的（按价值）

1. **`agent_settled` 四方共管**：pi-auto（轻推）、handoff（派 `/handoff-new`）、reload-queue（派 `/reload-later`）、session-integrity（心跳）。
   三个都会在 settle 后 `sendUserMessage`，顺序靠宿主注册顺序，无测试。建议：在 OWNERSHIP 表里写明「settle 后最多一个主动派发者」，
   或让三者都走 pi-auto 的一个 `afterSettleDispatch` 队列（现在 reload-queue 已有队列，可复用）。
2. **存活判据三套**：kit `pidAlive(pid,start)` / mailbox `heartbeatAt` / integrity `claimTtlMs`。语义不同但实现无对拍。
   建议：pidAlive 收进 kit 单份（mailbox 的零依赖例外用参数注入），三种 TTL 常量集中到 kit 并在 OWNERSHIP 表注明。
3. **kit 原语被重写 7 处**：`pi-session-integrity/src/proc.mjs:12,36`、`pi-agent-handoff/extensions/pi-subagents-support.ts:63`、
   `pi-file-write-guard/src/config.ts:143`、`pi-wechat-gateway/src/state-file.ts:29` 是纯副本；
   `pi-mailbox/src/paths.mjs:21`、`log.mjs:40` 可迁；`presence.mjs:46` 是**有注释的合法例外**（contract 出口零 kit 依赖）。
   handoff 0.10.2 的 trim bug 正是复制漂移的产物。
4. **slug 假同源**：`pi-wechat-gateway/src/slug.ts:2-4` 的「与 pi-auto 同一份算法」已不成立。
   建议改写注释 + 删 `pi-wechat-gateway/test/router.test.mjs:66` 的动态对拍（保留 `:70-73` 固定向量），
   并把 `check-release-face --tests` 里 wechat 的 skip 上限 +2 收紧到 +1。
5. **OWNERSHIP 落盘**：事件 → owner、状态目录 → 唯一写者、工具名 → 包，三张表照 `lanes/B/FINDINGS.md` 搬进 `docs/ownership.md`，
   由 `pi-plugins doctor` 打印冲突项。

## 3. 明确不动（合并 ≠ 精简）

pi-reload-queue（317 行）/ pi-undo（238 行）/ context-meter（188 行）：单一职责、边界干净，且已被用户裁定过取舍。
并入 pi-auto 只会把「settle 派发顺序」「原生 /reload 抢不到」塞进已 4517 行的 auto，是拿耦合冒充精简。
pi-file-write-guard（文件内容）与 pi-session-integrity（会话写权）职责不重叠，保持两条独立守卫。

## 4. 三条新门（建议接 `tools/verify.sh`）

- **G1 工具名唯一**：全仓 `registerTool` 的 `name:` 不得重复（阴性控制：注入一对重名必红）。
- **G2 状态根唯一**：`state/auto`、`state/agent-handoff`、`state/reload-queue`、mailbox 根、wechat `inbox-queue` 各只有一个写方。
- **G3 skip 不许长期**：`check-release-face --tests` 的 skip 上限必须等于实测值（现在 wechat 声明 +2、实测 1 ⇒ 放宽一倍）。

## 5. 本轮附带修复

- pi-auto 回滚 bug：新增 `session_tree` handler（`pi-auto/extensions/pi-auto.ts:99`），撤待响轻推 + 清零 + idle 重起算。
  用例 149/149 绿，`npm run validate` 绿，`S:test:pi-auto 用例 149` PASS，registry/CHANGELOG/README 已同步。
