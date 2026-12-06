# LANE l2 — pi-agent-handoff 取消后可重试

改了什么 / 为什么：
- `extensions/pi-agent-handoff.ts`：/handoff-new 清 pending 前先存 `attempt` 快照；`newSession` 返回 `{cancelled:true}` 或抛错时 `rollback()`（`pending = attempt`、`usedThisRun = false`），notify 写明「brief 已保留，可重试（再跑 /handoff-new）」；抛错分支 rollback 后原样 `throw`，不吞。成功路径零改动（一次运行一次交接、15s debounce、kickoff/lineage 不变）。
- `test/handoff.test.mjs`：+3 用例——取消后重试成功（阳性）、newSession 抛错后重试（异常分支）、成功后仍拒第二次且不留 brief（阴性对照）。
- `test/harness.mjs`：假 ctx 支持 `cancelled: N`（前 N 次否决），被否决时不调 `withSession`（pi 契约）。

测试尾巴（`timeout -k 5 600 npm run validate`，exit 0）：
```
ℹ tests 27
ℹ pass 27
ℹ fail 0
```

改坏就红：删取消分支 `rollback()` / 只恢复 pending 不恢复 usedThisRun → 阳性红；无条件 rollback → 阴性红。

commit：`a0c50e9` fix(l2): 交接被取消/失败时恢复 pending 与 usedThisRun，可重试（ahead=1，工作树干净）

未决项：`lastHandoffAt` 按工单未回滚，取消后 15s 内工具调用仍受 debounce 拦，重试入口是 `/handoff-new`；真 TUI 的 session_before_switch 取消链路仍只有假 ctx 覆盖（未起真实 pi 会话）。
