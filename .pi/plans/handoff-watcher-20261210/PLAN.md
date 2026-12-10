# PLAN: 会话退出后接手（handoff-watch）— 裁定与最小切入

> 背景：2026-12-10 y700 `Handoff aborted` 假失败（已在 pi-agent-handoff 0.9.2 修）+ 「单元任务做完 → off → 进程退出，
> 没人接手」的口径缺口。调查全文见同目录 `INVESTIGATE.md`（子代理 `handoff-watcher-locus`）。

## 0. 结论（L0 裁定，2026-12-10）

1. **落点选 D**：独立 `~/.pi/agent/bin/handoff-watch` + systemd user timer。理由：A/B/C 都不能在「进程已死」之后运行，
   且 hub 当前不在 systemd 手里（`pi-hub.service` auto-restart 881 次，6768 被手起实例 pid 3549420 占用）——把接手判据
   塞进会崩的进程里等于把缺口搬走。
2. **但报告的 G2 判据不能照抄**，两处必须改：
   - **G2d 配对错了**：`dispatch.sessionId` 是被换掉的**旧**会话，`swapped.sessionId` 是**新**会话 ⇒ 必须按
     `swapped.fromSessionId` 配对。按正确口径重算：真正「dispatch 了但没换手」的是 **3 个会话**（都在 2026-12-09，
     全是今天已修的 0.9.2 bug），不是报告说的 8 个。⇒ 修完之后「交棒断线」这一支的价值已经很低。
   - **主判据换成显式意图，不用启发式**：`keepAlive/idleDueAt/phase` 这类字段的假阳率高（1049 条 `session-end` 里
     753 条 `keepAlive:true`，单判据假阳 ≈ 90%），而且它**救不了用户真正抱怨的场景**（agent 主动 `off` 的收口，
     `keepAlive=false` 且状态文件已被 `removeState` 删掉 ⇒ 报告自己也说这是良性假阴）。所以主线改成「**agent 显式留下
     下一批**」。
3. **因此最小切入 = P0（显式意图 marker + watcher 只认 marker）**，崩溃/断线替补做 P1，默认关。

## 1. P0：显式意图（推荐先做，改动小、近零假阳）

| # | 绝对路径 | 动作 | 规模 |
|---|---|---|---|
| 1 | `~/pi-plugins/pi-auto/src/units/session/switch.ts`（`off` 分支）+ `src/kit/paths.ts`（`nextMarkerPath`） | `auto_switch({action:"off", next:"…"})` 新增可选 `next`：收工同时写 `state/auto/next/<sha8(cwd)>.json = {at,pid,sessionId,cwd,next}`；**不**随 `session_shutdown` 删除 | +25 行 |
| 2 | 同上 `switch.ts` 的 `off` | `next` 缺省 = 现在的 off（真收工，不写 marker）⇒ 默认行为零变化 | +0 |
| 3 | `~/pi-plugins/pi-auto/src/units/session/settle.ts` / `switch.ts` 的 `on` | 拿到 marker 的会话 `on` 或 `handoff` 成功后清掉本 cwd 的 marker | +10 行 |
| 4 | `~/.pi/agent/bin/handoff-watch` | 新脚本（python3，`--once/--dry/--selftest/--json`）：扫 marker → 门 G0(pid 死)/G3(无活 owner)/G4(claim) → `POST /v1/handoff {cwd, brief: next + 指针, kind:"auto"}` | ~150 行 |
| 5 | `~/.config/systemd/user/pi-handoff-watch.{service,timer}` | oneshot + `OnUnitActiveSec=90s` | 20 行 |

判据（全部为真才动手）：marker 存在且 `at` ≤ 24 h；`pidAlive(marker.pid, marker.procStart) === false`
（同 pi-auto `state.ts:96` 口径）；`mailbox/presence/*.json` 与 hub `GET /v1/sessions?live=1` 都无同 cwd 活会话；
claim 文件 `O_EXCL` 写入成功；同 cwd 30 min 冷却。任一不成立 ⇒ 审计 `skip reason=…` 并退出 0。

## 2. P1：崩溃/断线替补（默认关，`PI_TAKEOVER_HEURISTIC=1` 才开）

- 崩溃（无 marker）：`keepAlive=true` + pid 死 + 硬等待件（`timers/<pid>.json` 非空 / `bg/` 同 cwd 未收尾 / 交棒断线按
  `fromSessionId` 配对 + 末条 `timeout|pending-lost`）。
- 动作：`POST /v1/sessions {id, cwd}`（resume 同一份 jsonl）而不是新建——崩溃时不值得再花一次 brief。
- 风险：resume 会带着膨胀上下文立刻撞交接线（乒乓），且 hub 起的是 **rpc** 会话（无 TUI），语义与原 TUI 会话不同；
  这条要等 P0 跑稳再评估。

## 3. 验收 gate（P0）

1. 阴性：`auto_switch({action:"off"})`（无 next）收工后 `handoff-watch --once` ⇒ `skip reason=no-marker`，hub live 条数不变。
2. 干跑：`--dry` 打 plan JSON，零 HTTP 写。
3. 真阳性：`auto_switch({action:"off", next:"…"})` → 关掉会话 → 90 s 内 hub 出现同 cwd 新会话（`session_added reason=handoff`），
   首条消息带 `【pi:auto:takeover】` + next 正文，marker 被消费。
4. 双开守卫：同 cwd 留一个活 TUI 时重放 #3 ⇒ `skip reason=live-owner`；hub 回 409 `session_locked` 也当成功跳过。
5. 幂等：连跑 3 次只建 1 个会话、1 份 claim。
6. 失败可见性：`PI_HUB_URL` 指死端口 ⇒ `result=hub-unreachable`，1 h 内最多 3 次尝试，不建会话。
7. `~/.pi/agent/bin/automation --check` 退 0；`docs-health --brief` 0 FAIL。

## 4. 未决（需用户点头）

- **接手用哪种会话**：hub 建 **rpc** 会话（可无人值守，但没有 TUI、`/handoff-new` 永远 `not-tui`，只能走 hub 的
  `/v1/handoff`）——P0 建议就这个；若想回到 TUI，得由桌面启动器建，watcher 只能"请启动器开"。
- **`next` 字段名与形状**：`{next: "<一句话/指针>"}` vs `{next, todo, human}` 三段（对齐 `auto_switch handoff` 的参数）。
- **hub 自身不稳**：`pi-hub.service` 881 次重启、真身是手起 pid。watcher 依赖 hub ⇒ 建议同批把 hub 的启动归属理顺
  （另立项，不在本批）。
