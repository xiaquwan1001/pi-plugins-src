# REPORT：pi 元层 / 自研插件经验收敛（2026-12-07）

依据：`~/.pi/agent/reports/2026-12-07-pi-meta-consolidation.md`（审计）＋本批 PLAN/gate。
提交策略：**本会话改动单独提交**，两仓各有他人 WIP，一律按路径 add，不 `git add -A`、不回滚、不格式化。

## 0. 结果数字

| 项 | 结果 | 读数 |
|---|---|---|
| 技能 | 新增 `pi-extension-dev`：SKILL.md 10 708 B + 3 份 references（4 805 / 5 546 / 5 696 B），共 26 755 B | `wc -c` |
| 常驻层 | 10 226 → **10 219 B**（净 −7 B，含新增规则 29 ≈291 B；压了 5 处重复括注） | `stat -c %s ~/.pi/agent/AGENTS.md` |
| 记忆分域 | `failures-harness.md` 117 → **50** 个分隔符（67 条迁出），全库 **618 → 618** 守恒 | `rg -c '^---$'` |
| 索引 | `SKILLS-INDEX.md` 重生成，`pi-extension-dev` 入表（68→69 行） | `docs-health --fix-index` |
| 体检 | `docs-health --brief` = **0 FAIL / 0 WARN / 0 NOTE**（184 文档 / 15 项目） | 同左 |
| gate | `gate.sh --lane A` = 8 PASS；`--lane B` = 9 PASS；**`all` = 21 PASS / 0 FAIL / 0 SKIP**（rc=0） | `bash gate.sh all; echo rc=$?` |

## 1. lane 结果

| lane | 承做 | 结果 | 证据 |
|---|---|---|---|
| L1 | 技能 + 规则 29 | 完成 | `gate.sh --lane A` A1/A1b/A2/A2b/A2c PASS；AGENTS.md 10 219 B |
| L3 | 记忆分域 67 条 | 完成 | A3/A3b/A3c PASS；多重集守恒 617 条逐字相等；备份 `/tmp/memsplit-bak/` |
| L2 | gate-lib + 薄 gate + doctor 3 机检 | 见 §3 | `gate.sh --lane B` |
| L4 | reviewer 独立复核 | 见 §4 | — |

### 记忆分域落点（L3）

`failures-build +16 / topics-hw +9 / topics-waydroid +8 / failures-media +4 / failures-desktop +2 /
failures-net +3 / topics-net +2 / failures-misc +23`；归档段（fabric×2、read-guard 对比、waydroid 归并指针）
与 model-speed 条原样留在 `failures-harness.md`（历史不改）。

## 2. 两条被改写的既有口径（实测纠正）

1. **孤儿 `settings.packages` 不报错，是静默跳过**：审计报告 §4 拟稿写「否则 pi 起不来」不成立。
   实测（`PI_CODING_AGENT_DIR` 沙箱，settings 追加 `../../pi-plugins/NONEXISTENT-GONE-2026`）：
   `pi -p --no-session 'printf ok'` → **rc=0，无告警，输出 `ok`**。⇒ 规则 29 与技能写「否则静默不装载」，
   并把「doctor 反向孤儿检查」定为唯一发现入口（L2 的 `--self-test` 负向用例断言它红）。
2. **退役同批清 `settings.packages`** 仍然成立（原事故是摘包后 settings 仍指该目录 → 启动失败），
   与上条不冲突：`extensions/` 里的失效软链会走 `Failed to load extension` 并 exit 1；
   `packages` 里的**本地路径缺失**被静默跳过。

## 3. L2（gate 地基 + doctor）

- `~/pi-plugins/scripts/gate-lib.sh`：118 行 / 11 个 helper（`ok/bad/skip/sec/run_boxed/pkgtest/pack/typecheck/contract/settings_wired/finish`），变量全 `GATE_` 前缀；source 前后 env 只多 9 个 `GATE_*`，重复 source 计数不清零。
- 两份 gate 变薄且**行为等价**（PASS/FAIL 项集合逐项相同）：
  `monorepo-20261206/gate.sh` 193→**148** 行（阈 150；`--fast` 改前 29 PASS/1 FAIL(D:clean)/1 SKIP ↔ 改后同）；
  `plugin-audit-20261207/gate.sh` 221→**170** 行（阈 170；脏树 85/2 rc=1 ↔ 同；干净 worktree 87/0 rc=0 ↔ 同）。
- `~/bin/pi-plugins`（12 KB，此前不在任何仓）→ `~/pi-plugins/bin/pi-plugins`（530 行）+ `~/bin/pi-plugins` 软链；`check|doctor|doctor --self-test|list|legacy|sessions|path` 全 rc=0。
- doctor 新增 3 项机检：**反向孤儿**（`settings.packages` 本地路径目录不存在）、**退役残留**（registry 备注区已退役名字仍在 settings）、**装载冒烟**（`pi -p --no-session`）。`doctor --self-test` 用 `mktemp -d` 沙箱造两条负向 fixture，实测输出：
  `✓ 反向孤儿：抓到 ../../pi-plugins/pi-fixture-gone` / `✓ 退役残留：抓到 pi-fixture-retired` / 现实环境三条全绿 → rc=0。
- `pi-plugins refresh` 后 README 落两行（`` - `bin` ``、`` - `scripts` ``），`pi-plugins check` = 「无漂移」。
- 并发事故（不回滚）：另一会话 14:12 的 `cb1b7c2` 把 L2 在写的 `plugin-audit-20261207/gate.sh` 一起提交，HEAD blob sha256 与该文件一致（`f34b58fb…010a1b`），无内容丢失。

## 4. L4（reviewer 独立复核）与整改

reviewer（`:high`，只读，独立重跑）verdict：**FAIL（2×P1）→ 已修并复验 → OK**。

| 项 | reviewer 判 | 处置 | 复验读数 |
|---|---|---|---|
| AGENTS.md 5 处压缩 | 5/5 在 rules 侧有对应条文（`subagents.md:65`、`session-loop.md:25,36,37,11,15,48`、`publish-ci.md:51,68`） | 不改 | 10 219 B |
| 技能证据指针 | 15 条实开全部命中（±3 行内） | 不改 | `docs/{extensions,packages}.md`、`topics-pi-*`、`registry.tsv`、`rules/publish-ci.md` |
| 记忆搬迁 | 逐块多重集 647:647，仅 3 块不同且都是已登记指针/头 | 不改 | 分隔符 618，harness 50 |
| **P1-1** `monorepo gate D:git` | `[ -d .git ]` 在 linked worktree 里假红（旧版用 `git rev-parse --git-dir`） | 已修回 `git rev-parse --git-dir` | 同目录新旧双跑：**31 项 PASS/FAIL/SKIP 集合 IDENTICAL** |
| **P1-2** gate-lib 未入库 | `plugin-audit gate` source 了未提交的 `scripts/gate-lib.sh` ⇒ 干净树 rc=127 | 已与两份 gate 同批提交 | `git ls-tree HEAD scripts/ bin/` 有 blob；worktree 里 `未找到命令/rc=127` 计数 **0**；同目录新旧双跑 **87 项 IDENTICAL** |
| P2-1 harness 头「现 114」 | 与实测不符 | 改「现 49 条 / 50 个分隔符」 | 已改 |
| P2-2 技能写「45 篇 docs」 | 1.8.0 实为 43 个 `.md`（45 项含 `images/`+`docs.json`） | 已改「43 篇 `.md` + `docs.json` + `images/`」 | 已改 |
| P2-3 gate 判据偏松 | A3 ±5 容差、A3b 上界、committed 路径不可见 | A3 改**精确等于 618**、A3b 改**精确等于 50**；「提交越界看不见」登记为已知限制 | `gate.sh all` 21 PASS |
| P2-4 REPORT §3/§4 待填 | — | 本文件已填 | — |

reviewer 另独立确认了「孤儿 `settings.packages` 静默跳过」（沙箱 rc=0 无告警），与我 §2 的复现一致。
未采纳的两条 reviewer 不确定项：① 规则 27 被删的「`npm whoami` 401」括注在 `publish-ci.md:51` 有等价判据，不逐字补回；② `cb1b7c2` 的作者无法用 reflog 定责，只记「它使 HEAD 一度缺少 gate-lib」这一可核事实，已由本批提交修复。

## 5. 提交计划（按路径）

1. `~/.pi/agent` 批次 1：`AGENTS.md`、`skills/software-development/pi-extension-dev/`、`SKILLS-INDEX.md`、`reports/2026-12-07-pi-meta-consolidation.md`、`reports/INDEX.md`、`rules/*` 若有本轮措辞改动。
2. `~/.pi/agent` 批次 2：`memory/{failures-harness,failures-build,failures-desktop,failures-media,failures-misc,failures-net,topics-hw,topics-net,topics-waydroid,MEMORY}.md`（分域 + 2 处指针修正）。
3. `~/pi-plugins` 批次 1（代码）：`scripts/gate-lib.sh`、`bin/pi-plugins`、`.pi/plans/{monorepo-20261206,plugin-audit-20261207}/gate.sh`、`README.md`、`sessions.md`。
4. `~/pi-plugins` 批次 2（本 plan 目录）：`PLAN.md`、`gate.sh`、`REPORT.md`、`baseline-*.txt`。
   其它 121 项 WIP **不碰**。

实际提交：`~/.pi/agent` `16d39ce`（技能+规则 29+报告+索引）、`72d5dca`（memory 分域 10 文件）；
`~/pi-plugins` `e4df3f7`（gate-lib + 薄 gate + CLI 入仓；`plugin-audit gate` 的内容已在 `cb1b7c2` 提前入库，本轮无 diff）。
未提交（他人在飞 WIP，不动）：`memory/{USER,topics-git,topics-model-gateway,topics-pi-tooling}.md`、`bin/pi-retry-e2e`、`mcp.json`、`settings.json`、`models.json` 等。

## 6. 遗留项补完（第二轮，2026-12-07）

| 遗留 | 补完方式 | 判据 / 自证 |
|---|---|---|
| 8 个 memory 文件头「现 N 条」手抄读数漂移 | 头部改「现查，不手抄计数」（harness / misc 两处实际有写死数字；其余文件只在历史叙述里提数字，非活读数） | `rg -n '^#.*现 [0-9]' ~/.pi/agent/memory/*.md` = 0 命中 |
| 没有机检能发现「手抄读数」再长回来 | `docs-health` 新增 `[handcount]`：记忆/常驻层前 3 行出现「现 N 条/（」即 WARN | 负向自证：临时项目 `--root $T` 造 `现 42 条` → 1 WARN 命中该文件、干净文件不报 |
| 记忆分域错位（曾 57% 域外条目）无提示 | `docs-health` 新增 `[domain]`：`memory/failures-harness.md` 出现 `ath12k/libcamera/hidl-gen/avbtool/snapserver/mkbootimg/camerasrc` 即 WARN（列出前 5 行号） | 负向自证：临时往 harness 追加一行含 `libcamera/ath12k` → 1 WARN，`git checkout` 还原后 0 WARN |
| gate 只看 `git status`，**已提交**的越界路径看不见 | `gate.sh` 新增 D3/D3b：比 `baseline-commit-{agent,pi-plugins}.txt` 到 `HEAD` 的 `diff --name-only`，越 allowlist 即 FAIL | 正向自证：`bin/docs-health` 首次出现时 D1 立即红（同一 allowlist 机制）；补齐后 D3/D3b 绿，`gate.sh all` = **23 PASS / 0 FAIL** |

补完后的读数：`gate.sh all` = 23 PASS / 0 FAIL / 0 SKIP；`docs-health` = 0 FAIL / 0 WARN / 0 NOTE（184 文档 / 15 项目）。
仍**不做**的两件（有意，非欠账）：
- 不自动判「某条记忆属哪个域」——同一条可属两域，规则化必然误报；只做**单向**的 `failures-harness` 外域词告警。
- 不把 memory 分域搬进 skill/references：域内事实不是流程，搬过去只会让 `mem` 检索变远。

## 7. 本轮新增的机检（对其他批次可复用）

- `bin/docs-health`：`handcount`（手抄读数反模式）、`domain`（记忆分域错位）——两条都是 WARN，`--fail-on warn` 可用于严格批。
- `pi-plugins doctor`：反向孤儿 / 退役残留 / 装载冒烟（`pi -p --no-session`），`--self-test` 带两条负向 fixture。
- `.pi/plans/*/gate.sh`：`source scripts/gate-lib.sh` 拿三态 helper；新建批次直接照抄 `pi-meta-consolidation-20261207/gate.sh` 的 A/B/C/D 分段。
