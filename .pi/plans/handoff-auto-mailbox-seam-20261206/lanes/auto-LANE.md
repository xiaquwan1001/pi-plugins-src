# L1-auto — auto lane 报告（2026-12-06）

## 现状
换会话回灌 + 交棒「活着但停滞」兜底已实现、pi-auto 自测全绿；gate --lane auto 8 PASS / 0 FAIL / 0 SKIP，rc=0。

## 验收（`bash .pi/plans/handoff-auto-mailbox-seam-20261206/gate.sh --lane auto` → exit 0）
- PASS A1a global-bounds(dirty=18)｜INFO A1b lane-scope(兄弟 lane 9 文件，不算 FAIL)｜PASS A2 no-version-bump
- PASS T-auto-1 session_start 回灌 readState｜PASS T-auto-2 停滞分支 PI_AUTO_RENEW_STALL_MIN｜PASS T-auto-3 只做一次（renewNudgeAt）
- PASS S-auto-unit（node --test 69/69）｜PASS S-auto-shell（test/lib.test.sh）｜PASS S-auto-pack（npm pack --dry-run）
- `== lane=auto  PASS=8 FAIL=0 SKIP=0 ==`（首批 A1 整树扫描 FAIL 已由 L0 改成分级 A1a/A1b，重跑 rc=0）

## 改了哪些文件
- `pi-auto/extensions/pi-auto.ts`：`session_start` 先 `rt.rehydrate(ctx, readState(process.pid))` 再 `touch`；audit 增 `resumed`。
- `pi-auto/src/session/runtime.ts`：`Runtime.rehydrate` —— 同 pid+同 cwd 保留 keepAlive/renewCount/renewDate/renewDone/lastRenewAt/idleNudges/idleDate/handoffStage/handoffPercent/handoffReminders/lastHandoffAt；重置 rounds/outcome/phase/lastNudgeAt/idleDueAt/contextPercentMax/startedAt/sessionId。
- `pi-auto/test/pi-auto.test.mjs`：`createHost` 增 `dir` 复用与 `cleanup({keepFiles})`；同 pid+同 cwd 重实例化保留字段、不同 cwd 不回灌两条回归。
- `pi-auto/lib.sh`：`PI_AUTO_RENEW_STALL_MIN`（默 10，0=关）；`pi_renew_match` 增 stall 支（dead 支逐字不变）；`pi_renew_stall_nudge` 经 `pi_mailbox_send` 递一次 + `renewNudgeAt`。
- `pi-auto/pi-auto`：`cmd_sync` 每个 enabled 目录在 `ensure_one` 前调 `pi_renew_stall_nudge`。
- `pi-auto/test/lib.test.sh`：活 pid(`sleep 300 &`)+旧 updatedAt ⇒ 首投/二次不投；`STALL_MIN=0` 关；kill 后死 pid 仍走兜底 brief。
- `pi-auto/README.md`（「交棒兜底」段补「活着但停滞」）、`pi-auto/CHANGELOG.md`（记两条）。

## 本 lane 触碰文件清单（绝对路径，供 L3 核对越界）
/home/xuqianhui/pi-plugins/pi-auto/{extensions/pi-auto.ts, src/session/runtime.ts, lib.sh, pi-auto, test/pi-auto.test.mjs, test/lib.test.sh, README.md, CHANGELOG.md}

## 待裁定的分歧
无（A1 整树扫描已由 L0 裁定为 A1a/A1b 分级，本 lane 按新口径重跑 rc=0）。
