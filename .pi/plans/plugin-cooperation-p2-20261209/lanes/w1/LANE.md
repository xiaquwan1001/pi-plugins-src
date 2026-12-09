# LANE w1 — pi-auto 静默停住 / 无观测通道（P2 收口）

## 改了什么（只碰 lane 边界内文件）
1. `settle.ts`：`PI_AUTO_HANDOFF_PENDING_MS`（默认 60_000，空串/非法/<=0 回落）→ 超时审计 `handoff-pending-lost` + 清 pending + `keepAlive` 仍真则 `touch(idle-wait)`+`armIdle`（同一段代码里）；`watchHandoff` 改 `kit/schedule.every()/cancel()`；审计日志路径改 `path.join(agentDir(),"state","agent-handoff","audit.log")`（提示文案同源，无硬编码 HOME）。
2. `timer/store.ts`：坏 JSON/非数组 → `rename <pid>.json.bad` + 审计 `timers-corrupt`（挪走防重复告警）。
3. `timer/index.ts`：`dropWaiting` = `before.filter((t) => t.cwd !== cwd)`（无 cwd 的 TUI 计时器留着）。
4. `boot/index.ts`：`BOOT_INBOX_STALE_MS = 24h` 年龄闸 → 归档 + `skip("inbox-stale")`；**inject 回滚选「删块」**（生产 `inject` = waker 入队，投递结果拿不到 ⇒ 回滚不可达；认领件留 `boot-consumed/` 可找回）。`kit/paths.ts`：slug 加 8 位 sha256 短哈希。`policy/reminder.ts`：删 `reminders`/`evaluateReminders`/`ReminderDriver`/`Reminder`（保留 `evaluateNight`/`evaluateHandoff`/`reminderInput`），`src` 内无引用残留。
5. 测试 +8（93）：pending 超时重排 / keepAlive=off 阴性 / 非法 env 回落 / agentDir 审计路径 / timers 坏件 / dropWaiting cwd 隔离 / slug 不撞 / boot G5 超龄 + G5b 1h 阴性，G4 改「认领不回滚」。`CHANGELOG ## Unreleased` 已记。

## 门读数
`npm test -w pi-auto`：tests 93 / pass 93 / fail 0。`gate.sh --lane w1`：SUMMARY pass=12 fail=0 skip=0，rc=0。`npx tsc -p tsconfig.json --noEmit` rc=0。

## 阴性控制（改坏必红 → 还原后绿）
pending 超时短路 → 2 红；timers 回静默 `[]` → 1 红；boot 年龄闸短路 → G5 红；回滚块加回 → G4 红；`t.cwd && …` → dropWaiting 红；去掉哈希 → slug 红；settle 硬编码 HOME → gate FAIL×2 + agentDir 用例红；`setInterval` 回写 → gate `A:w1 watchHandoff` FAIL；reminder 注释里出现注册表名 → `A:w1 reminder 注册表已删` FAIL（先见 FAIL 后改写注释为绿）。

## 残留 / 待裁定
- `pi-auto/README.md:36` 仍写「在 `reminders` 里加一条声明」——该文件不在 w1 边界（也不在 w2/w3/w4 表内），未改，需 w4 或人工收口。
- `timers/*.json.bad` 不参与 `pruneDeadTimerFiles`（regex 只认 `<pid>.json`）⇒ 会长期留档，属有意的可查痕迹；要清理需人工。
- `agentDir()` 提示文案给绝对路径（不再是 `~` 形式），属口径变化，已按 PLAN 允许的处理方式。
