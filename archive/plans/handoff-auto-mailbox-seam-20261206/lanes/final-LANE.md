# final-L3（只读复核，独立重跑；非产出方）— handoff × pi-auto × mailbox

VERDICT: **APPROVE-WITH-NITS**（P1=0 / P2=1 / P3=2）

## 1. 全量 gate 自跑（22:20–22:27；日志 /tmp/seam-gate-*.log、/tmp/final-gate-lanes.log）

| 命令 | rc | 关键行（逐字） |
|---|---|---|
| `gate.sh --lane all` | 0 | `== lane=all  PASS=22 FAIL=0 SKIP=0 ==`（A1a dirty=22、S-auto-unit/shell/pack、S-handoff-unit/patch rc=0/pack、S-mailbox-unit/contract/pack 全 PASS） |
| `gate.sh --lane auto` | 0 | `== lane=auto  PASS=8 FAIL=0 SKIP=0 ==`（A1b=INFO 兄弟 lane 12 文件，按裁定不算 FAIL） |
| `gate.sh --lane handoff` | 0 | `== lane=handoff  PASS=8 FAIL=0 SKIP=0 ==`（A1b=INFO 16 文件） |
| `gate.sh --lane mailbox` | 0 | `== lane=mailbox  PASS=7 FAIL=0 SKIP=0 ==`（A1b=INFO 14 文件） |
| `gate.sh --lane seam` | 0 | `== lane=seam  PASS=6 FAIL=0 SKIP=0 ==` |
| `node pi-mailbox/bin/contract-check.mjs` | 0 | `SUMMARY pass=17 fail=0`（C14 命令名同源 / C15 32769 字节被拒 / C16 回灌字段仍在 / C17 stall+dead 双命中且 sync 调用点在） |
| `bash pi-auto/test/lib.test.sh`（另跑两次） | 1 → 0 → 0 | 首次红 `FAIL: recurring 前缀应用「每天 HH:MM」`，后两次 `lib.sh gate: OK`；原因见 N-3（时分跨分钟竞态），非本批代码 |

## 2. 逐条 closure（8 条；台账写 P3=6，实际 review-LANE.md 只有 3 P2 + 5 P3）

| # | verdict | 证据 |
|---|---|---|
| P2-1 daemon 键 | **PARTIAL** | `paths.ts:45-54` 三键入 `AutoState`；`runtime.ts:483-486` `touch()` 写盘前 merge（内存真值优先，不回退）——都对；但 `src/session/idle.ts:34,43,53,89,112` 五处 `writeState(rt.state)` **绕过 merge**，临时副本实测可抹掉标记（见 §3-新增 probe） |
| P2-2 回灌新鲜度闸 | **CLOSED** | `runtime.ts:75` `REHYDRATE_MAX_AGE_MS=10min`，`:442-446` 同 pid+同 cwd+`updatedAt` 新鲜才回灌；`updatedAt` 缺失/非 ISO → `Date.parse`=NaN → 不回灌（保守），未来时间（负 age）放行（只可能来自时钟跳变，无风险）；测试 `pi-auto.test.mjs:1553-1613` 陈旧 2h→resumed:false、新鲜对照→回灌。黏性见 N-2 |
| P2-3 keepAlive 口径 | **CLOSED** | `runtime.ts:437-440` 注释 + `pi-auto/README.md:239-240` + `CHANGELOG.md` Unreleased 首条末句，三处同口径（真 off 删状态文件 ⇒ `initialKeepAlive()` 重算） |
| P3-1 `.json.delivering` 扣件 | **CLOSED** | `pi-mailbox/index.ts:223` 同时筛 `*.json`/`*.json.delivering`，`:238` 统一改名 `x.json.stale`，`:246-253` 日志记原文件名；requeue 只认 `endsWith(".json.delivering")`（`:414-417`）⇒ 改名后不会再放回重投；`.stale` 进同一保留期清理（`:424`）；专测 `test/session-replacement.test.mjs:62-74` |
| P3-2 stall 文案/注释 | **CLOSED** | `lib.sh:33-35` 注释写明「长命令/大构建会误判」+`=0` 关法；nudge 文案含「>10 分钟长命令/大构建可忽略本条」与 `auto_switch off` 兜底（`lib.sh:256`） |
| P3-3 失败退避 | **CLOSED** | `lib.sh:193-197` failAt 距今 < STALL_MIN 不重试；`:259-263` 失败写 `renewNudgeFailAt` 且不写 `renewNudgeAt`；`lib.test.sh:355-380` 断言首次失败留 1 条 ALERT、紧接着一次告警数不增（我已重跑，绿） |
| P3-4 grep 粗筛 | **CLOSED** | `lib.sh:220,252` `grep -Fq -- "$dir" "$f" \|\| continue`，判据仍全由 `pi_renew_match` 决定（超集筛，不改判据）；回归证据 = lib.test.sh stall/dead 全绿 + C17 双命中 |
| P3-5 CHANGELOG 三包口径 | **CLOSED** | 三包均为顶部新增 `## Unreleased`（`git diff` 只有 `+` 行），`0.11.6`/`0.2.1`/`0.5.0` 已发布段一字未动；`pi-auto/package.json` 仍 0.11.6（A2 PASS，无 version 行改动） |

## 3. 判据自证（都在 `/tmp/l3copy`（rsync 工作树副本 + node_modules 软链）里改，仓内 0 改动）

1. 删 `touch()` 的 merge（`runtime.ts` `const disk = readState(...)` 及三行 `if (!state.renew…`）：`✖ daemon 写的「已递过」标记不被扩展写盘抹掉`，`AssertionError: renewNudgeAt 丢了 ⇒ … actual: undefined, expected: '2026-12-06T14:24:56.348Z'`；还原后 `tests 62 / pass 62 / fail 0`。
2. 删新鲜度闸（`runtime.ts:444-445` 两行）：`✖ 换会话回灌有新鲜度闸…`，`AssertionError: 陈旧状态的当天交棒次数不许灌进新会话 actual: 3 expected: undefined`；还原后 62/62 绿。
3. 额外 probe（临时副本追加用例，仓内未加）：boot→`auto_switch on`→settle→手写 `renewNudgeAt` 到状态文件→等 1s idle 定时器 → `actual: undefined` ⇒ 证实 N-1 的 bypass 真实可达（`idle.ts:89` fireIdle 写盘）。

## 4. 越界与发布面

`git status --porcelain` 22 条逐条归 lane：auto 9（含 `pi-auto/pi-auto` sync 调用点）/ handoff 5 / mailbox 5 / seam 2（`bin/contract-check.mjs`、未跟踪 `test/handoff-seam.test.mjs`）/ 未跟踪 `pi-mailbox/test/session-replacement.test.mjs`（L1-fix）+ `.pi/plans/…`（L0 工单）——**无越界**：`git diff -U0 -- '*/package.json'` 输出 0 行、无其它包改动、19 改 +2 新文件抽样通读无夹带；测试全走 `mkdtemp`/`HOME=$TMP/home`（`lib.test.sh:8,10`）、`PI_CODING_AGENT_DIR=mkdtemp`，未写 `~/.pi/agent/settings.json`/真实 `state/`、`mailbox/`（那两处 mtime 变动来自常驻 `pi-auto.service`，`ExecStart=…/pi-plugins/pi-auto/pi-auto-daemon`，与本批测试无关——注意它现在跑的就是这份未提交 `lib.sh`）。

## 5. 新发现

| 级 | file:line | 问题 | 建议 |
|---|---|---|---|
| P2 | `pi-auto/src/session/idle.ts:34,43,53,89,112` | P2-1 只修了 `touch()`：idle 五处 `writeState(rt.state)` 整份重写仍会抹掉 daemon 的 `renewNudgeAt`/`renewNudgeFailAt`（probe 已复现）。daemon 写标记后、下一次 touch 前若有 idle 定时器到点，就退化成「每 ≥10min 再递一次」+ 退避被抹 | 把 `runtime.ts:483-486` 抽成 `mergeDaemonMarks()`（或让 `writeState` 在 `pid===process.pid` 时自并），idle 五个写盘点统一走它；补一条「idle 到点后标记仍在」用例 |
| P3 | `pi-auto/src/session/runtime.ts:445` | 10min 闸会误杀**真实** `/new`：闲置 >10min 再 `/new`（期间无 turn_end、idle 当天 3 次已用尽 ⇒ 无写盘）时 `resumed:false`，renewCount/idleNudges/handoffStage/lastHandoffAt 又归零（P1-1 症状在人工路径复现）；CHANGELOG 只解释了 pid 复用，没提这一支 | 放宽到 1h，或另用「boot/handoff 标记」区分；至少 CHANGELOG 补一句「闲置超过窗口再 `/new` 不回灌」 |
| P3 | `pi-auto/test/lib.test.sh:179,182` | 时分跨分钟竞态：两次独立 `date +%H:%M` 比对 ⇒ 跨分钟边界偶发 `FAIL: recurring 前缀应用「每天 HH:MM」`（我首次 rc=1、紧接着两次 rc=0），使 `--lane all` 非确定 | 先 `hm="$(date +%H:%M)"` 再两处复用 |
