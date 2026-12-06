# 第二轮：上游 pi-subagents 持久化 + pi-orch-lab 归属核查（2026-12-05）

## 一、上游 pi-subagents：/tmp → 持久目录

### 事实（改前）

| 路径 | 性质 | 大小 |
|---|---|---|
| `/tmp/pi-subagents-up` | 真 fork clone：origin=nicobailon/pi-subagents，fork=xiaquwan1001；本地 `fix/folded-async-count`（9a95fd9，领先 origin/main 1 个 commit），已推 fork | 256M（含 node_modules） |
| `/tmp/psa-upstream` | 纯上游 clone（main=bee7e4b），无本地提交 / 无 stash / 无未跟踪 | 250M |
| `/tmp/psub-pristine` | npm `pi-subagents@0.90.0` 解包基线（用于 diff 本地 bundle 补丁），非 git | 13M |
| `/tmp/pi-subagents-session-switch-pr.{md,diff}` | 已合并 PR #3383 的说明与 format-patch（422 行） | 36K |

上游 PR 现状（`gh pr list -R nicobailon/pi-subagents --author xiaquwan1001`）：
#3417 OPEN `fix/folded-async-count`、#3434 OPEN `fix/widget-lane-workspace-noise`、
#3436 OPEN `fix/widget-lane-tree`、#3383 MERGED `feat/session-switch-policy`。

### 处置

| 动作 | 结果 |
|---|---|
| 迁入持久目录 | `/tmp/pi-subagents-up` → `~/work/pi-subagents`（与 `~/work/pi-upstream` 同级） |
| 迁入基线 | `/tmp/psub-pristine` → `~/work/pi-subagents-pristine-0.90.0` |
| 迁入 PR 留档 | `~/work/pi-subagents-notes/`（session-switch #3383 的 md + diff，md 里的路径已改写） |
| 删除 | `/tmp/psa-upstream`（纯上游 clone，410MB/250MB 冗余；fork clone 的 origin 就是上游，随时可重取） |
| 补齐分支 | 在 `~/work/pi-subagents` 建 3 条 PR 本地分支并跟踪 fork：`fix/folded-async-count`（=9a95fd9 与 fork 一致）、`fix/widget-lane-tree`（90e1f79）、`fix/widget-lane-workspace-noise`（3ab2efa） |
| 引用同步 | `registry.tsv` 注释块、`~/.pi/agent/patches/patch-pi-subagents-widget-lanes.sh` 头注（补丁 ↔ PR 对应关系） |

顺带：`/tmp/pi-mailbox-index.bak.ts`（235 行旧稿，与仓里唯一 commit 的 283 行不同、git 历史无匹配）搬
`~/pi-plugins/archive/pi-mailbox-index.bak-20261204.ts`，并登记进 `archive/README.md`。

验证：`rg -l '"cwd":"/tmp/(pi-subagents-up|psa-upstream)' ~/.pi/agent/sessions` 零命中；活动进程 cwd 零命中 ⇒ 没有会话/进程指着老路径。

## 二、pi-orch-lab 是否被 pi-auto 吸收 —— 结论：没有

| 证据 | 读数 |
|---|---|
| `pi-agents-cron.timer` | **enabled**，每 5 分钟触发，最近一次 2026-12-05 13:44:44（`run-due` 退出 0） |
| 该服务 ExecStart | `%h/pi-orch-lab/.pi/npm/node_modules/.bin/agents-cron run-due --all` ⇒ 仍由 pi-orch-lab 里的 agents-cron 驱动 |
| `~/.agents/cron/tasks.json` | 3 个任务、projectDir 全是 `~/pi-orch-lab`；enabled 仅 `lab-noop`（30 次成功，读 NEXT.md 输出 NOOP），`lab-loop`/`lab-1m` 已 disabled |
| `~/.pi/agent/state/auto/plan.json`（pi-auto 真源） | 4 个项目：y700-elden / lobcorp-remake-rs / pi-plugins / limbus-auto，**没有 pi-orch-lab**；`schedules: []` |
| 语义差异 | pi-auto 的 schedules 只有 `once` / 每天固定时刻 `recurring`；agents-cron 是 `interval`（每 N 分钟）+ 隔离 Task Session |

⇒ 两者并存、互不接管：pi-auto 管「按项目拉常驻会话」，agents-cron 管「间隔型任务」。pi-orch-lab 仍是 agents-cron 的活跃评估舱
（唯一有效任务只是 noop 心跳），没有任何 pi-auto 条目接管它。

如果要收口这个评估舱，需要动的三处（未执行，等确认）：`systemctl --user disable --now pi-agents-cron.timer`、
清 `~/.agents/cron/tasks.json` 的 3 条任务、`pi-orch-lab` 连同 `.agents/cron` 归档。
