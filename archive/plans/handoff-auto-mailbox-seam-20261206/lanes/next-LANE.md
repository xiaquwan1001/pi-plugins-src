# next-L1：5 条已知残留处置

**VERDICT: DONE** — A–E 全落地；五条 gate 全绿（`--lane all` PASS=22 FAIL=0）；未 commit/push、无版本 bump、`git diff --cached` 0 条。（脏文件 21 tracked + 3 new，全在 pi-auto / pi-agent-handoff / pi-mailbox + 本批 `.pi/plans/`。）

- **A（跨午夜竞态）** 改在 `pi-auto/test/lib.test.sh`：夜间 marker（`night_marker`）、`.trim-` marker（`trim_day`）、retired 指纹段三处 `date +%F` 一律「先取一次存变量、后续都用它」；全文再扫 `date +%H:%M/%F/%s` 已无「同一断言取两次」。验证：连跑 5 次 rc=0（1962/2026/2078/2095/2149 ms，末行均 `lib.sh gate: OK`）。判据不变（只改取值方式）。
- **B（tick 期逐件 spawn）** 改在 `pi-auto/lib.sh`：新增 `pi_ere_quote()` + `pi_renew_candidates()`——一个 `grep -l -zE` 进程/一次遍历挑「含本目录且 `"phase":"renew"`」（两种键序都收；平台不认 `-z` 时退回全量）；`pi_renew_pending` / `pi_renew_mark` / `pi_renew_stall_nudge` 改成「先粗筛再逐候选 jq」。验证（31 个 session 文件、2 个候选，PATH shim 数进程）：pending jq 13→8 / grep 33→3，mark jq 36→7 / grep 2→3，stall jq 7→7 / grep 27→3；同批状态文件新旧 lib **差分对拍逐字相同**（紧凑+缩进 JSON、键序反了、前缀同名目录、非今日、boot=false、已注入、坏 JSON）；`lib.test.sh` 与 C17 绿。判据仍是 `pi_renew_match`，粗筛只是超集过滤 ⇒ **不变**。
- **C（跨 swap 去抖）** 改在 `pi-agent-handoff/extensions/pi-agent-handoff.ts`：`<agentDir>/state/agent-handoff/last-handoff.json`（`{at,fromPid,sessionId}`）落盘（写失败不影响交接），`session_start` 读回作初值，tool 与 `/handoff-new` 都比「内存与磁盘的最新者」，取消/失败回滚也回写磁盘；`test/harness.mjs` 加 `writeLastHandoff()`；3 条新用例（now ⇒ 双通道拒；now-16s ⇒ 双通道放行；成功交棒后文件存在且 `at` 可解析、`fromPid`/`sessionId` 正确）。验证：`node --test 'test/*.test.mjs'` 39/39（`handoff.test.mjs` 单文件 33/33）；阴性控制（闸改回只看内存）⇒ 用例 (a) 红。判据口径不变（15 s），只是跨实例生效。
- **D（换会话丢件 requeue 窗口）** 改在 `pi-mailbox/index.ts`：新增导出 `isHandoffFromBeforeReplacement()`；`drainInbox()` 在过期闸之后按 `ts < replacedAt` 扣 `.stale` + `dropped.log`（`stale-after-session-replacement`）并在同一次 drain 跳过；`session_start` 且 `reason∈{new,fork}` 置 `state.replacedAt`。`contract.md` §2.7 补「按 ts 与 replacedAt 判，与文件名无关」。验证：`node --test 'test/*.test.mjs'` 40/40（requeue 时序被扣、同序 timer 照投、无换会话照投、纯函数 4 断言）；阴性控制（守卫恒 false）⇒ 2 例红。判据是**新增内容级维度**，原文件名口径保留。
- **E（stall 用活动时间）** 改在 `pi-auto/extensions/pi-auto.ts`：`pi.on("tool_execution_start", …) → rt.touch(ctx)`（默认空 patch，只刷 `updatedAt`）；`lib.sh` 的 `PI_AUTO_RENEW_STALL_MIN` 注释改「判据是最后一次活动写盘（含工具开始）距今」并保留「长命令可忽略」。验证：新用例 boot→turnEnd→`tool_execution_start`，`updatedAt` 严格变新且 `keepAlive/rounds/phase/handoffStage` 不变；阴性控制（删钩子）⇒ 该例红；`pi-auto` 整套 75/75。判据数值不变，输入从「纯写盘」扩成「活动写盘」。
- **越界授权（supervisor 裁定 1）**：`pi-auto/test/parity.test.mjs` 的 `REGISTERED.events` 只加 `"tool_execution_start"` 一项（旁边注明 2026-12-06 为 stall 判据有意新增）；单跑 `node --test 'pi-auto/test/parity.test.mjs'` rc=0，`S-auto-unit` rc=0。

| gate 命令 | rc | 关键行（逐字） |
|---|---|---|
| `gate.sh --lane auto` | 0 | `== lane=auto  PASS=8 FAIL=0 SKIP=0 ==`（S-auto-unit / S-auto-shell / S-auto-pack 全 PASS） |
| `gate.sh --lane handoff` | 0 | `== lane=handoff  PASS=8 FAIL=0 SKIP=0 ==`（S-handoff-patch rc=0） |
| `gate.sh --lane mailbox` | 0 | `== lane=mailbox  PASS=7 FAIL=0 SKIP=0 ==`；`SUMMARY pass=17 fail=0` |
| `gate.sh --lane seam` | 0 | `== lane=seam  PASS=6 FAIL=0 SKIP=0 ==` |
| `gate.sh --lane all` | 0 | `== lane=all  PASS=22 FAIL=0 SKIP=0 ==`；`A1a dirty=24`、`A1b 只本 lane`、`A2 no-version-bump` |

未处置（理由）：`pi_cleanup()` 仍逐件 jq（每天一次、非 tick 路径，本批范围外）；C 的命令通道仍无 `usedThisRun`（上一批已判为范围外）；D 的 requeue 件要等下一次 drain（4 s POLL 或 session_start）才扣，未加定向重扫；A 剩余窗口在「lib 自己取一次日期 vs 测试取一次」之间，不改进 lib 无法消除。
