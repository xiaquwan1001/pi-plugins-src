# PLAN 2 — 收尾批次（2026-12-12，第一批 CLOSEOUT §5 残留 + 环境债）

第一批（`../2026-12-12-npm-selfdesc/`）已把 13 包门禁从 1/12 拉到 13/0，本批只做它留下的四件事。
每条都是「可机检收尾」，不留「看起来做了」的空项。

## lane 表（文件/资源互斥）

| lane | 范围 | 做什么 | 验收 |
|---|---|---|---|
| **C1 提示一致性** | `~/pi-plugins/web-search/` + 其余 12 包的 `promptSnippet`/`promptGuidelines`（只改提示文本） | ① `web-search/index.ts:78` 的 `web_search` promptSnippet 漏 `browser`（CLOSEOUT §5.1），补上并与 `WEB_SEARCH_DESCRIPTION`/README 三处一致；② 扫 13 包：提示里承诺的能力/默认值是否与 README+实现矛盾，矛盾只改**文本** | `bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh all` = 13/0；13 包 `npm test` 与改前同读数 |
| **C2 gate v2 清单** | 只读：13 包的 `docs/*.md`、`skills/*/SKILL.md`、`README*.md` | 把门禁 A/B/C 的判据**手工**套到随包发布的这些文件上，产出一张「文件:行 + 违反哪条 + 与 src 实际值的矛盾」清单（**不修任何文件**） | `.pi/plans/2026-12-12-closeout2/GATE-V2-GAPS.md`：每条含路径/行/证据/建议；总量与分布 |
| **C3 docs-health 死路径** | `~/litellm/README.md`（+ 需要时 `~/.pi/agent/memory/.root-readme-exempt`） | 唯一 WARN（`:381` `~/litellm/next-venv` 是历史记录里的已删路径）清掉：要么改写为不指向具体路径，要么按工具口径登记豁免（必须写理由） | `docs-health --brief` = **0 FAIL / 0 WARN** 或「0 FAIL + 仅剩与本条无关的 WARN」 |
| **C4 分支与工作树归档** | `~/work/pi-subagents-7db673d4`（git） | 5 个本地分支的修复已进上游（`fix/widget-tier-return` 内容=上游 `163e69f0` #3483；其余被 #3417/#3486 重构覆盖）：先建 `archive/<branch>` tag 并推 fork，再删本地分支；清 4 个 worktree + `prune`（`/tmp/psub-main-check`） | `git branch` 只剩 `main`；`git worktree list` 只剩主检出；每个 tag 可 `git show --stat` 取证；`git fsck` 无悬空对象异常 |

## 硬约束

1. C1/C3 只改**文档或提示文本**，不改行为逻辑；C1 允许改 `index.ts` 里的字符串常量，**不允许**改执行分支。
2. **都不 commit**（父会话统一提交）；C4 只在自己那个仓里做 git 操作，push 只到 `fork`。
3. **C2 是只读**：产出清单即可，修不修由父会话按清单再派。
4. 每 lane 报告落 `.pi/plans/2026-12-12-closeout2/REPORT-C<lane>.md`，回传 ≤10 行（关键读数 + 残余）。
5. 若发现自己的任务前提不成立（例：某分支其实没进上游），**停手报回来**，不要硬做。

## 父会话验收

1. `gate.sh all` = 13/0（C1 改完仍绿）。
2. 13 包 `npm test` 与第一批读数一致（除 C1 若动了 web-search 提示，web-search 仍须 49 pass）。
3. `docs-health --brief` 0 FAIL；WARN 逐条归类（本轮修 / 已登记豁免 + 理由）。
4. `~/work/pi-subagents-7db673d4`：`git branch` 只剩 `main`、`git worktree list` 只剩主检出、`archive/*` tag 已推 fork。
5. `shipcheck ~/pi-plugins` 全绿；提交：`chore(pi-subagents): 归档已并入上游的 widget 分支`、`docs(web-search): 对齐 provider 列表`、`docs(litellm): 死路径…`（按实际改动）。
