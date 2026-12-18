# PLAN — 第 6 轮插件审计整改（2026-12-08）

依据：`.pi/plans/plugin-audit-20261208/REPORT.md`（P1×3 / P2×9 / 抽象×4）。
用户口径（2026-12-08 逐条裁定）：
1. R1.1（门基线）**照做**；
2. R1.2 的 undo **必须留着**（`/undo` 不能没有），实现方式就是「用已有的 /tree」——**不许**再摸
   `ReadonlySessionManager` 之外的接口；
3. R1.3 **可以**：context-meter 退成纯测量；
4. 其余按 REPORT 推荐处理；
5. 新增回归：带着后台子代理交棒时，pi-subagents 的换会话提示要默认答成
   **"Switch and take the work"**（子代理跟着走）。此前靠本地补丁实现，补丁删掉后行为丢了，
   要恢复并加上**判据**（配了但没生效也算红）。

门：`.pi/plans/plugin-audit-20261208/gate.sh`（`--list | --lane <name> | --lane all [--fast]`，三态）。
未发布 npm、不 bump version（改动记各包 `CHANGELOG.md` 的 `## Unreleased`）；不新增 systemd 单元。

## 已定决策（lane 不要重新讨论）

### D1 诚实边界：`/undo` 只走 `ctx.navigateTree`

- 宿主对「选中的是 user 条目」有特判：`resolveTreeNavigationTarget()` 返回
  `newLeafId = entry.parentId`（`dist/core/agent-session.js:93-101`）；`parentId === null` 时
  `navigateTree` 内部走 `sessionManager.resetLeaf()` + `_refreshFinalizedContext()` +
  `_restoreToolsFromTranscript()` + 发 `session_tree`（同文件 `:3506-3545`）。
- 所以「撤销最后一条 user 消息」= `ctx.navigateTree(该 user 条目的 id, {summarize:false})`，
  **包括撤销会话第一条消息**（宿主自己处理回根并刷新内存视图）。
- 结论：删掉 `reset-root` 分支与 `(ctx.sessionManager as unknown as {resetLeaf})`；
  `resolveUndoStep()` 折叠成一条「target = userEntryId」。保留：哨兵 `appendEntry("pi-undo-pin")`
  （防 resume 复活）、草稿守卫、栈式连按、`/undo` + `alt+u`。
- 回归用例必须覆盖：正常撤销 / 连按两级 / 首条消息（leaf 变 null 且内存视图刷新）/
  文件末条正是该 user 消息（崩溃 resume 场景）/ 有草稿时拦截。

### D2 上下文催办只有一个主人

- `context-meter` 退成**纯测量**：`context_usage` 工具 + `/context` 命令 + 底栏阈值段。
  删除 `turn_end` / `agent_before_settle` 注入、`notice()` 路径与 `PI_CONTEXT_READOUT_ADVICE`。
- 理由：`pi-auto` 已按 `ctx.getContextUsage()` 在交接线（默认 35%）递唯一一条可操作提醒，
  两套阈值并存会给出互相矛盾的口径（REPORT §1.3）。AGENTS.md 规则 10 已要求现查工具。
- 保留 `verdict()`/`report()`（工具与命令共用），阈值常量仍导出给测试。

### D3 pi-subagents 换会话策略（回归恢复 + 判据）

- 现状事实：本机 `pi-subagents@0.90.0`（npm latest，2026-11-22）**不读** `sessionSwitch`；
  上游 `7db673d4`（2026-11-28, PR #3383）才加，且**只支持 `promptTimeoutMs` / `timeoutAnswer`**
  （不支持 `policy` 键，`src/extension/config.ts:124-141`）。旧本地补丁做在 `bundle/chunk-*.js`，
  而 `index.js` 现在加载 `src/extension/*`（`index.js:5-9`）⇒ 那个补丁早已不生效。
- 恢复方式（首选）：把 fork 源钉在含该特性的提交上，**本地 worktree 安装**（不走网络）：
  `git -C ~/work/pi-subagents worktree add ~/work/pi-subagents-7db673d4 7db673d4` →
  该 worktree 里 `npm install --omit=dev` → `settings.json` 的 `packages` 里把
  `npm:pi-subagents` 换成 `/home/xuqianhui/work/pi-subagents-7db673d4` → `/reload` 后自检。
- 本机配置（`<agentDir>/extensions/subagent/config.json`，**用户级配置，不是别人的安装**）：
  `"sessionSwitch": {"promptTimeoutMs": 5000, "timeoutAnswer": "take"}`。5s = 人在场时看得见提示、
  无人值守最多等 5s 就按「带着工作换会话」继续。
- 兜底（仅当 worktree 安装起不来）：对已装包的 `src/extension/session-switch.js` 做**显式补丁**，
  并把 `sha256` 记进 gate（升级即红、提示重打），README 写明「上游发版后删补丁」。
- 判据（gate lane `switch`）：① 已装包源码里真的出现 `sessionSwitch` 校验；② 本机配置
  `timeoutAnswer === "take"` 且 `promptTimeoutMs` 是正整数；③ `pi-agent-handoff` 里有一条回归用例
  （模拟 `session_before_switch` + 活跃 async run + 会抛错的 `ui.select` 桩 ⇒ 不弹窗且 take 语义成立）。

### D4 依赖显式化

- `~/pi-hub-suite/pi-hub/src/session-owner.mjs`：删除 key/判活副本，改成
  `import { sessionKey, readOwner, ownerAlive, OWNER_TTL_MS } from "pi-session-integrity/core"`，
  `pi-hub/package.json` 加 `"pi-session-integrity": "<本机版本范围>"`（本地 workspace 之外 → 用
  `file:` 或精确版本；若解析不到，用 `pi-session-integrity` 的 CLI `owner <session> --json` 兜底，
  但**不许**再在 hub 里重算 sha256/starttime）。调用点校验 `CORE_API_VERSION === 3`。
- `pi-auto/README.md` 写明启动面 = `pi-hub boot`（外部项目）；`registry.tsv` 的 pi-auto 行同步一句。

### D5 抽象/拆分（顺序固定，避免文件互斥冲突）

1. `pi-plugin-kit`（新 workspace 包，零宿主依赖、零状态）：`agentDir` / `readJson` / `writeJsonAtomic` /
   `rotateLog` / `procStart` / `pidAlive` / `shellQuote` / `once` / `localDate`。迁移
   `pi-auto`、`pi-agent-handoff`、`pi-file-write-guard`、`pi-session-integrity`（`pi-mailbox` 的
   `contract.mjs` 是对外发布面，**不动**）。各包 `dependencies` 精确 pin。
2. `mcp-stdio-server`（内部包）：JSON-RPC framing / 错误码 / `initialize`+`tools/list`+`tools/call`
   分发骨架；`pi-wechat-gateway/src/mcp.ts` 与 `web-search/mcp-server.mjs` 只留各自 tools 表。
   MCP 协议版本仍以 `@earendil-works/pi-mcp` 为源，C18 对拍保留。
3. `pi-session-integrity/core.mjs`（983 行）按职责拆 `src/{paths,proc,claim,owner,inspect,salvage}.mjs`，
   `core.mjs` 只 re-export，`CORE_API_VERSION=3` 与全部导出名逐条不变。
4. `pi-agent-handoff` 555 行扩展拆 `src/config.ts` + `src/last-handoff.ts`（原子写 + 回滚语义）。

## Lane 表

| lane | 边界（只改这些文件） | 任务 | 依赖 | gate |
|---|---|---|---|---|
| `gates` | `.pi/plans/monorepo-20261206/**`、`.github/workflows/ci.yml`、`pi-mailbox/bin/contract-check.mjs`、`pi-mailbox/test/**` | R1.1 基线（退役 lock/follow 出 PKGS+快照、wechat `src/mailbox.ts` 进 `deliberately_removed`、补 `pi-auto.files` 快照）、C19 系统单元渲染检查、CI 增 `gate.sh --fast` | 无 | `--lane gates` |
| `undo` | `pi-undo/**` | D1：只走 navigateTree；删 reset-root/cast；补 exports；5 条回归用例；README 改成「/tree 的快捷入口」 | 无 | `--lane undo` |
| `small` | `context-meter/**`、`pi-reload-queue/**` | D2（删注入路径 + 文档/测试）；R2.9（`SHORTCUT` 常量搬 `src/queue.ts`，`as never` 写理由） | 无 | `--lane small` |
| `switch` | `pi-agent-handoff/extensions/pi-subagents-support.ts`、`pi-agent-handoff/test/**`、`~/work/pi-subagents-7db673d4`（worktree）、`~/.pi/agent/settings.json`、`~/.pi/agent/extensions/subagent/config.json` | D3：worktree 安装 + 本机配置 + 回归用例；`pi-subagents-support.ts` 的提示文案改成「已生效/如何失效」 | 无 | `--lane switch` |
| `hub` | `~/pi-hub-suite/pi-hub/src/session-owner.mjs`、`~/pi-hub-suite/pi-hub/package.json`、`~/pi-hub-suite/pi-hub/test/owner-attach.mjs`、`pi-auto/README.md` | D4：import `pi-session-integrity/core`；hub 自己的 `check`+`owner-attach` 全绿；pi-auto 启动面一句 | 无 | `--lane hub` |
| `kit` | `pi-plugin-kit/**`、根 `package.json`/`package-lock.json`、`pi-auto/**`、`pi-agent-handoff/src/**`、`pi-file-write-guard/**`、`pi-session-integrity/**`（不含 `core.mjs` 拆分） | D5.1 | wave1（switch 已改 handoff 测试） | `--lane kit` |
| `mcp` | `mcp-stdio-server/**`、`pi-wechat-gateway/**`、`web-search/**`、根 `package.json` | D5.2 | wave2 | `--lane mcp` |
| `split-si` | `pi-session-integrity/**` | D5.3 | kit 之后 | `--lane split-si` |
| `split-handoff` | `pi-agent-handoff/**` | D5.4 | kit + switch 之后 | `--lane split-handoff` |
| `docs` | `registry.tsv`、`README.md`、`sessions.md`、各包 `CHANGELOG.md` | 收口：`pi-plugins refresh`、`docs-health`、全量门、CHANGELOG | 全部 | `--lane docs` |

wave：`[gates, undo, small, switch, hub]` → `[kit, mcp]` → `[split-si, split-handoff]` → `docs` → reviewer。

## 纪律（子代理必读）

- 只改自己 lane 的文件；**不 `git add`/`commit`/`stash`**、不 `npm install`（`switch`/`kit` 需装依赖时
  只用 lane 内文件，装完写进 `LANE.md`）。
- 不跑仓级命令（`npm test` 全量、根 `npm install`）；只跑自己包的 `npm test -w <pkg>` 与 lane gate。
- 每条改动都要能让 gate 变绿；gate 的 A 段不许为了让路而放宽（只许改 `chk` 的判据口径并写理由）。
- C19/回归用例的**阴性控制**：改坏一处必须变红，把「故意改坏 → 红 → 还原 → 绿」写进 `LANE.md`。
- 落盘：`.pi/plans/plugin-audit-20261208/lanes/<lane>/LANE.md`（≤20 行：改了什么 / gate 退出码 /
  4 个锚点 / 遗留）。

## 验收（L0 最终）

1. `bash .pi/plans/plugin-audit-20261208/gate.sh --lane all` → rc=0（SKIP 仅允许 `--fast` 造成）
2. `bash .pi/plans/monorepo-20261206/gate.sh` → rc=0（含 D:clean，L0 复核后 commit 再跑）
3. `node pi-mailbox/bin/contract-check.mjs` → fail=0；`npm run typecheck` 绿
4. 行为验收（人工可复核）：新会话里 `/undo` 连按回退到首条消息后 `/resume` 不复活；
   带活跃 async 子代理时 `session_handoff` 不再卡在 TUI 提示（≤5s 后带着工作换会话）
5. reviewer verdict = pass，无 P0/P1

## 资源

纯 `node --test` 与 grep，无编译/大内存任务 ⇒ 不需要 `build-slot`/`mem-slot`；wave 内最多 3 个 lane 并行。
