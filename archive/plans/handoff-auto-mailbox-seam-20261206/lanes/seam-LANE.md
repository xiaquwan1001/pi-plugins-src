# L1-seam（wave 2）LANE.md

## 现状
结论：衔接链路的 4 条跨仓契约已机检化（C14–C17），跨插件 e2e 落地；`--lane seam` 全绿，未动三包实现。
## gate
`bash .pi/plans/handoff-auto-mailbox-seam-20261206/gate.sh --lane seam` → 退出码 **0**（PASS=6 FAIL=0 SKIP=0）
PASS：A1a / A2 / T-seam-1（contract-check 含 C14-C17）/ T-seam-2（handoff-seam.test.mjs 存在）/ S-contract-check / S-seam-e2e
`node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=17 fail=0`（C1–C13 无回退）。
## C14–C17 断言
- C14：两侧源码各抓一次字面量——`pi-auto/src/session/handoff.ts` 的 `sendUserMessage(\`/handoff-new …\`)` 命令名 == `pi-agent-handoff` 的 `registerCommand("handoff-new")`，相等才 PASS（不写死名字）。
- C15：从源码解析 `MAX_BRIEF_BYTES = 32 * 1024` → 32768；再在 mkdtemp 假 agent 目录装扩展、喂 32769 字节 brief 到命令通道，断言 `ui.notify` 报 too large 且 `newSession` 调用 0 次。
- C16：mkdtemp 隔离 agent/state 根、预写 `session-<pid>.json`（renewCount=3/renewDone/handoffStage=1/handoffPercent/keepAlive=true），重载扩展触发 `session_start`，断言保留字段仍在、`rounds=0`/`phase="start"`（不碰真实 `~/.pi/agent`）。
- C17：`bash -c '. pi-auto/lib.sh'` 造活 pid（`sleep 300 &`，旧 updatedAt）+ 死 pid 两份 phase=renew 状态，断言 `pi_renew_match … stall` 命中活 pid、`dead` 支命中死 pid，且两支交叉都不命中；另 grep 到 `pi-auto` sync 路径的 `pi_renew_stall_nudge "$dir"` 调用点，收尾 kill 后台 sleep。
## 新增测试
`pi-mailbox/test/handoff-seam.test.mjs`：同一假 host 装 pi-auto + pi-agent-handoff，`auto_switch({action:"handoff"})` → before_settle → agent_settled，派发的 `/handoff-new <brief>` 被另一扩展消费，`newSession` 恰好 1 次、新会话首条消息含 done/todo 标记 + LOOP_HINT；另测 `dropStaleHandoffs`：reason=new 扣 `kind:"handoff"`（`.stale` + dropped.log）、保留 `kind:"timer"`，reason=resume 不扣。
## 待裁定的分歧
- contract.md 未改：wave-1 mailbox lane 已在 §2.7 与 §6 记该条，§4 的 5 写方清单无需新增写方 ⇒ 「必要时记一行」判定为不必要（若 L0 要求 §6 也记 C14–C17 的机检化，请补一条指令）。
- PLAN §L1-seam.2 要求 e2e 同时断言「旧 handoff 件被扣下」，本实现把它放在同文件的独立用例（直接调 `dropStaleHandoffs`），而非塞进同一 host 的三插件 e2e；如需字面同 host 断言请说明。
