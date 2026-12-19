# LANE 记录 —— audit-and-handoff-dispatch-20261219

> 状态：完成（6 条 worker + reviewer 复核完成；gate 9/9 pass）。

| lane | 标签 | 目标（一句话） | 主要写面 | 产物/证据 | 状态 |
|---|---|---|---|---|---|
| A | worker | pi-agent-handoff brief 去重/去假阴/收 human/检查点摘要/pointer 文案 | `pi-agent-handoff/` | 146 pass / 0 fail；`a1` PASS；brief-compose 新测试 `test/brief-compose.test.mjs` | done |
| B | worker | pi-auto marker v2 可选字段 + 裸 off 清自己 marker + bg 唤醒去日志尾 + write-guard 过时字段 | `pi-auto/`、`pi-auto-bg/`、`pi-file-write-guard/` | pi-auto 167 / pi-auto-bg 18 / guard 100 pass；`b1`/`b2` PASS | done |
| C | worker | pi-taskboard schema v4 检查点 + `progress --checkpoints` + `brief active[]` 暴露进度/失败事实 | `pi-taskboard/` | 121 pass / 0 fail；`c1` PASS（schema v4 + checkpoints_json + brief 六字段） | done |
| D | worker | ~/.pi/agent 提示词矛盾/重复/过时项清理（删矛盾一方，备份 `.bak-20261219`） | `AGENTS.md`、`rules/`、`prompts/`、`agent-handoff.json`、`state/auto/config.json` | `d1` PASS；16 条断言过；备份 11 个 `.bak-20261219`（4 个被并发清理归档后已恢复 sha256 对拍） | done |
| E | worker | 技能索引重生成 + 生成器注明第三方包豁免 + 摘除 `pi-project-rules` 死装包 + 微信 MCP 核对 | `SKILLS-INDEX.md`、`~/.pi/agent/bin/skills-index`、`~/.pi/agent/skills/`、`settings.json`、`mcp.json` | `e1` PASS；SKILLS-INDEX 重生成一致；settings 摘 `pi-project-rules`；微信 queue 核对=实际恒走 queue（无 env 开关） | done |
| F | worker | handoff-watch 消费前核验 stale-done/checkpoints/taskboard done，不 spawn 过期 kickoff | `~/.pi/agent/bin/handoff-watch`（备份 `.bak-20261219`） | `--selftest` 36 用例绿（含 6 条新 fixture）；`f1` PASS；stale-done 不 spawn | done |
| R | reviewer | 产出方之外独立重跑 gate + 抽核数字 + 契约一致核对 | `evidence/reviewer-report.md` | verdict `PASS-WITH-NOTES`；P0 无；P1 环境事件已恢复；4 条 P2 仅记录 | done |
| S | 父会话 | expected-paths/baseline 隔离 + 确认 script-exec-warn 软链已移除 | 本计划目录 | `s1` 修复 untracked baseline 判定后 PASS；`script-exec-warn.ts` 软链缺失确认 | done |

**已由父会话完成**：
- 删除 `~/.pi/agent/extensions/script-exec-warn.ts` 软链（2026-12-19，`ls ~/.pi/agent/extensions/` 只剩 `upstream-gate.ts`、`subagent/` 与备份软链）；源文件保留在 `~/cross-project-gate/`，待门禁板块完成后决定是否加回。

**派发顺序建议**：A、B、C、D、E 五条可并行（写面互斥；F 只改 `~/.pi/agent/bin/handoff-watch`，也互斥）；全部完成 → R 复核 → 父会话按 gate + `rules/publish-ci.md` 收口发布。

**收口状态（2026-12-19）**：完整 gate `bash gate.sh` = pass=9 fail=0 skip=0（rc=0）；`gateplan check` FAIL=0 WARN=0；reviewer verdict `PASS-WITH-NOTES`。父会话 shipcheck 报 `FAIL git-dirty`（43 项未提交，含并发会话对 `.github/workflows/ci.yml`、根 README/registry/scripts 的改动），**未 commit/tag/发版**（避免把并发脏改动混入并撞 registry/README 回填）；待并发工作树收口后再按 `rules/publish-ci.md` 做 5 包版本抬升与发布。

**P2 收尾 + 合并脏树 + 发版（2026-12-19 晚）**：
- P2：handoff brief-compose 收紧 acceptance 识别 / 已有节追补 human / 去 0% 进度噪声 / SKILL desc 166→59；handoff-watch 畸形 checkpoints selftest 37→44 用例；gate 复跑 9/9 PASS。
- 合并脏树 + 发布：commit `66aabda`（功能+合并并发安装面门禁等）→ `19e6906`（6 包版本与回填）；tag 并 dual-push 到 GitHub + USTC：pi-agent-handoff@0.13.14、pi-auto-unattended@7.1.1、pi-auto-bg@0.1.2、pi-file-write-guard@0.5.9、pi-taskboard@0.3.12、pi-plugins-ecosystem@0.3.23。
- npm 发布 6 包 rc=0 且 `npm-pub view` latest 全部确认；`~/.pi/agent/npm` 安装到新版本（removed pi-project-rules）；`bash tools/verify.sh --content` = pass=15 skip=0 fail=0；`install-surface` pass=9 skip=1；shipcheck FAIL=0（仅旧 __pycache__ WARN，已清）。
