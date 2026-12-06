# pi-plugins 整理：两轮已完成

状态：第一轮（分类/提交/归档）与第二轮（删除清理）均已于 2026-12-05 执行完。本文件留档，不再有待办。

## 背景

用户要求：可以删软链、可以整理归档，但**第一轮在原来位置留指针，第二轮再删**；未提交改动先按内容分开提交。

## 第一轮（已完成）

1. 分类落盘：`registry.tsv` 第 9 列 `origin`（原创 / fork / 附属 / 仅参考）+ `README.md`「按来源分类」段（`build.py` 生成）。
2. `pi-archimedes` 两个文档改动按内容分成两个 commit（`3c3ac4d` 0014 plan 死链、`20665c4` research 未跟踪文件链接）。
3. 删掉失效软链 `~/.pi/agent/local-packages/provider-manager`（目标目录早已删除；pi 1.8.0 dist 里 `rg local-packages` 零命中）。
4. `cache-invalidation.md` 搬进 `archive/`，原位留同名指针文件。

## 第二轮（已完成）

| # | 对象 | 动作 | 取证 |
|---|---|---|---|
| 1 | `~/pi-plugins/cache-invalidation.md` | 删指针 | 全盘 `rg` 零引用 |
| 2 | `~/pi-plugins/__pycache__/` | 删 | `build.py` 重跑即重建 |
| 3 | `~/.pi/agent/extensions/session-lock.ts.orig-20261204` | 搬 `archive/` | 零引用；且是**未入 git** 的重构前实现（`pi-session-lock` 首 commit `a7208e3` 已是 core.mjs 形态），所以留档不删 |
| 4 | `~/.pi/agent/extensions/subagent/config.json` | **不删**（原「待确认」） | 活的 pi-subagents 配置：`maxSubagentDepth: 3` + `fleetKeybindings`，被 AGENTS 规则 18 / `rules/subagents.md` / `memory/topics-pi-runtime.md` / 技能 `subagent-dispatch` 引用 |

## 明确不删（容易误伤）

- `~/pi-plugins/pi-budget` → `~/host-budget` 兼容软链：`~/host-budget/README.md:42` 写明有意保留。
- `sudo-ttl.ts`：`@pi-archimedes/sudo` 的**唯一加载方**（文件头写明，含上游 guard 死循环补丁）。
- 各 `legacy` 原位软链：记忆/技能/AGENTS.md/systemd 仍在引用（`pi-plugins legacy` 10/14 正常、0 条失效）。
- `~/.pi/agent/extensions/subagent/config.json`：见上表 #4。

## 验收

```bash
cd ~/pi-plugins && python3 build.py --check   # 无漂移
pi-plugins doctor                             # 整体正常
pi-plugins legacy                             # 无漏目标
```
