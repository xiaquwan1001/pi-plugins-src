# 第三轮：issue 草稿评估 + pi-orch-lab 并入 pi-auto（2026-12-05）

## 一、issue 草稿：全部已发，无新增可发

| 草稿（/tmp） | 目标 | 实际状态 |
|---|---|---|
| `issue-review-dispatch.md` | nicobailon/pi-subagents #3433 | **已发**（open，2026-12-04） |
| `issue-3433-comment.md` | #3433 评论 | **已发**（2026-12-04 10:25Z） |
| `issue2.md` | pi-subagents #3435 | **已发**（open） |
| `pr-body.md` | PR #3434 | **已发**（open） |
| `pr2-body.md` | PR #3436 | **已发**（open） |
| `pi-issue-body.md` + `pi-issue-comment.md` | earendil-works/pi **#12638** | **已发** 2026-11-28，10 秒内被「新贡献者自动关闭」门关掉（`not_planned`），7 天无维护者动作/无 `lgtmi`/`lgtm` |
| `issue.md` | Mobian salsa qcom-linux `linux-rebase` | 属别的项目，仓外 |

### #12638 评估（OSC 8：markdown codespan / fenced 代码块里的 URL 没有 hyperlink）

- **仍成立**：`earendil-works/pi` main `800bd82`（2026-12-05）的 `packages/tui/src/components/markdown.ts`
  全文只有 1 处 `hyperlink(`（line 853，`link` 分支）；`codespan` 与 fenced `code` 分支仍不产出 OSC 8。已装 1.8.0 同样。
- **不值得重发**：
  - 同一内容已在 #12638，重发 = 重复件；CONTRIBUTING 明写「spam agent-generated issues ⇒ 永久封号」。
  - 该仓门禁：新贡献者的 issue/PR 一律自动关闭；PR 必须先在 issue 拿到维护者 `lgtm`。
  - 我们只有这 1 个 issue，无 `lgtmi`/`lgtm`，也没有该仓 PR。
- 结论：**不发**。若仍想推进，合规路径只有两条：在 #12638 下追加一条**短**评论（1.8.0/main `800bd82` 仍复现 + 愿意实现），
  或按 CONTRIBUTING 去 Discord 问。其余草稿无需动作。

## 二、pi-orch-lab 并入 pi-auto（已执行，可回滚）

判定口径：pi-auto = 无人值守持续自动化（plan.json 项目会话 + `once`/每天 `recurring` 预约）；
agents-cron = 间隔型任务（每 N 分钟）+ 隔离 Task Session。评估舱唯一 enabled 任务是 30min 的 noop 心跳（31 次成功、0 实际产出），
pi-auto 的 `plan.json` 4 个项目与它无关 ⇒ 结论：**不引入 interval 语义，agents-cron 层整体退役**。

| 动作 | 结果 |
|---|---|
| `systemctl --user disable --now pi-agents-cron.timer` | disabled / inactive |
| unit 文件 | 移入 `~/pi-plugins/archive/systemd/`（与其它退役 unit 同处），已 `daemon-reload` |
| `~/.agents/cron`（3 条任务 + run 记录） | → `~/archive/agents-cron-eval-20261205/cron-state/` |
| `~/pi-orch-lab`（空仓 + 评估舱） | → `~/archive/agents-cron-eval-20261205/pi-orch-lab/` |
| 文档 | `pi-auto/ARCHIVED.md` 增「评估后不采用：agents-cron」；`pi-auto/README.md` 退役清单补 unit 与「不做 interval」口径；`registry.tsv` 注释块改归档路径 |
| pi-auto 本体 | 未改动（`pi-auto.service` active，plan.json 4 项目、schedules 空） |

回滚：
```bash
mv ~/archive/agents-cron-eval-20261205/cron-state ~/.agents/cron
mv ~/archive/agents-cron-eval-20261205/pi-orch-lab ~/pi-orch-lab
mv ~/pi-plugins/archive/systemd/pi-agents-cron.{timer,service} ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now pi-agents-cron.timer
```

门禁：`build.py --check` 无漂移；`pi-plugins legacy` 7/7。

## 三、#12638 的「上游开了」核查（2026-12-05 追加）

- `earendil-works/pi#12638`：**仍 closed**（`not_planned`，2026-11-28 自动关闭；`updated_at` 2026-11-30，无维护者回复、未 reopen）。
- @我们的那个 issue 不是上游开的，是一个**社区 fork 的自动同步机器人**：
  `bramburn/pi#1213`（open，2026-11-30T09:00Z，0 评论）。仓库 `bramburn/pi` 是 pi 的个人 fork，
  作者 Bhavesh Ramburn（Icelabz，PHP 开发者，不是 pi 维护者；只在 earendil-works/pi 提过 6 个 issue）。
  body 明确写「Synced from upstream earendil-works/pi#12638 (closed, not implemented there)」+「Upstream author: @xiaquwan1001」，
  并带 4 项 fork 侧 TODO（对 fork main 复现、定范围、实现、加 `packages/coding-agent/test/suite/regressions/` 回归测试）。
- 判断：不需要响应。它是 fork 自建的跟踪件，不是上游重开；上游仍按 `CONTRIBUTING.md` 的门禁（新贡献者自动关闭 + `lgtm` 才能提 PR）处理。
  若哪天想推，仍只有两条合规路径：在 #12638 下补短评论，或走 Discord。

## 四、/tmp 草稿清理（用户批准，2026-12-05）

已删 11 份「已验证已发布」的草稿：
`pi-issue-body.md`、`pi-issue-comment.md`（#12638）、`issue-review-dispatch.md`（#3433）、`issue-3433-comment.md`（#3433 评论）、
`issue-body.md` + `issue2.md`（#3435）、`pr-body.md`（#3434）、`pr2-body.md`（#3436）；
另 3 份 flutter 草稿：`issue-navdrawer.md`、`issue-tabbarview.md`、`issue-shouldignore.md`（对应 flutter#197668/#197669/#197671，均 open）。

未动：`/tmp` 里其它项目（phosh/stevia/mobian/lalc/coolapk/droidloom 等）历史草稿与数据文件，
以及 `/tmp/pf-src`（已退役 pi-fabric 源码，404M）。需要清再点名。

## 五、#12638 短评论（2026-12-05 已发）

https://github.com/earendil-works/pi/issues/12638#issuecomment-7433209244

内容（6 行）：1.8.0 / main `800bd82` 仍复现，`markdown.ts` 只有 1 处 `hyperlink(`（`link` 分支 ~848），
`codespan` 与 fenced `code` 不产出 OSC 8；若值得修，可只改这两处并沿用 `getCapabilities().hyperlinks` 守卫，
回归测试放 `packages/tui/test/markdown.test.ts`；末行按 CONTRIBUTING 做 AI 标注。
（首次用 `-f body=@file` 发成了字面量 `@/tmp/...`，已删除后改用 `-F body=@file` 重发。）
