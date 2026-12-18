# L1-handoff LANE 报告（wave 1）
## 改动（PLAN.md 验收 1–5）
1. 无人值守判据：新增导出 `isBootSession()`（PI_AUTO_SESSION_ID|PI_BOOT_SESSION_ID|PI_RUN_DIR|PI_GUARD_DIR 任一非空，与 `pi-auto/src/contract/paths.ts:isBootSession` 同源）+ `unattended() = inAutoMode() || isBootSession()` 驱动 patch 门；tool 文案、command notify、`session_start` warning 三处统一为 `Unattended handoff (PI_AUTO_HANDOFF=auto or a pi-auto boot session)`。
2. 命令通道补闸（顺序：空 brief → 体积 → 去抖 → TUI → patch 门）：`MAX_BRIEF_BYTES` 32 KiB 拒绝并提示写文件给路径；距上次 `lastHandoffAt` <15 s 拒绝。唯一豁免是 tool 记下 brief 后自己派发的裸 `/handoff-new`（`replay = Boolean(pending) && !typed`，那次派发就是被记下的同一次交接）；带文本的第二次派发一律走门 ⇒ 双派只换一次。`attempt` 提到 handler 顶部复用，取消/失败回滚语义不变。
3. `LOOP_HINT` 改口径：盘上计时器/后台命令（pi-auto `auto_timer`/`auto_bg`）与进程同 pid 存活、换会话后仍叫醒你；前台命令与子代理绑定随上一会话结束。模块头注释与 README「Security and limits」同步。
4. 测试（`test/handoff.test.mjs` + harness 的 `BOOT_ENV`/`clearSwitchEnv`）：四 boot 标记正/空白反例；boot env 且 unpatched 时 tool 与 command 都拒绝并给原因（`PI_AUTO_HANDOFF` 未设）；`session_start` warning 用 boot 判据；command 40 KiB 被拒；连派两次第二次被拒；tool pending 时带文本派发被拒而裸派发仍换一次。旧用例（含 tool→command 正常路径、取消回滚）全绿 36/36。
5. 文档：README 命令段说明它同时是 pi-auto 编排入口、两通道同闸；bridge 段补无人值守两种来源；CHANGELOG 加 `## Unreleased` 一条（未 bump 版本、未 commit）。
## 验收
- 共享 worktree `gate.sh --lane handoff`：A2 + T-handoff-1/2/3 + S-handoff-unit（36/36）+ S-handoff-patch（rc=0）+ S-handoff-pack 全 PASS；**唯一 FAIL 是 A1**，只因并行 L1-auto/L1-mailbox 改脏 `pi-auto/`、`pi-mailbox/`（本 lane 未碰）⇒ exit=1。
- 隔离树复核（`git worktree add --detach HEAD` + 只贴本 lane 5 文件 + 软链 node_modules）：`--lane handoff` → **PASS=8 FAIL=0 SKIP=0，exit 0**；`npm run validate` rc=0。
## 遗留
- lane 级 A1 需兄弟 lane 落地后才可能绿（同 worktree 并行），最终以 `--lane all` 判定。
- 命令通道只补工单要求的两条闸，未查 `usedThisRun`：跨 >15 s 的第二次派发仍可能再换一次，工单范围外。
