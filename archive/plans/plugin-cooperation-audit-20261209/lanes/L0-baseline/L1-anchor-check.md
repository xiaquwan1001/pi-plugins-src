# L0 对 L1 结论的锚点复核与裁定（含 1 条降级）

| L1 主张 | L0 复核 | 裁定 |
|---|---|---|
| **F-01 P1**：3 s 换手确认窗 < pi-subagents 的 `promptTimeoutMs=5000` ⇒ 有后台子代理时合法交接被误判「没换手」，并写假 `renew-handoff-unconfirmed` + 向已 teardown 的实例投重试唤醒 | `pi-auto/src/units/session/settle.ts:31` `DEFAULT_SWAP_CONFIRM_MS=3_000`；`~/.pi/agent/extensions/subagent/config.json` `"promptTimeoutMs":5000`；`~/work/pi-subagents-7db673d4/src/extension/session-switch.ts:93-113`：**仅有后台工作时**才 `setTimeout(deadline.abort, promptTimeoutMs)`，否则立即 return；宿主先 `emitBeforeSwitch` 再 teardown（`dist/core/agent-session-runtime.js:159-171`）⇒ 无人值守 + 有子代理 = sessionId 至少晚 5 s 才落盘 | **维持 P1**（前提条件明确：有后台子代理/待投结果/待答问题；纯文本交接不受影响） |
| **F-02 P1**：`auto_switch handoff` 后本轮 aborted ⇒ `renew-cancelled` 支清 pending 直接 return，而计时器已被 `clearPendingForOff` 撤掉、`beforeSettle` 已 `clearIdle()` ⇒ keepAlive=true / phase=renew / 零排程 | `pi-auto/src/units/session/settle.ts:230-234`（确认 `return;` 前无 `armIdle`/`wake`）；`runtime.ts:158-163` `clearPendingForOff` = `dropWaiting` + `wake.clear`；`grep -rn "stall" pi-auto/src extensions` = 0（2026-12-06 的 daemon 兜底已随 1.0 删除） | **维持 P1**（代码路径确定；无 aborted 真实样本） |
| **F-03 P1**：「无人值守前置门」的 boot 分支挂在无生产者的 env 上（`PI_AUTO_SESSION_ID`/`PI_BOOT_SESSION_ID`/`PI_RUN_DIR`/`PI_GUARD_DIR`），且注释引用已删除的 `pi-auto/src/contract/paths.ts:isBootSession` | `grep` 全仓 + `~/pi-hub-suite`：四个 env **只有测试与 mailbox presence 读侧**，零生产者；`pi-agent-handoff/src/config.ts:74-89`；`unattended()` 的唯一调用点 `extensions/pi-agent-handoff.ts:185` **只决定是否打印 pi-subagents 配置建议** | **降级 P2**：不会造成卡死，后果是「`auto_switch handoff` 路径上不再提示 pi-subagents 配置缺失」；但注释/CHANGELOG 引用不存在的符号必须改 |
| **F-04 P1**：`waitForIdle()` / `newSession()` 无超时 ⇒ 第三方 select 不超时（npm 0.90.0 不认 `sessionSwitch`）时整条 deferred 链挂住 | `grep -n "waitForIdle\|Promise.race\|setTimeout" pi-agent-handoff/extensions/pi-agent-handoff.ts` → 只有 `:325 await ctx.waitForIdle()`，零超时机制 | **维持 P1**（仅影响「未钉 7db673d4 的机器 + 有后台子代理」；本机已钉源 worktree 故当前不触发，但这是可移植性缺陷） |
| **F-05 P2**：16 次 `renew-handoff` 里 4 次在 10 s 内没有同 cwd 的 `session-end`（= 没换手） | 我按「10 s 内无 session-end」复算得 **3**，按 L1 的口径（10 s）并逐条看窗口：`14:47:26 lobcorp`（至 14:57 quit 零事件）、`23:53:53 Median`（至 00:04:12 quit 零事件）、`00:42:14 Median`（00:56:25 idle-armed / 01:01 nudge —— 14 分钟后才重新武装）、`01:22:42 lobcorp`（至 01:25:28 quit 零事件） | **维持 4/16 = 25%**；已并入 `incidents.md` |
| **F-06 P2**：两包各有真相（handoff 知道 reason，auto 只比 sessionId；auto 文案硬编码 handoff 的绝对路径） | `pi-auto/src/units/session/settle.ts:70,81` 字符串硬编码；`pi-agent-handoff.ts:67` 尊重 `PI_CODING_AGENT_DIR` | **维持 P2** |
| F-08 / F-09 / F-11 / F-12 / F-13 / F-14 | 逐条对照代码行 | 采信（P3 级，见 REPORT 汇总） |

## 结论：e925021 的修复边界

「可归因」真修（两侧都有审计 + 用例）；「换手没发生」只兜住 1/3：`unconfirmed` 支有重试+armIdle，但 **aborted 支（F-02）仍是死状态**，**成功但慢的换手会被误判（F-01）**，**完全无超时（F-04）**。
两次（实为四次）事故的根因仍不可归因——事故发生时尚无 `agent-handoff/audit.log`。
