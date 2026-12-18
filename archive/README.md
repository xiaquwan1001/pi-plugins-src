# archive/ — 归档区（只读留档，不是插件）

2026-12-05 整理时建的。规则与第一轮/第二轮口径见
[`../.pi/plans/pi-plugins-tidy-round2/PLAN.md`](../.pi/plans/pi-plugins-tidy-round2/PLAN.md)。

## 这里有什么

| 条目 | 原位置 | 为什么搬走 |
|---|---|---|
| `cache-invalidation.md` | `~/pi-plugins/cache-invalidation.md` | 一份 prompt 缓存失效的通用笔记，不是任何插件的代码。第一轮原位留了同名指针，第二轮指针已删 |
| `session-lock.ts.orig-20261204` | `~/.pi/agent/extensions/session-lock.ts.orig-20261204` | 重构前那版「全内联」session-lock 实现（244 行）：`pi-session-lock` 仓的首个 commit `a7208e3` 已经是 core.mjs 适配层形态，**这版从未入 git**，所以搬这里留档而不是直接删；线上加载的是仓里的适配层（`session-lock.ts` 软链至今正常） |

## 已删除（第一轮，用户批准）

| 条目 | 原位置 | 说明 |
|---|---|---|
| `provider-manager` 软链 | `~/.pi/agent/local-packages/provider-manager` | 早已退役（registry.tsv 2026-12-05 备注），目标目录 `~/pi-plugins/provider-manager` 不存在，是失效软链；pi 1.8.0 的 dist 里没有 `local-packages` 这个加载点（`rg local-packages dist/` 无命中），删掉不影响加载 |

## 第二轮已执行（2026-12-05）

| 动作 | 对象 | 取证 |
|---|---|---|
| 删 | `~/pi-plugins/cache-invalidation.md`（指针） | `rg -F "pi-plugins/cache-invalidation"` 在 `~/.pi`、`~/bin`、`~/host-budget` 零命中 |
| 删 | `~/pi-plugins/__pycache__/` | `build.py` 的字节码缓存，重跑即重建 |
| 搬归档 | `~/.pi/agent/extensions/session-lock.ts.orig-20261204` | 零引用；且是未入 git 的旧实现，故搬 `archive/` 而非直接删 |
| **不删** | `~/.pi/agent/extensions/subagent/config.json` | 计划里的「待确认」项已确认**必须保留**：它是 pi-subagents 的活配置（`maxSubagentDepth: 3`、`fleetKeybindings`），被全局 AGENTS 规则 18、`rules/subagents.md`、`memory/topics-pi-runtime.md`、技能 `subagent-dispatch` 共同引用 |

## 第二轮要做的事

（已执行完，见上表；后续只余本文件自身的维护）

## 注意

- 本目录**不登记**在 `registry.tsv`（不是插件项目，没有安装面）。
- `../build.py` 会把本目录列进 README 的「目录里未登记在册的条目」，改这里不用改 build.py。

## 第四轮补充（2026-12-05，全盘插件归位）

| 条目 | 原位置 | 为什么搬这里 |
|---|---|---|
| `pi-mailbox-index.bak-20261204.ts` | `/tmp/pi-mailbox-index.bak.ts` | pi-mailbox 的 235 行中间版实现，与仓里唯一 commit（283 行）不同、`git log` 20 个 revision 里无匹配 ⇒ 未入 git 的旧稿；/tmp 会被清，故留档 |

## 第三轮：引用点清理（2026-12-05）

顺着软链找引用点（`find -type l` 全量解析 + 文本里 `~/pi-plugins/...` 路径逐条 `test -e`），逐项处置：

| 对象 | 动作 | 证据 |
|---|---|---|
| `~/pi-loop-core` 软链 | 删 | 目标 `~/pi-plugins/pi-loop-core` 已退役；全机无任何 `~/pi-loop-core/...` 路径形态引用；后继是 `pi-auto.service` |
| `~/.local/bin/qdl` 软链 | 删 | 目标 `~/edl/qdl/build/qdl` 不存在，`find ~ -name qdl -type f -perm -u+x` 零命中（仓在 `~/edl/qdl`，未 make） |
| `~/.local/bin/{wechat-send,notify-wechat,paseo-lan-ip-sync}` | 指向新内容 | 凭据目录写死已退役插件的 `~/.pi/agent/wechat-assistant/`（凭据 2026-11-11）⇒ 改为 `PI_WECHAT_STATE`/`~/.pi/wechat`（凭据 2026-12-04），与网关一致 |
| `settings.json` `extensionChangelogVersions` | 删 4 个陈旧键 | `npm:pi-loop-core`、`../../pi-wechat-assistant-src`、`../../pi-plugins/pi-wechat-assistant-src`、旧路径 `../../pi-agent-handoff`；备份 `settings.json.bak-20261205-changelog` |
| `~/.config/systemd/user/{pi-boot-agents,pi-boot-agents-watchdog,pi-nightly-wrapup,pi-limbus-morning}.{service,timer}` + `.bak-20261203-130000` | 归档到 `archive/systemd/` | 全部 disabled 或一次性已跑完（limbus 日志尾行 `==== limbus-morning 结束`，2026-12-05 07:40）；`daemon-reload` 后 `list-unit-files 'pi-*'` 只剩 7 个活单元 |
| `~/.pi/agent/state/auto/plan.json` 的 limbus prompt | 路径改真源 | `~/.pi/boot-agents/scripts/limbus-morning-brief.md` → `~/pi-plugins/pi-auto/scripts/limbus-morning-brief.md` |
| `skills/.../subagent-dispatch/SKILL.md:28`、`memory/topics-boot-agents.md` 抬头 | 改现状口径 | 「子代理续轮被 pi-loop-core 拦」「续轮本体 = pi-loop-core」→ pi-auto / `auto_switch`（判据在 `extensions/pi-auto.ts` 的 `PI_SUBAGENT_CHILD`/`PI_SUBAGENT_DEPTH`） |
| `pi-auto/README.md` | 改现状并提交 | `2ebc1c4`：一次性 limbus 单元与退役单元现状对齐 |

**明确保留**：
- `~/.pi/agent/wechat-assistant/` —— 网关的**凭据回退源**（`pi-wechat-gateway/README.md:132`：自己凭据缺失且无墓碑时退回这份），别删。
- `~/pi-plugins/pi-budget`、各 `legacy` 软链（`~/pi-agent-handoff`、`~/.pi/boot-agents`、各 extensions 软链）：兼容层，仍被记忆/技能/systemd/脚本使用。
- `~/.steampath`：Steam 自己的软链（目标 `~/.steam/sdk32/steam` 不存在，Steam 未装），与 pi 无关，未动。

## 第六轮：2026-12-06 删除（原生能力替代，用户决定不留备份）

| 已删除 | 最后 commit / tag | 替代 | 远端 |
|---|---|---|---|
| `firefox-browser-prompt` | `e34c144` / `v0.2.1` | 原生 skill `skills/research/firefox-browser/`（SKILL.md + references/browser-details.md） | GitHub 仓 + npm 均删 |
| `pi-sub-view` | `bf9f7cb` / `legacy-subview-1.1.0` | pi-subagents 原生 `/subagents-fleet` + FleetView | GitHub 仓 + npm 均删 |
| `pi-session-fork` | `b0999a1` / `legacy-fork-0.1.0` | pi 原生 `/clone`；`forkSessionWithReplay` 在 `pi-session-lock/lib/fork.mjs` | 无远端仓、未发布 npm |
| `pi-review-chain` | `a5ca6d8` / `v0.2.0` | **活资产已搬迁**：`~/.pi/agent/skills/software-development/review-chain/scripts/review-chain.js`（+ `test-review-chain.mjs`） | GitHub 仓 + npm 均删 |

- 删除依据：`.pi/plans/plugin-native-remediation-20261206/SUMMARY.md`；gate 对已删目录改判 SKIP。
- 明确不留 tar/git 备份（实验性质）；唯一保留的代码副本是搬迁后的 skill 资产与仍在用的 `pi-session-lock/lib/fork.mjs`。

## 2026-12-18 归档旧计划门禁与文档

- 归档位置：`archive/plans/<slug>/`（原 `.pi/plans/<slug>/`，76 个已完成/旧轮次计划目录 + 顶层散文件），git mv 保留历史。
- 留在 `.pi/plans/` 的活跃项：`capability-converge3-20261218`（lane H 进行中）、`project-rules-20261218`（设计稿未实现）。
- 连带改动：`.github/workflows/ci.yml` 删掉三道已失效的旧计划门步骤（plugin-audit-20261208 / monorepo-20261206 / plugin-audit-round7-20261209）；`README.md`/`build.py` 里 `release.sh` 路径改指 `archive/plans/monorepo-20261206/release.sh`（仍在用，`--dry-run` 发布面自检）。
- 关联：`gateplan check` 的 4 条 evidence WARN 与 pi-plugins 的 123 条 LEGACY 随旧计划移出 `.pi/plans` 而消失。
