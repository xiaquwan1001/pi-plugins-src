# L1-mailbox LANE 报告（wave 1）
## 改动（PLAN.md 验收 1–3）
1. 读方语义 7：`pi-mailbox/index.ts` 新增导出 `dropStaleHandoffs(inboxDir, reason)`，`session_start` 在 `drainInbox()` **之前**调用；
   `reason ∈ {new,fork}` 时把本收件箱 `from==="pi-auto" && kind==="handoff"` 的件改名 `<name>.json.stale` + 记 `logs/dropped.log`
   （`stale-after-session-replacement`）；其余 kind（timer/bg/idle/nudge/null）与非 pi-auto 来源不动；无收件箱/坏件静默跳过（不抛）。
   `.stale` 并入 `collectInboxGarbage` 的证据文件保留期（同 .bad/.expired/.dropped）。
2. 测试：新增 `pi-mailbox/test/session-replacement.test.mjs`（7 例，假 host 真 boot 扩展、mkdtemp HOME）：handoff 被扣 +
   dropped.log 留痕 + 同批 timer 照投 / fork 同扣 / kind=null 照投 / resume 不扣 / 非 pi-auto 不动 / 坏件不抛 / `.stale` 清理。
3. 文档：`contract.md` §2 加第 7 条 + §6 一行（兼容变更，`contractVersion`=1，§0/§4 未动）；`README.md` 加「换会话时
   扣下旧交接件」一节。未动 CHANGELOG / `bin/contract-check.mjs` / `test/handoff-seam.test.mjs`；无 commit/push/版本 bump。
## 验收
- 共享 worktree `gate.sh --lane mailbox`：A2、T-mailbox-1/2、S-mailbox-unit（33/33）、S-contract-check（C1–C13 全 PASS，
  SUMMARY pass=13 fail=0）、S-mailbox-pack 全 PASS；**唯一 FAIL 是 A1**，且只因并行的 L1-handoff lane 改脏
  `pi-agent-handoff/` 下的文件（本 lane 未碰）⇒ 共享树 exit=1。
- 隔离树复核（`git archive HEAD` + 只贴本 lane 4 个文件 + 软链 node_modules）：`--lane mailbox` →
  **PASS=7 FAIL=0 SKIP=0，exit 0**，contract-check `SUMMARY pass=13 fail=0`。
## 遗留
- lane 级 A1 要等兄弟 lane 落地后才可能绿（同一 worktree 并行），最终应以 `--lane all` 判定。
- `*.json.delivering` 状态的旧 handoff 件不在本规则内（工单只要求 `*.json`），由 wave 2 seam e2e 覆盖。
