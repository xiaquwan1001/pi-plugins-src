# lane `code-fix` — P1-4 + P2 去重（2026-12-08）

## ① 边界

只写 `pi-file-write-guard/{extensions,src,test,CHANGELOG.md}`、`pi-plugin-kit/{index.mjs,test,CHANGELOG.md}`、
`pi-auto/{src/units/**,test/**,CHANGELOG.md}`、`pi-session-integrity/{src,test,CHANGELOG.md}`。
未碰 `registry.tsv`/`README.md`/`.pi/plans/**`（本文件除外）/`gate.sh`；未发布、未 bump 版本、未 git add/commit。

## ② 改动（file:line）

- **P1-4** `pi-file-write-guard/extensions/write-guard.ts:277` `notReadOn` 由 `isWrite` 改 `readGatesApply`（与 :278 `staleOn` 同口径）；`test/guard.test.ts:160` 新例：`readGateTools:["write","edit"]` 下未读 `edit` 全量覆盖被 `not_read` 拦、读过放行。用例 71→72。
- `pi-file-write-guard/extensions/write-guard.ts:184` 删 `getBranch() as unknown as …`：`src/replay.ts:21` 的 `SessionEntryLike` 去掉 `[key:string]:unknown`（只声明回放读的字段）⇒ 宿主 `SessionEntry[]` 直接可赋（同 `pi-undo` 的「形参只声明用到的形状」）。
- `pi-plugin-kit/index.mjs:53` 原子写 tmp 名 `<file>.<pid>.tmp`（失败清理同改）；`index.mjs:158` `pidAlive`：`EACCES/EPERM ⇒ 活`，无 `/proc` 退 `kill(pid,0)`（ESRCH 才算死），解析抽 `startTimeOfStat`（`procStart` 不变）。用例 10→11。
- `pi-auto/src/units/timer/store.ts:67` / `bg/store.ts:56` tmp+rename → `kit.writeJsonAtomic`；`timer/store.ts:71` / `bg/store.ts:70` 判活 → `kit.pidAlive`（本地副本删除）。`src` 里 `renameSync` / `process.kill(pid,0)` 归零。
- `pi-auto/src/units/session/switch.ts:178` `/auto on` 补 `wakeIdleNow`（与工具分支 :142 同路径），通知分「已叫醒 / 只置位」。用例 +4：`/auto on|off` TUI、回合中只置位、`new|fork` 重排、索引不留 `.tmp`（61→65）。
- `pi-session-integrity/src/owner.mjs:37` 加 `ownerVersionOk`；`readOwner`(:43) 不认的 `v` → `null`，`ownerAlive`(:48) 判死（可接管），`refreshOwner`(:99) 不续命。用例 +2：版本不符可接管、`claim-race-retried-out`（34→36）。

## ③ 验收读数

- `bash .pi/plans/archive-and-design-remediation-20261208/gate.sh --lane code-fix; echo rc=$?` → `SUMMARY pass=13 fail=0 skip=0`，**rc=0**（S 段 4 包测试 72/11/65/36 + 根 typecheck）。
- 阴性控制（改坏→红→还原→绿，均 `--lane code-fix`）：
  1. `notReadOn` 回 `isWrite` → rc=1（`pass=11 fail=2`：A 判据 + wg 测试）→ 还原 rc=0。
  2. kit tmp 回固定 `.tmp` → rc=1（`pass=12 fail=1`，kit 测试）→ 还原 rc=0。
  3. 删 `/auto` 分支的 `wakeIdleNow` 调用 → rc=1（`pass=12 fail=1`，pi-auto 测试）→ 还原 rc=0。
  4. `ownerAlive`/`readOwner` 去版本判据 → rc=1（`pass=12 fail=1`，si 测试）→ 还原 rc=0。
- 每次还原后 `diff -q` 备份与工作树一致再复跑（读数为最后 4 行 `back*.log` = `pass=13 fail=0`）。

## ④ 跨 lane / 风险（待裁定）

1. **两条 A 判据对「注释」假绿**（gate 归 `ci-infra`，我没改）：`A:kit tmp 名带 pid` 的正则命中注释里的 `pid`；`A:/auto on 调 wakeIdleNow` 的 `grep -c ≥2` 由「定义 + 工具分支调用」凑满，删掉命令分支那次仍绿。两处真正的红线靠上面的测试兜（NC2/NC3 已证）。
2. `pi-session-integrity/src/proc.mjs:32` 的 `pidAlive` 仍「读不到 `/proc` 即死」（同一 `EPERM` 缺陷），`ownerAlive` 走的是它而非 `kit.pidAlive` —— 本轮不在验收项内，未动。
3. 若后续要「4 份原子写只剩 kit」：`pi-session-integrity/src/paths.mjs:133-142`、`pi-mailbox/src/contract.mjs:44-63` 未动（mailbox 明令不进 kit）。
4. write-guard README 的「44 条用例」等文案归 `registry-docs`；我给本包 CHANGELOG 写了 71→72。
