# PLAN：peek 语义（打开 ≠ 写者）+ 本仓门禁补齐（2026-12-13）

## 背景（证据都在代码里，别再猜）

用户报障：「hub web 或 pi 原生 TUI 里只点进一个会话看一眼，就被标记为活跃并开启写保护」。

审计结论（三份子代理报告见
`~/.pi/agent/sessions/--home-xuqianhui-pi-plugins--/subagent-artifacts/outputs/45fd5b6b-9bd7-4f4d-9753-48e9c40adb18/`
的 task-1/2/3.md）：

1. hub Web 点开会话 = `web/sessions.js:356` 无条件 `connectStream()` → `GET /v1/sessions/:id/events`
   → `server.mjs:2100` `requireLive()`（写路径闸门）→ `registry.open()` → `pi-session.mjs:192` spawn
   `pi --session-id` ⇒ **读请求拿到写者身份**，真 spawn 一个 pi。
2. pi 原生 TUI 打开会话 = `pi-session-integrity/src/guard.mjs:364` 在 `session_start` 里立刻 `ensureRole()`
   ⇒ 抢 owner 指针 `owners/<key>.owner.json`（O_EXCL，15 s 心跳续命，TTL 45 s 只对死主生效）
   ⇒ **打开即写者**，claim `mode` 只有 `session`/`follower`（`guard.mjs:127`），没有「在看但不写」的态。
3. 于是两端互相把对方推成「只读跟随」：hub `AttachedSession` 409 `attached_read_only`
   （`attached-session.mjs:138,502`）或 TUI follower 告警 —— 用户看到的「写保护」。
4. 既有缓解都不治：TTL 45 s 只对死主生效；hub 空闲回收 10 min（`config.mjs:46`）⇒ 看一眼占 10 分钟；
   `PI_HUB_ATTACH=off` 方向相反（永远 spawn）。

## 已定决策（本轮不再讨论）

- **D1**：语义目标是「打开 ≠ 写者」。只读意图必须有一个不进 owner 指针的状态。
- **D2**：插件侧改法（方向 A）采用**延迟认领**，且**必须让 hub 看得见**（2026-12-13 协商后修订）：
  viewer 写进**同一份 owner 指针** `owners/<key>.owner.json`，新增字段 `mode:"owner"|"viewer"`，
  pid/procStart/token/心跳与 TTL(45 s)/beat(15 s) 一律不变；`session_start` 只建/刷 `mode:"viewer"`，
  首次真正要写时才把同一文件原子升级为 `mode:"owner"`（抢不到 ⇒ follower，走现有 escape）。
  `CORE_API_VERSION` 保持 **3**——升 4 会让 hub（`REQUIRED_CORE_API=3`）判 core 不可用 ⇒ fail-open 到 spawn，
  比现在更糟。理由：若只登记 claim 而不落指针，hub 看到 `no-pointer` 会 spawn 第二个 pi 写同一份 jsonl。
- **D3**：hub 侧**先经 mailbox 协商**（已完成，`status: agreed`，见 `NEGOTIATION.md`）。结论：v1 **不做** peek 投影；
  hub 改成「前端只在真正要写/跟实时时才连 SSE，打开会话只走 `/history` + `/marks`」（都不 spawn）。
  我方只负责「viewer 可见」的指针契约，hub 侧代码由 hub 自己改；本轮**不动** `~/pi-hub-suite` 任何文件。
- **D4**：本仓门禁缺口先补（与语义改动解耦、可独立回滚）：G2 缺第 7 根、`ownership.md` 的 `path:line`
  系统性漂移、`next/*.json` marker 形状只有包内用例没有跨仓对拍。

## 协商结果（2026-12-13，hub owner 答复，已 agreed）

| 项 | hub 的结论 | 我方要做的 |
|---|---|---|
| Q1 非 live `/events` | v1 **不做** peek 投影；前端只在真正要写/跟实时时才连 SSE，打开会话只走 `/history`+`/marks` | 无（将来做 peek 需满足对方四条：只增参数 `?follow=file`、帧带 `source:"file"` 且不复用 live `seq`、不占 MAX_LIVE/不进 registry/不抢 owner、`/v1/health` 加 `followFile:true`） |
| Q2 peek 期间发消息 | **自动升级**，不要「接管」按钮 | 无（hub 加常驻提示「只读（另一处打开）· 发送即接管」、`/prompt` 响应只增 `claimed:true`，真写冲突仍 `409 session_locked`） |
| Q3 版本 / CI | 同意精确 pin；**反对**把 `contract-check` 当 hub CI 门（单仓 checkout 只会 rc=77 诚实 SKIP） | 我方在本仓继续用 contract-check 当真门；hub 侧用 `npm ls` + `test/plugin-core-api.mjs`（断言 `CORE_API_VERSION===3`、`mailboxRoot`/`writeMessage` 与 `PI_MAILBOX_DIR` 展开行为） |
| A 的硬前提 | viewer 必须写进同一份 owner 指针（`mode` 字段），否则 hub 见 no-pointer 会 spawn 第二个 pi 双写 | L2 按此实现；契约形状见本文件 D2 与 `pi-session-integrity/README.md` |

## 不变量（所有 lane 共同）

1. **禁** `git add`/`commit`/`push`：改动只留工作区，由 L0 按路径分批处理。两仓都有他人 WIP，
   不许 `git checkout`/`stash`/格式化/顺手提交。
2. 只动本 lane 的文件边界；**不碰 **`~/pi-hub-suite`**（D3：协商先行）。
3. 外部命令一律 `timeout -k`；单包 `npm test -w <pkg>`（不取 build-slot，无编译）。
4. 不手改 `README.md`/`sessions.md`（生成物）——改 `registry.tsv` 后由 L0 跑 `pi-plugins refresh`。
5. 收尾只报：结论一行 | gate 退出码 | 产物绝对路径 | 未验/待裁定项（≤20 行）。

## lane 表（扁平 1 层）

| lane | 谁 | 文件边界（互斥） | gate | 依赖 | 资源槽 |
|---|---|---|---|---|---|
| **L1** | worker | `~/pi-plugins/tools/boundary-gates.mjs`、`~/pi-plugins/pi-mailbox/bin/contract-check.mjs`、`~/pi-plugins/docs/ownership.md` | `gate.sh --lane A` | — | 无 |
| **L2** | worker | `~/pi-plugins/pi-session-integrity/**`（含 test/）、`~/pi-plugins/registry.tsv` 的 `pi-session-integrity` 行 | `gate.sh --lane B` | — | 无 |
| **L3** | researcher | 只读 hub 仓 + 只写 `.pi/plans/peek-semantics-20261213/HUB-PROPOSAL.md`、`NEGOTIATION.md` | `gate.sh --lane C` | D3 协商件 | 无 |
| **L4** | reviewer | 只读：`git status/diff`、`gate.sh all`、独立重跑 | `gate.sh all` + 独立重跑 | L1–L3 完成 | 无 |

L1/L2 文件域互斥，可并行；L3 只读外部仓；L4 在 L1–L3 收工后跑，**不得**由产出方自己复核。

## L1 任务（本仓门禁补齐）

1. `tools/boundary-gates.mjs` 的 `STATE_ROOTS` 加第 7 根：
   `session-integrity owners/claims`（`id:"session-integrity 根"`，markers 覆盖 `owners`/`claims`/`session-integrity`，
   `writers:["pi-session-integrity"]`，`readers:[]`——hub 在仓外读 core，不是本仓读方）。
   判据必须仍能红：`docs/ownership.md` 里写的「怎么弄红」示例要同步换/补一条（改 `pi-undo/extensions/undo.ts`
   注入该根路径 ⇒ FAIL G2）。
2. `pi-mailbox/bin/contract-check.mjs` 加 **C29**：`pi-auto` 的 `next/<cwdTag>.json` marker 形状快照对拍
   （消费方是进程外 `~/.pi/agent/bin/handoff-watch`，其契约冻结在
   `~/pi-plugins/.pi/plans/handoff-watcher-20261210/PLAN.md` §1.1：`{version:1, at, pid, procStart, sessionId,
   cwd, next, todo, human}`）。判据读 `pi-auto/src/kit/paths.ts` 的写方形状（或 `pi-auto/test/next-marker.test.mjs`
   的 `Object.keys` 断言）与快照比，增删字段即红，并在提示里指回 PLAN §1.1。不要复制整份实现，保持
   「一处快照 + 指回真源」的形状（同 C23 的写法）。
3. `docs/ownership.md`：
   - 事件表的 `path:line` 按实测重排（pi-auto.ts 记 :80/:81/:84/:88/:99/:103，实际 :85/:86/:89/:93/:104/:132；
     handoff 记 :417/:426/:438，实际 :421/:444/:456；reload-queue 记 :164/:212，实际 :165/:222；§3 注册行
     `auto_bg :300→:291`、`auto_timer :229→:222`、`auto_switch :61→:71`、`reload_runtime :127→:128`、
     `session_handoff :172→:173`、`spawn_peer_session :135→:136`。**逐条 `grep -n` 复核，不要照抄本清单**）。
   - §1 补一行：`pi.session.spawn.provider` 仓内无消费者（消费方是 `handoff-watch`/`mailbox-send` 走 CLI），
     标「仅对外」。
   - §2 的 7 行与 G2 的 7 根对等（表 ↔ 门等长）。
4. 结论段写清「门变红的判据」与「谁可以放行」（同文件现有风格）。

## L2 任务（延迟认领 = 打开不再成为写者，且 hub 仍看得见）

> 2026-12-13 协商后修订：**不再是「只登记 claim」**，viewer 必须落进 owner 指针（D2）。

1. `src/owner.mjs`：`owners/<key>.owner.json` 增字段 `mode:"owner"|"viewer"`（值域小写，其余字段不变）；
   `readOwner()` 原样返回该字段（老读方忽略未知字段 ⇒ 天然兼容），新增导出 `readOwnerMode()`/`isViewerPointer()`
   供 hub 用；`claimIsWriter()` 不把 viewer 算写者。
2. `src/guard.mjs`：
   - `session_start`：用独立函数（如 `ensureViewerPointer`，**不要复用 `ensureRole`** —— gate B2 静态腿会误判）
     以 `mode:"viewer"` 建/刷指针 + 起心跳；不抢 owner、不调 `tryClaimOwner`。指针已存在且活主不是自己 ⇒ 不覆盖，
     只登记 claim follower。
   - 首次真正要写之前（`agent_start` / 显式写命令）才把**同一文件**升级为 `mode:"owner"`（原子写 + token 校验）；
     升级抢不到 ⇒ 走现有 follower/escape 语义。
   - `session_before_switch` 判据不变，但「目标会话只有 viewer」不得算冲突（注释写清 fail-open 方向）。
   - `session_shutdown`：自己是指针持有者且 `mode=viewer` ⇒ 释放/删除指针；`mode=owner` ⇒ 现有 `releaseOwner`。
   - 后开者仍是 viewer 直到它要写；保住硬约束「同一份会话同时最多 1 个真写者」，`escape="newcomer"` 不退化。
3. 用例 `test/peek-semantics.test.mjs`（gate B3 按此文件名跑）：
   (a) `session_start` 后（无输入）指针存在且 `mode=viewer`；(b) 首写后**同一路径** `mode=owner` 且 `claimIsWriter` 真；
   (c) 只有 viewer 的会话 `session_before_switch` 不被 cancel；(d) 旧读方兼容：模拟只读 `pid` 的 reader（老 hub）
   在 viewer 态仍判 alive。另做一次阴性控制（把 (a) 改成「首写前已是 owner」必红），结论写 REPORT。
   `npm test` 全绿（现 44 条，新增后总数写进 REPORT 与 registry summary）。
4. `package.json` + `registry.tsv` 的 `pi-session-integrity` 行：`0.5.7 → 0.6.0`；summary 补
   「打开=viewer（指针 mode 可见），首写才升 owner」；用例数同步。**不要**跑 `pi-plugins refresh`。
5. 不碰 `CORE_API_VERSION`（保持 3），但 `README.md` 必须写清「指针 mode 两态 / 何时从 viewer 升 owner /
   老读方兼容」，hub 侧协商件要引用这段。

## L3 任务（hub 侧协商件，只写本仓）

1. 只读 `~/pi-hub-suite/pi-hub`（`src/server.mjs`、`src/registry.mjs`、`src/attached-session.mjs`、
   `web/sessions.js`、`docs/PROTOCOL.md`）复核审计结论（grep 行号可漂移，以现有代码为准）。
2. 写 `HUB-PROPOSAL.md`（≤80 行）：问题、证据 `path:line`、方向 B 的最小改动面
   （`server.mjs:2097` events 分支 → `mode:"peek"` 投影；`registry` 旁路表；点发送才升级 spawn）、
   明确代价（丢 token 级流式 / `tool_progress`；升级瞬间回放去重复用 `source:"attach"` 口径）、
   以及**三个待对方确认的问题**：
   - Q1：`/events` 接受「非 live 走 peek 文件 tail」吗？还是更愿意「前端只在用户点发送时才 `POST /v1/sessions`」？
   - Q2：peek 期间手机端发消息的升级路径（自动 spawn vs 明确按钮）？
   - Q3：hub 对 `pi-mailbox`/`pi-session-integrity` 的 `^` 依赖是否改成精确 pin + CI 跑 `contract-check`？
3. 写 `NEGOTIATION.md`：状态（`pending`/`agreed`/`counter`）+ 发出时间 + 待回复内容 + 我方底线条目。
   状态行必须可 grep：`status: pending` 这类固定格式。
4. **不改** hub 仓任何文件；不改本仓代码。

## 验收（L4 reviewer 独立重跑，不许产出方自证）

- `bash .pi/plans/peek-semantics-20261213/gate.sh all` → rc=0，且 **0 SKIP**（有 SKIP 必须在 REPORT 写清理由，
  否则视为未完成）。
- `bash tools/verify.sh` → rc=0，腿数 ≥9 全 PASS；`node pi-mailbox/bin/contract-check.mjs` 输出含 `C29` 且 PASS。
- `npm test -w pi-session-integrity`、`npm test -w pi-auto`、`npm test -w pi-mailbox` 全绿，用例数与 registry 对得上。
- `git status --porcelain` 的越界检查：L1 只碰 3 个文件，L2 只碰 `pi-session-integrity/**` + registry 一行，
  L3 只碰本计划目录 2 个新文件。
- 语义自证：临时 fixture 里 `session_start` 后 owner 文件不存在；首写后存在。
- hub 仓 `git status --porcelain` 的项数已登记在 `NEGOTIATION.md` 的 `hub-wip: N`（协商期「零改动」在 agreed 后失效；
  本批验收只要求登记在案 + 我方 lane 边界内无 hub 文件）。
