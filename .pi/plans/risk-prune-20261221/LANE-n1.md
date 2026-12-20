# LANE n1 — 项目元层降噪（删带时间记录 + 指向别处的 stub）

- lane：n1（worker）
- 基线：HEAD `e796b40`（worktree 干净）
- 分支：`pi-subagents/task-3-86f7248-9ef5-s0-t0`
- 口径：用户原话「删减项目元层的噪音，删除各种带时间的记录和指向别处的 stub，只保留 README 和 AGENTS.md」；本仓无 `AGENTS.md`（不新建），所有 `README.md` 保留。

## 1. 删除清单（按类别）

| 类别 | 路径 | 文件数 | 字节数 | 说明 |
|---|---|---:|---:|---|
| 带时间的记录（旧计划） | `.pi/plans/**`（**除** `.pi/plans/risk-prune-20261221/**`） | 245 | 1,660,290 | 10 个日期化计划目录 + 2 个顶层散件；本次编排目录完整保留 |
| 带时间的记录（取证报告） | `.pi/evidence/**` | 13 | 72,886 | `cleanroom-20261214` / `eco-meta-20261214` / `ecosystem-entry-20261214` / `night-ops-20261220` / `portability-20261214` |
| 带时间的记录（记忆快照） | `.pi/memory/MEMORY.md` | 1 | 25,908 | 带日期与实测计数的本机备忘；同目录无其它文件 |
| 带时间的记录（会话快照） | `sessions.md` | 1 | 80,767 | 按 `registry.tsv` 从会话 jsonl 生成的会话清单快照 |
| 带时间的记录（归档区） | `archive/**`（**除** 2 个 README，见 §2） | 541 | 3,539,667 | 旧轮次计划（含 gate.sh/legs/探针/日志）、`archive/systemd/` 退役单元、`*.bak-*`/`*.orig-*` 旧实现备份、`cache-invalidation.md` |
| 带日期的历史设计稿 | `pi-auto/docs/error-nudge-scope.md` | 1 | 5,419 | 自述「本文是拆分错误轻推时的历史设计论证」，带 2026-12-07/18/19 三段状态 banner；仅被 CHANGELOG 以纯文本提及（非链接） |
| **合计** | | **802** | **5,384,937（5.14 MiB）** | |

指向别处的 stub 处置：
- `.pi/boot/pointers`：本 worktree 已不存在（无文件可删）；gate 项 `no-boot-pointers` 天然通过。（代码里出现的 `.pi/boot/pointers` 是**项目级**路径口径，与本仓元层无关，未动。）
- `archive/README.md`：是 stub/索引，但见 §2「必须保留」，按现状改写而非删除。
- 其余「只写详见别处」的占位文档：逐个检查后未发现（根 `docs/` 四份都是当前态真源/口径，见 §2）。

## 2. 保留清单及理由

### 2.1 硬保留（机器判据 / 发布产物 / 活依赖，删了会红）

| 保留项 | 理由 |
|---|---|
| **34 个 `README.md`**（根、33 个包/目录，含 `.pi/bin/README.md`、`scripts/README.md`） | 用户口径「所有 `README.md` 一律保留」；且 gate 腿 `readme-kept` 要求 `git ls-files "README.md" "*/README.md" | wc -l >= 34`。**34 里有 2 个在 `archive/` 下**（`archive/README.md`、`archive/plans/monorepo-20261206/pkgjson-expected/README.md`）：删任一即变 32/33 ⇒ gate 红，故按硬保留处理（未硬删），只把内容改写成「归档区已清理」的现状说明（原文是 20+ 行指向已删件的索引/日期轮次表，留着就是死链与历史噪声）。 |
| 28 个包内 `CHANGELOG.md` | **不是噪音而是发布产物/测试依赖**：① 28 个包的 `package.json.files` 显式列了 `CHANGELOG.md`（删了要改 `package.json` 业务字段，且 npm tarball 会漂）；② `pi-mailbox/test/deprecations.test.mjs` 逐字读 `pi-mailbox/CHANGELOG.md` 断言每个弃用 id 出现 ⇒ 删了测试必红，又不许改测试。故全部保留。 |
| `docs/ownership.md` | G4（settle 派发者↔表）/G2 的人读真源（`tools/boundary-gates.mjs` 读它对拍）；根 README 链接。 |
| `docs/contract-mailbox.md` | `tests/contracts/contract-check.mjs` 实读；`pi-mailbox/README.md` 链接它。 |
| `docs/capabilities.md` | G5 能力单一实现口径的人读真源 + 根 README 链接。 |
| `docs/night-ops.md` | `scripts/check-night-ops.mjs` 的运维口径（非纯历史：13 包矩阵、RTC 硬口径、平板补齐清单）；`scripts/README.md` 链它。 |
| `pi-auto/docs/schedules.md`、`pi-reload-queue/docs/verification.md`、`pi-taskboard/docs/CALLBACK.md` | 当前态随包文档，被包 README / 源码注释引用；同时是 `scripts/gate-docs.sh` 的随包非 README `.md` 清单成员（清单删空会 SKIP 77）。 |
| `pi-file-write-guard/README.zh-CN.md`、4 个 `skills/*/SKILL.md`、`pi-wechat-gateway/src/vendor/openclaw-weixin/SOURCE.md` | README/技能/第三方来源声明，均随包发布或被 README 引用。 |
| `.pi/bin/{README.md,ci-minutes.sh,demo-shots.sh,term-shot.py}`、`.pi/responsibility/registration.tsv`、`tools/**`、`scripts/**`、`bin/**`、`tests/**`、`package.json`/`package-lock.json`/`tsconfig.json`、`registry.tsv`、源码与测试 | 活工具/机器真源/业务文件，按任务红线未动。 |
| `.pi/plans/risk-prune-20261221/**`（`PLAN.md`、`gate.sh`、`legs/*.sh` + 本文件） | 本次编排目录，要求保留。 |

`scripts/gate-docs.sh` 清单：删掉 `pi-auto/docs/error-nudge-scope.md` 后清单 9 → 8，仍非空，`PASS=8 FAIL=0`（rc=0，**不是** SKIP 77）。

### 2.2 同步的最小引用修正（5 个修改文件）

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `build.py` | ① 发布面自检行 `bash archive/plans/monorepo-20261206/release.sh --dry-run` → `bash scripts/check-release-face.sh --offline`（`release.sh` 是旧归档脚本，包清单已过期；现行入口是 verify 腿 `check-release-face.sh`）；② `refresh` 行去掉「+ sessions.md」；③ 删两条 `sessions.md` 行（含 markdown 链接）；④ `--check` 分支删掉「缺 `sessions.md` 即 drift」（原注释本就写「sessions.md 是快照，不参与 --check」）；⑤ 文件头产物说明补「仅 refresh 本地快照，不入库」。 | 删 archive/sessions.md 后的死链与生成器文本同步。 |
| `README.md` | 由 `build.py` 的 `build_readme()` 重生成（**未跑 `--write`**，避免 `adopt_sessions` 动会话库）；ROOT 取 `/home/xuqianhui/pi-plugins` 与 main 检出同形。3 处 diff 同上。 | 保持 `build.py --check` 在 main 检出上等价通过、README 无死链。 |
| `archive/README.md`、`archive/plans/monorepo-20261206/pkgjson-expected/README.md` | 重写为「归档内容已清理，需要时查 git 历史」的 3 行现状说明。 | 保留 README（计数+用户口径），去掉指向已删文件的整张索引/日期表（死链与历史噪声）。 |
| `scripts/README.md` | 工具索引表新增 `gate-docs.sh`、`docs-manifest.sh` 两行（判什么 + 跑法/退出码）。 | **越界批准**：删 archive 后这两个脚本名不再出现在任何 `.md`，`proj-audit --check` 新增 2 条 `WARN tool-undocumented`（rc=1）。父会话 2026-12-21 裁定 A：允许只新增这两行，不改其它内容。 |

## 3. 验证命令与输出尾行（实测）

| 命令 | rc | 输出尾行 |
|---|---:|---|
| `bash tools/verify.sh` | 0 | `SUMMARY pass=14 skip=0 fail=0 mode=fast`（14 腿全 PASS，无 SKIP） |
| `bash tools/verify.sh --tests` | 0 | `SUMMARY pass=16 skip=0 fail=0 mode=full` |
| `proj-audit --check` | 0 | `FAIL=0 WARN=0 INFO=12`（基线 INFO=13，少的一条是已删 `archive/README.md` 的 dead-link INFO） |
| `bash scripts/gate-docs.sh` | 0 | `== 合计：PASS=8 FAIL=0（清单 8）`（差分前 9，非 SKIP 77） |
| `bash .pi/plans/risk-prune-20261221/gate.sh --lane n1` | 0 | 见 §5 `n1 gate` 八项全 PASS |
| `python3 build.py --check`（worktree 内） | 1 | `drift README.md` —— **唯一差异是生成的 README 里 registry SSOT 的绝对路径**（工装 worktree 路径 vs main 路径）；基线在同 worktree 里同样 rc=1（未改任何东西时即 drift），非本次删除引入。 |
| 等价复核（ROOT 钉到 `/home/xuqianhui/pi-plugins` 比对） | 0 | `README == build_readme(ROOT=/home/xuqianhui/pi-plugins): True`、`sessions.md exists: False` |

> 说明：`build.py --check` 的 README 文本里嵌 `ROOT` 绝对路径，任何非 main 路径的 worktree 跑它都报这条 drift（基线实测同样 `drift README.md`）。本次按 main 路径生成 README 并做了等价比对，合并进 `/home/xuqianhui/pi-plugins` 后 `python3 build.py --check` 应为 rc=0。

## 4. 未决项 / 残留风险

1. **`sessions.md` 仍会被 `pi-plugins refresh` / `build.py --write` 本地重建**（未入库）。为不改会话库，本次没跑 `--write`，也没改 `--write` 路径；`bin/pi-plugins sessions` 在无 sessions.md 时走既有的「还没有 sessions.md：先跑 pi-plugins refresh」提示。是否把 sessions.md 变成 gitignore 的本地快照，或摘掉该 CLI 子命令，留给父会话（涉及 `bin/pi-plugins`、`.gitignore`，均在 n1 边界外）。
2. **`scripts/cleanroom/check-clean-install.sh` 仍写死日志目录 `$ROOT/.pi/evidence/cleanroom-20261214`**（脚本内 `mkdir -p`）：手工跑它会在仓里重建未跟踪的 `.pi/evidence/`（默认 `tools/verify.sh` 不跑它）。脚本在 n1 边界外未改。
3. **`registry.tsv` 注释里的悬空提及**：仍写 `archive/systemd/`、`archive/README.md`（前者已删、后者保留）。`registry.tsv` 明确不得动，未改。
4. **`PLAN.md` 的「上游依据」**仍写 `.pi/plans/refactor-audit-20261221/AUDIT.md`（随旧 plans 一并删除；保留的 PLAN.md 原文未改，需查可看 git 历史）。
5. **`pi-auto/CHANGELOG.md`** 两处提到 `docs/error-nudge-scope.md`（纯文本、非 markdown 链接）；CHANGELOG 属保留面，未改。
6. **两个 archive README 的路径**（`archive/plans/monorepo-20261206/pkgjson-expected/`）保留了旧计划名目录，只为满足「所有 README 保留」+ gate 计数 34。
7. `scripts/export-public-snapshot.sh` 的 `for f in registry.tsv sessions.md build.py .pi/plans` 检查的是**导出快照**里不得出现这些文件，删除源文件不影响。

## 5. n1 gate 输出（实测）

```
$ bash .pi/plans/risk-prune-20261221/gate.sh --lane n1
== risk-prune-20261221 ==

[3] n1 meta noise prune
PASS n1 gate

SUMMARY pass=1 fail=0 skip=0
GATE_RC=0

$ bash .pi/plans/risk-prune-20261221/legs/n1-noise.sh
PASS n1-report
PASS no-evidence-dir
PASS no-boot-pointers
PASS no-memory-records
PASS no-sessions-snapshot
PASS readme-kept          # git ls-files "README.md" "*/README.md" | wc -l = 34
PASS verify-fast
PASS proj-audit
LEG_RC=0
```

## 6. 提交（本 worktree 分支）

| commit | 标题 |
|---|---|
| `755a1da` | docs(meta): 删除 .pi 下带时间的记录（旧 plans / evidence / memory） |
| `154883c` | docs(meta): 清理 archive 归档区（按 README 保留口径只留 2 个 README） |
| `1e39f88` | docs(meta): 删除 sessions 快照与一次性设计稿，同步 README/生成器与脚本索引 |
| 本条 | docs(plans): 记录 n1 元层降噪删除/保留清单与验证 |
