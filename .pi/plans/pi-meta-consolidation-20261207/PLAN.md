# PLAN：pi 元层 / 自研插件经验收敛（2026-12-07）

> L0（父会话）唯一产物：本文件 + `gate.sh` + 基线快照。审计依据 `~/.pi/agent/reports/2026-12-07-pi-meta-consolidation.md`。

## 目标

把「怎么改/退役一个 pi 扩展」「原生优先」两轴经验从记忆层收敛成**技能 + 1 条常驻规则 + 可复用机检**，
并把 `failures-harness.md` 里 67 条域外条目搬回正确文件（条目总数守恒）。

## 不变量（所有 lane 共同）

1. **禁止 `git add`/`commit`/`push`**：改动只留工作区，由 L0 按路径分批提交（用户要求「本会话改动单独提交，不干扰其他项目」）。
2. 只动本 lane 的文件边界；两个仓现有 WIP（agent 目录 28 项、pi-plugins 121 项）**不得回滚、不得格式化、不得顺手提交**。
3. 外部命令一律 `timeout -k`；长跑（全量测试）先 `build-slot take pi-plugins:<lane> --jobs 8`，收工 `drop`。
4. 记忆条目只搬不删（历史口径保留），跨项目指针改成一行 `mem`/技能指针。
5. 收尾只报：结论一行 | gate 退出码 | 产物绝对路径 | 待裁定分歧（≤20 行）。

## lane 表

| lane | 谁 | 文件边界（互斥） | gate | 依赖 | 资源槽 |
|---|---|---|---|---|---|
| **L1** | worker | `~/.pi/agent/skills/software-development/pi-extension-dev/**`、`~/.pi/agent/AGENTS.md` | `gate.sh --lane A`（A1/A1b/A2/A2b/A2c） | — | 无（无构建） |
| **L2** | worker | `~/pi-plugins/scripts/gate-lib.sh`、`~/pi-plugins/bin/pi-plugins`、`~/pi-plugins/.pi/plans/{monorepo-20261206,plugin-audit-20261207}/gate.sh`、`~/bin/pi-plugins`（软链） | `gate.sh --lane B` | — | 全量测试才取 build-slot |
| **L3** | worker | `~/.pi/agent/memory/*.md` | `gate.sh --lane A`（A3/A3b/A3c） | 与 L1 文件互斥，可并行 | 无 |
| **L4** | reviewer | 只读：`git status/diff`、`gate.sh all`、`docs-health`、产物抽查 | `gate.sh all` + 独立重跑 | L1–L3 完成 | 无 |

`gate.sh` 的 A/B/C/D 段各自独立，L1 只跑 A 的 A1/A2 组、L3 只跑 A3 组（同一 lane 文件里分区，不互相阻塞）。
L0 核验锚点（每 lane ≤5 次调用）：`git status --porcelain` 越界 → `bash gate.sh --lane <X>; echo $?` → 产物 mtime/体量 → 抽样 read。

## L1 任务（技能 + 常驻规则）

1. 新建 `~/.pi/agent/skills/software-development/pi-extension-dev/`：
   - `SKILL.md`：frontmatter `name: pi-extension-dev` + `description` **≤120 字符**（含触发词，例：写/改/退役 pi 扩展、`registerCommand`、`renderCall`、settings.packages）+ 正文首段「何时用/何时不用」+ `## 触发词` 节；
     正文 6 组（装载面 / 命令与渲染 / 工具与提示面 / 状态与单例 / 打包与发布 / 审计判据），**§0 = 原生优先 5 步判定 + 10 条替代映射表**；
   - `references/loading.md`（装载面与退役、冒烟命令）、`references/render-and-state.md`（渲染/命令行/单例/缓存）、`references/publish-and-audit.md`（npm 发布链 + 7 条审计判据 + 机检命令）。
   - 每条结论后面挂证据指针（`memory/...` 条目名或文件:行 或 `~/pi-plugins/registry.tsv:26`），不抄大段正文。
2. `~/.pi/agent/AGENTS.md`：在 28 条之后追加规则 **29**（≤2 行，只写禁/必须/命令入口/判据 + `→` 技能指针），
   拟稿见审计报告 §4。**硬约束：改后 `stat -c %s` ≤ 10240 B（改前 10226）** ⇒ 必须同步做等价压缩
   （优先压：与其他规则重复的括注、已下沉到 `rules/*.md` 的细节），压缩处不得丢判据。
3. 不要动 `SKILLS-INDEX.md`（L0 用 `skills-index` 重生成），不要动 `rules/*.md`。

## L2 任务（机检地基）

1. 新建 `~/pi-plugins/scripts/gate-lib.sh`：可 `source` 的 helper 集合 —— `ok/bad/skip`（三态计数）、
   `sec`、`run_boxed <秒> <cmd...>`、`pkgtest <pkg>`（`npm test -w`）、`pack <pkg>`（`npm pack --dry-run`）、
   `typecheck`、`contract`（`pi-mailbox/bin/contract-check.mjs`）、`settings_wired <path>`、`finish`（三态退出 0/1/77）。
   要求：无副作用、可重复 source、`set -uo pipefail` 下安全、不改调用方变量名（前缀 `GATE_`）。
2. 把 `monorepo-20261206/gate.sh`（193 行）与 `plugin-audit-20261207/gate.sh`（221 行）改成「薄 lane 文件」：
   source 上面的 lib，只留本批专属 lane 白名单与断言；**行数阈**：≤150 / ≤170；行为等价（同样的 PASS/FAIL 项与退出码）。
   验收：`bash <gate> --fast` 与改前同 rc（77 也算等价，但需在 REPORT 写清哪些项变 SKIP）。
3. `~/bin/pi-plugins`（12 KB python，未入任何仓）迁入 `~/pi-plugins/bin/pi-plugins`，`~/bin/pi-plugins` 改软链；
   脚本内 `ROOT` 已硬编码 `~/pi-plugins`，无需改路径逻辑。加 3 项 doctor 检查：
   - **反向孤儿**：`settings.packages` 里本地路径条目指向的目录不存在 ⇒ 红（退役只删目录没清 settings 会让 pi 起不来）；
   - **装载冒烟**：`timeout -k 30 pi -p --no-session 'printf ok'` 非 0 ⇒ 红（网关侧失败给 WARN 不算红，写明理由）；
   - **退役残留**：`registry.tsv` 备注区 `# 已退役/已删除` 的名字仍出现在 `settings.json` ⇒ 红。
   新增 `pi-plugins doctor --self-test`：在 `mktemp -d` 沙箱 HOME 里造「孤儿 settings / 下架的退役条目」两份 fixture，
   断言两个检查**必红**（阴/阳性都要有），现实环境仍绿才 exit 0。
4. 不要动任何插件包源码与 `registry.tsv` 的现有条目（只允许在 `scripts/` 与 `bin/` 新增文件）。

## L3 任务（记忆分域，脚本化）

1. 用 `~/.pi/agent/bin/mem-split`（`--dry-run` 先看）或等价 python，把 `memory/failures-harness.md` 里
   **与 pi harness 无关**的 ~67 条搬到：`failures-build.md`、`failures-desktop.md`、`failures-media.md`、
   `failures-misc.md`、`failures-net.md`、`topics-hw.md`、`topics-net.md`、`topics-waydroid.md`（按审计报告 §5 映射）。
2. 守恒判据：`memory/*.md` 的 `^---$` 总数 618 → 618（±0，允许 ±5 的合并容差）；每条搬动后原文逐字不变（只换文件）。
3. 归档段（`## 归档（已失效，仅考古）` 与 fabric/grow-loop/model-speed 4 条）**留在原文件不动**。
4. 搬完在 `failures-harness.md` 文首补一行索引：「域外条目已迁至 topics-hw / failures-build / failures-desktop /
   failures-media / failures-misc / failures-net（2026-12-07）」。

## 已知风险

- `AGENTS.md` 10240 B 上限会让 L1 必须做一次压缩；若压不动，L1 停手回报，由 L0 裁定（不许自行放宽 gate）。
- L2 的 `--fast` 等价性依赖改前输出；若改前 gate 本就红，L2 只保证「红项集合不变」并写进回报。
- L3 与 L1 同在 agent 目录：**只能改各自边界内的文件**，`mem-split` 若写 `memory/` 以外（如 `state/`）必须先报告。

## 基线（可复核）

| 项 | 值 | 命令 |
|---|---|---|
| 常驻层 | 10 226 B / 51 行 | `stat -c %s ~/.pi/agent/AGENTS.md` |
| memory 分隔符总数 | 618 | `rg -c '^---$' ~/.pi/agent/memory/*.md \| awk -F: '{s+=$2}END{print s}'` |
| failures-harness 分隔符 | 117（条目 118，域外 67） | `rg -c '^---$' …/failures-harness.md` |
| gate.sh 行数 | monorepo 193 / plugin-audit 221 | `wc -l ~/pi-plugins/.pi/plans/*/gate.sh` |
| 两仓 WIP 基线 | agent 28 项 / pi-plugins 121 项 | `baseline-agent-dir.txt` / `baseline-pi-plugins.txt` |
