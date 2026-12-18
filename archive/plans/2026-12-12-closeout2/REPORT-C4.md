# REPORT C4 —— 分支与工作树归档

仓：`/home/xuqianhui/work/pi-subagents-7db673d4`（detached HEAD）
基线：`origin/main` = `28279088`（`docs: use the updated 0.91 video in the README`）
fork = `git@github.com:xiaquwan1001/pi-subagents.git`（只往这里推了 tag，origin 未动）
日期：2026-12-12

## 0. 结论速览

- 5 个本地分支的改动**要么 patch-id 等同上游、要么代码已在上游 `origin/main` 里**（逐条证据见 §1），全部先打 `archive/*` tag（§2），再删分支。
- 5 个 tag 已推到 fork 并 `ls-remote` 复核；`origin` 上不存在 `refs/tags/archive/*`。
- 工作树清掉 3 个 link worktree（`wt-lane-tree` / `wt-widget-tiers` / `wt-workspace-noise`）+ prune 掉 `/tmp/psub-main-check`。
- **前提更正**：`/home/xuqianhui/work/pi-subagents` **不是 link worktree，而是主工作区**（仓库 `.git` 就在里面），不可能也不应该 `git worktree remove`。它原本检出 `fix/widget-child-follows-resumed-workflow`，经父会话决定（选项 B）先 `checkout -B main origin/main` 再删该分支。
- 最终：`git branch` 只剩 `main`；`git worktree list` 只剩主检出 + 本沙盒 worktree；`git tag -l 'archive/*'` = 5；`git fsck` exit=0，只有 11 个**预存在**的 dangling 对象（§6）。

## 1. 逐分支取证

方法：`git log --oneline origin/main..<branch>`（分支未进 main 的提交）+ `git show <branch> --stat`（改了哪些文件）+ 一条「改动已在 main」的判定（`git cherry` patch-id 或 `git show | git patch-id` 等同，或逐行/符号在 main 中已存在）。

### 1.1 `fix/widget-tier-return` @ `79d879e9` —— patch-id 等同上游 `163e69f0`（#3483）

- `git cherry -v origin/main fix/widget-tier-return` → `- 79d879e9 …`（`-` = 该 patch 已在上游）。
- patch-id 精确相等：`79d879e9` → `fc65a6ac766b69af2e83865b90c514c7959432f7`，`163e69f0` → `fc65a6ac766b69af2e83865b90c514c7959432f7`（同一 patch-id）。
- `163e69f0` 的 `--stat` 与分支逐文件一致（`CHANGELOG.md 1+`、`docs/configuration.md 2`、`src/tui/render.ts +8`、两个测试）；`git merge-base --is-ancestor 163e69f0 origin/main` = YES。
- 测试也对得上：main 里 `test/unit/async-widget-layout.test.ts:190 "re-decides the layout for the runs that remain when runs leave a crowded card"`。

### 1.2 `fix/folded-async-count` @ `174f3191` —— 同一修复由上游 `aaf6f575`（#3416 → #3417）落地，后被 `bdce6e99`（#3486）重构

- `git log --oneline origin/main..fix/folded-async-count` → 仅 `174f3191`；`aaf6f575` 的主题逐字对应：`fix(widget): fold the async card with the counts its header shows (#3416) (#3417)`，且 `merge-base --is-ancestor aaf6f575 origin/main` = YES。
- 语义同一：分支新增 `widgetSummary()` / `widgetSummaryText()`（把折叠行的计数建立在同一份 header 计数上），main 的 `src/tui/render.ts` 里 `widgetSummary` 出现 6 次、`widgetSummaryText` 3 次；上游版另加 `leafStatuses()` 做叶子状态统计（同一意图，实现形态不同）。
- 分支自带的 `WidgetLayoutState` 形参化重构（`resetWidgetLayoutSession(state)` / `widgetSessionMatches(state, …)`）上游未采纳，属于纯签名重构，无独立行为；因此 patch-id 不等（`git cherry` 仍为 `+`）但功能已在。
- 测试对应：main `test/unit/async-widget-layout.test.ts:69 "folds to the count line on a header click or when configured folded, in both layouts"`。
- `bdce6e99` 随后重写了同区域（`src/tui/render.ts 345 +/-`）并把 `docs/observability.md` 一并改动 → 分支 diff 已无剩余价值。

### 1.3 `fix/widget-child-follows-resumed-workflow` @ `fbe0f90c` —— 代码已在上游 `bdce6e99`（#3486）

- `git log --oneline origin/main..fbe0f90c` → 仅 `fbe0f90c`；逐行比对（把分支新增的每一行拿到 `origin/main` 的同名文件里查）：
  `src/runs/shared/async-status-projection.ts` 19/19 行已存在、`src/tui/fleet-status.ts` 13/13 已存在、`test/unit/fleet-status.test.ts` 123/123 已存在、`test/integration/inline-workflow-visibility.test.ts` 22/22 已存在、`test/unit/async-widget-layout.test.ts` 24/24 已存在；只有 `src/tui/render.ts` 的 11 行里 3 行不在（`bdce6e99` 重写后的等价行）。
- 符号级：分支引入的 `workflowChildOwners` / `workflowOwnerRunId` 在 main 中分别出现于 `src/runs/shared/async-status-projection.ts`(1) 与 `src/tui/render.ts`(3+3) / `src/tui/fleet-status.ts`(3/5)；`bdce6e99` 的 `--stat` 含 `async-status-projection.ts +5`、`fleet-status.ts +3` —— 正是这两个出口。
- 测试名与分支不同（上游重写成 `fleet-status.test.ts` 里的 owner 相关用例），故 `git cherry` 为 `+`，但代码与测试内容都已在 main。

### 1.4 `fix/widget-lane-tree` @ `3cb64cc0` —— 代码已在上游 `bdce6e99`（#3486）

- `git log --oneline origin/main..3cb64cc0` → 仅 `3cb64cc0`；该分支的主测试名在 main 原样存在：`test/integration/render-widget.test.ts:1554 "renders one row per workflow lane in the expanded card, with the live child as its detail"`。
- 另两条测试被上游改名后仍在：分支的「multi-stage lane once / severest child state」↔ main `:1585 "keeps a lane with several stages on one row, with the state of its unfinished stage"`；分支的「nested child rows inside a materialized workflow lane」↔ main `:1623 "keeps nested subagent rows under the lane, with or without a child run"`。
- 机制级：分支把 lane 行与 lane 明细拆开（`AsyncLaneProjection` + `formatLaneProjection` / `formatLaneProjectionLines`），main 里 `AsyncLaneProjection` 8 处、`projectAsyncLane` 9 处、`formatLaneProjectionLines`(717) 与 `LaneRowHeader`(693) 均在；`bdce6e99` 的 `render.ts` 345 行改动覆盖了同一区域。
- 分支 310 行 `render.ts` 增量里 128 行逐行不等，但全部落在 `bdce6e99` 重写过的函数体内（改名/换函数边界），无独立未落地行为。

### 1.5 `fix/widget-lane-workspace-noise` @ `8bc1f15b` —— 代码已在上游（先 `aaf6f575`，再由 `bdce6e99` 精化）

- `git log --oneline origin/main..8bc1f15b` → 仅 `8bc1f15b`；分支核心机制 `workspaceIsSessionDir` 在 main `src/tui/render.ts` 出现 5 次（`projectAsyncLane` 返回值 645 行、`formatLaneProjectionDetails` 709-711 行、progressive 行 3055 行），与分支改动点一一对应。
- 分支用 `process.cwd()` 比较，上游 `bdce6e99` 改成用 `sessionCwd`（`sessionCwd` 在 main 的 `render.ts` 出现 41 次，分支版为 0）——同一行为、更正确的输入；这正是「分支被后续提交覆盖」的形态。
- 测试：分支的 `"omits a lane's workspace when it is the session's own directory"` 在 main `test/integration/render-widget.test.ts:442` 原样存在，并新增了 `:536 "keeps a lane's workspace when it is Pi's launch directory but not the session's"`、`:2021 "…(session directory (#3434))"`、`:462 "keeps a long session directory out of the lane row"`。

### 1.6 上游三个判定提交均已在 main

`git merge-base --is-ancestor`：`163e69f0` YES（#3483）、`aaf6f575` YES（#3417）、`bdce6e99` YES（#3486）。

## 2. 归档 tag（指向各自旧 tip）

`git tag -l 'archive/*' --format='%(refname:short) %(objectname:short)'`（annotated tag 对象 / `^{commit}`）：

| tag | tag 对象 | 指向 commit | 归档的原分支 |
|---|---|---|---|
| `archive/folded-async-count` | `ad6ec8ec` | `174f3191` | `fix/folded-async-count` |
| `archive/widget-child-follows-resumed-workflow` | `9a16e497` | `fbe0f90c` | `fix/widget-child-follows-resumed-workflow` |
| `archive/widget-lane-tree` | `08dd22f0` | `3cb64cc0` | `fix/widget-lane-tree` |
| `archive/widget-lane-workspace-noise` | `a977b081` | `8bc1f15b` | `fix/widget-lane-workspace-noise` |
| `archive/widget-tier-return` | `4333c769` | `79d879e9` | `fix/widget-tier-return` |

每个都可 `git show --stat <tag>` 取证（内容即 §1 各小节贴的 `--stat`）。

推送（只推 fork）：

```
git push fork refs/tags/archive/{folded-async-count,widget-child-follows-resumed-workflow,widget-lane-tree,widget-lane-workspace-noise,widget-tier-return}
 →  * [new tag] ×5（无 force，无 --force）
git ls-remote --tags fork 'refs/tags/archive/*'   → 5 个 tag 对象哈希与本地一致
git ls-remote --tags origin 'refs/tags/archive/*' → 空（origin 上确实没有）
```

## 3. 删本地分支

顺序：先 tag 到位（本地 + fork 双查）再删。

```
git branch -D fix/folded-async-count fix/widget-lane-tree fix/widget-lane-workspace-noise fix/widget-tier-return
 → 已删除（原为 174f3191 / 3cb64cc0 / 8bc1f15b / 79d879e9）
```

`fix/widget-child-follows-resumed-workflow` 第一次删除被拒（被主检出占用），见 §4/§5。

## 4. 工作树清理

先取证再动（每个都跑了 `git status --short` 与 `git diff --stat` / `git diff --cached --stat`）：

| 路径 | 删除前状态 | 处置 |
|---|---|---|
| `/home/xuqianhui/work/pi-subagents` | **主工作区**（含 `.git`）；tracked/staged 全干净，只有 `!! node_modules/`（ignored） | 不能 `worktree remove`（见 §5）；改为 `checkout -B main origin/main` |
| `/home/xuqianhui/work/wt-lane-tree` | tracked/staged 干净；唯一未跟踪项是 `node_modules` —— **是指向 `/home/xuqianhui/work/pi-subagents/node_modules` 的符号链接**（`git check-ignore` 判定「位于符号链接之后」，`.gitignore` 的 `node_modules/` 带斜杠不匹配符号链接，所以显示 `??`） | `git worktree remove --force`（无源码/无 staged，删的只是链接本身，不触及目标目录） |
| `/home/xuqianhui/work/wt-widget-tiers` | 完全干净 | `git worktree remove` |
| `/home/xuqianhui/work/wt-workspace-noise` | 同 `wt-lane-tree`：仅 `node_modules` 符号链接指向同一目标 | `git worktree remove --force` |
| `/tmp/psub-main-check` | 目录已不存在（`prunable`） | `git worktree prune --verbose` → `删除 worktrees/psub-main-check：gitdir 文件指向一个不存在的位置` |

未提交源码改动：**0**。两个 `--force` 只针对 untracked 的 `node_modules` 符号链接，已逐条核对无 tracked/staged 差异。

## 5. 前提更正：`/home/xuqianhui/work/pi-subagents` 是主工作区

- `git -C /home/xuqianhui/work/pi-subagents/.git` 存在（common dir）；本沙盒的 gitdir 是 `…/pi-subagents/.git/worktrees/pi-subagents-7db673d4` → 本沙盒是主检出的 **link worktree**。
- `git worktree remove /home/xuqianhui/work/pi-subagents` → `fatal: 是一个主工作区`；强删会连仓库 `.git` 和我自己的 gitdir 一起删掉。所以「清这个目录」在原任务里是不可执行项，已停手并请示。
- 父会话选择 B：`git -C /home/xuqianhui/work/pi-subagents checkout -B main origin/main`。

执行前置检查（两项都符合才继续）：

```
git -C …/pi-subagents status --short                          → 空（仅 ignored: !! node_modules/）
git -C …/pi-subagents merge-base --is-ancestor 84735ce7 origin/main → FF-OK
git -C …/pi-subagents log --oneline origin/main..main          → 空（本地 main 无独有提交）
git -C …/pi-subagents rev-list --count main..origin/main       → 43
```

### 主检出 checkout 前后对照（会影响到任何从这里跑脚本的人）

| | 主检出 HEAD（`/home/xuqianhui/work/pi-subagents`） | 本地 `main` 引用 |
|---|---|---|
| 改前 | `fbe0f90c` = `fbe0f90c417d9f01fc8806d63799e41248f15059`，检出 `fix/widget-child-follows-resumed-workflow` | `84735ce7dda0bcd0e720d45bcef6320b4bff3454`（落后 `origin/main` 43 个提交，无独有提交） |
| 改后 | `28279088` = `282790881c5199888859893cd205b90d9abffe03`，检出 `main`（跟踪 `origin/main`） | `282790881c5199888859893cd205b90d9abffe03`（= `origin/main`） |

`checkout -B main origin/main` 输出：`切换并重置分支 'main'` / `分支 'main' 设置为跟踪 'origin/main'` / `您的分支与上游分支 'origin/main' 一致。`；改后 `status --short --ignored=traditional` 仍只有 `!! node_modules/`（工作树干净，无本地改动被丢弃）。

随后（tag 已在本地与 fork 双确认）删除该分支：

```
git -C …/pi-subagents branch -D fix/widget-child-follows-resumed-workflow → 已删除（原为 fbe0f90c）
```

## 6. 收尾读数

### BEFORE（本 lane 动手前）

```
### git branch
* （头指针在 origin/main 分离）
  fix/folded-async-count
+ fix/widget-child-follows-resumed-workflow
+ fix/widget-lane-tree
+ fix/widget-lane-workspace-noise
+ fix/widget-tier-return
+ main

### git worktree list
/home/xuqianhui/work/pi-subagents          fbe0f90c [fix/widget-child-follows-resumed-workflow]
/home/xuqianhui/work/pi-subagents-7db673d4 28279088 (detached HEAD)
/home/xuqianhui/work/wt-lane-tree          3cb64cc0 [fix/widget-lane-tree]
/home/xuqianhui/work/wt-widget-tiers       79d879e9 [fix/widget-tier-return]
/home/xuqianhui/work/wt-workspace-noise    8bc1f15b [fix/widget-lane-workspace-noise]
/tmp/psub-main-check                       84735ce7 [main] prunable

### git tag -l archive/*
(empty)
```

### AFTER

```
$ git -C …/pi-subagents branch
* main

$ git worktree list
/home/xuqianhui/work/pi-subagents          28279088 [main]
/home/xuqianhui/work/pi-subagents-7db673d4 28279088 (detached HEAD)

$ git tag -l 'archive/*' | wc -l
5

$ git fsck --no-progress ; echo exit=$?
悬空 commit 701c6888 …（共 10 个 dangling commit + 1 个 dangling tree）
exit=0
```

`git worktree list` 除主检出外只剩本 lane 的沙盒 worktree（`pi-subagents-7db673d4`，detached，就是执行本 lane 的目录）；`wt-*` 与 `/tmp/psub-main-check` 全部消失。

### fsck 明细（11 个 dangling，均为预存在，非本次产生）

- 组成：10 × dangling commit + 1 × dangling tree（中间一行空白是 `dangling tag` 分类为空）。
- 全部是历史 WIP/stash 快照，日期 `2026-12-01 … 2026-12-11`，如 `701c6888 WIP on fix/widget-tier-return`、`fbbbce68 WIP on fix/folded-async-count`、`72163d50 fix(widget): drop a lane's workspace when it is the session directory`（12-05 的早期版本），与本次删分支无关（本次删除的 tip 已由 tag 覆盖，所以不可能变成 dangling）。
- 复核：5 个归档 tip（`174f3191`/`fbe0f90c`/`3cb64cc0`/`8bc1f15b`/`79d879e9`）在 `git fsck` 输出里**均不出现** → 没有被本次操作弄丢。
- 无 `error:` / `warning:` / `missing` 输出，exit=0。

## 7. 残余 / 提醒

1. **主检出被改写**：`/home/xuqianhui/work/pi-subagents` 从 `fbe0f90c`（`fix/widget-child-follows-resumed-workflow`）换到 `main` = `28279088`。任何依赖该目录处于旧分支的脚本/会话需要知道这一点（尤其 `node_modules` 是各 worktree 共用的符号链接目标，仍在原位未动）。
2. 11 个 dangling 对象未清理（`git gc` 会回收）。判断为历史遗留、与 closeout 无关，未做 `gc --prune=now`（不在任务范围，且删对象不可逆）。
3. `origin` 上仍未推送 `archive/*`（按约束只推 fork）；若上游关闭后想让 tag 与 fork 同步，需另行决定。
4. 两个 `worktree remove --force` 的理由仅限 untracked 的 `node_modules` 符号链接，已在 §4 逐条留证；无源码/无 staged 改动被丢弃。
5. 本 lane **未产生任何 commit**（无代码改动）；所有动作都是 ref/worktree 层面的。
