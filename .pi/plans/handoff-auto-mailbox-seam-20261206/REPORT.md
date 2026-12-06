# REPORT: handoff × pi-auto × mailbox 衔接整改 — 2026-12-06

VERDICT（终验，非产出方）：**APPROVE-WITH-NITS** — 3 条全 CLOSED，判据自证真红过，仅剩 1 条 report-only P3。

## 数字（都可指回一条命令）

| 项 | 值 | 命令 |
|---|---|---|
| 全量 gate | `--lane all` **rc=0 / PASS=22 FAIL=0 SKIP=0** | `bash .pi/plans/handoff-auto-mailbox-seam-20261206/gate.sh --lane all` |
| 跨仓契约 | `SUMMARY pass=17 fail=0`（C1–C13 原 13 条 + C14–C17 新增） | `node pi-mailbox/bin/contract-check.mjs` |
| pi-auto 单测 / shell | 74/74 · lib.test.sh 连跑 3 次 rc=0 | `node --test 'pi-auto/test/*.test.mjs'` · `bash pi-auto/test/lib.test.sh` |
| pi-agent-handoff | 40/40 · patch --check rc=0 | `node --test 'pi-agent-handoff/test/*.test.mjs'` |
| pi-mailbox | 35/35（含新 e2e + 换会话丢件） | `node --test 'pi-mailbox/test/*.test.mjs'` |
| 改动面 | 20 tracked + 3 new，**+1147 / −45**；pi-auto 589 / handoff 212 / mailbox 346 | `git diff --stat` |
| 越界 / 发版面 | 0 —— 无其它包、无 `package.json` version、未动 `~/.pi/agent` 真实 state/settings | `git status --porcelain`、`git diff -U0 -- '*/package.json'` |

## 修了什么（原审计 3 P1 + 3 P2）

| id | 现象 | 修法 | 证据 |
|---|---|---|---|
| P1-1 | 每次 `/new`（含交接）把会话状态写回默认值：`renewDone` 累计 / `renewCount` 上限 / 15s 去抖 / 10min 冷却 / idle 日预算 全失效 | `session_start` 先 `rt.rehydrate(ctx, readState(pid))` 再 touch；**进程身份闸**（`procStart` = `/proc/self/stat` 第 22 字段）挡 pid 复用误灌，老状态无该字段时回落 10min 时间闸 | `runtime.ts:441+`、`pi-auto.test.mjs` 换会话/新鲜度/procStart 三类用例 |
| P1-2 | 交接被拒/被取消时 pi-auto 认为成功（计时器已撤、信箱已扣、idle 已撤），daemon 兜底只认「pid 已死」⇒ 静默停滞 | `pi_renew_match` 第二支 `stall`：pid 活着但 `updatedAt` 停住 ≥ `PI_AUTO_RENEW_STALL_MIN`（默认 10）⇒ `pi_renew_stall_nudge()` 经 mailbox 递一条「交接没发生，重试或 off」，`renewNudgeAt` 只做一次、`renewNudgeFailAt` 失败退避 | `lib.sh:162-250`、`pi-auto/pi-auto` sync 调用点、C17 机检 |
| P1-3 | 无人值守前置门只认 `PI_AUTO_HANDOFF=auto`；`auto_switch handoff` 同样无人值守却不查 pi-subagents patch ⇒ 升级后卡死在没有超时的 TUI select | `unattended() = inAutoMode() \|\| isBootSession()`（boot env 与 pi-auto 同源）驱动门；tool/command/session_start 三处文案统一 | `pi-agent-handoff.ts`、4 个 boot 标记正反例测试 |
| P2-4 | 换会话后新会话被投进上一轮的 `kind:"handoff"` 提醒（信箱按 pid 分箱、swap 不变 pid）⇒ 诱发第二次交接 | `dropStaleHandoffs()`：`reason∈{new,fork}` 时只扣 `from=pi-auto && kind=handoff`（含 `.json.delivering`），改 `.stale` + dropped.log；`timer/bg/idle/null` 与非 pi-auto 来源一律不动 | `pi-mailbox/index.ts:222`、7 例测试 |
| P2-5 | brief 契约两条通道不一致（tool 有 40 字下限/32 KiB 上限/15s 去抖；命令通道只查非空+tui） | 命令通道补 32 KiB 拒 + 15s 去抖，`replay = Boolean(pending) && !typed` 只豁免 tool 自己的裸派发 ⇒ 双派只换一次；命令名/上限由 C14/C15 机检同源 | `pi-agent-handoff.ts:333-370`、C14/C15 |
| P2-6 | `LOOP_HINT` 声称「上一会话排的续轮随它死」，实际盘上计时器同 pid 存活并叫醒新会话 | 文案改为「盘上计时器/后台命令存活，前台命令与子代理绑定随上一会话结束」 | `LOOP_HINT` |

顺带（复核发现的两处真缺口，都修了）：`idle.ts` 5 处 `writeState` 曾绕过 daemon 键合并（现统一走 `Runtime.saveState`，静态断言「只剩一处 writeState」）；`lib.test.sh` 分钟边界竞态。

## 新增/改动的验收面

- `.pi/plans/handoff-auto-mailbox-seam-20261206/`：`PLAN.md`（lane 表 + 逐条验收 + 裁定记录）、`gate.sh`（5 lane、三态、A/T/S 分层）、`lanes/{auto,handoff,mailbox,seam,fix,fix2,review,final,final2}-LANE.md`
- `contract-check.mjs` C14–C17：命令名同源 / brief 上限同源 + 行为拒绝 / pi-auto 回灌不变量 / 交棒 stall 支可触发
- `pi-mailbox/test/handoff-seam.test.mjs`：两个扩展同 host，`auto_switch handoff → settled → /handoff-new` 断言 `newSession` **恰好 1 次**

## 已知残留（都不阻塞，已记）

- `lib.test.sh:284,290,437` 同类「两次 `date +%F`」跨午夜窗口 —— 仅午夜跑会红（report-only，未修）。
- `pi_renew_stall_nudge` 每秒判据仍对每个 session 文件做一次 `grep` 粗筛（已从 jq 降级为 grep），5 项目 × ~30 文件 ≈ 每 tick 一次读目录。
- 命令通道只补两条闸、未加 `usedThisRun`：>15 s 的第二次派发仍可能再换一次（复核认可为工单范围外）。
- `.delivering` 的扣件依赖改名竞态窗口（4 s POLL）；极端情况下仍可能投一次（概率与 P2-4 原状不可同日而语）。

## 人工门（本批一律没做）

1. `git add` + commit（建议按包拆 3 个提交：`fix(pi-auto): 会话状态跨换会话回灌 + 交棒停滞兜底`、`fix(pi-agent-handoff): 无人值守门与 /handoff-new 命令通道同闸`、`feat(pi-mailbox): 换会话扣旧交接件 + C14–C17 契约机检`）
2. 版本 bump + `npm publish`（三个包：pi-auto 0.11.6→0.11.7、pi-agent-handoff 0.2.1→0.2.2、pi-mailbox 0.5.0→0.5.1，CHANGELOG 里本批都在 `## Unreleased` 段）
3. push（未登录图形会话禁 HTTPS 远端，走 SSH）
