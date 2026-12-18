# L5 — ssot-wiring（L0 亲自做）

## 改了什么
- `settings.json`：摘除 `firefox-browser-prompt` / `pi-review-chain` / `pi-sub-view`（fork 本来不在 packages，只作 lock 的 node_modules 软链，L4 已删依赖）。备份 `settings.json.bak-20261206-native-remediation`。
- `registry.tsv`：4 行 install/status 标退役 + 文件头 2026-12-06 退役说明；lock 行升 0.7.1 并改写 fork 归属；follow 行去掉 pi-sub-view 依赖。
- `build.py`：来源分类与 group 表改用 active 行，新增「已退役（不再加载，仅留档）」段（否则退役项仍被当成活跃项目读）。
- 生成物：`pi-plugins refresh`（README/sessions.md）、`skills-index`（67 skills）、`pi-goose-sync`。
- `~/.pi/agent/bin/pi-sub-session` 注释改指 `/subagents-fleet`；`memory/topics-pi-tooling.md` 追加本次退役事实与「摘包必须同批清 settings」的教训。

## gate
```
  PASS  settings 已摘除 ×4
  PASS  registry 行标退役 ×4
  PASS  SKILLS-INDEX 含 firefox-browser / review-chain
  PASS  pi-plugins doctor 通过
  PASS  docs-health 0 FAIL
== 汇总：PASS 12 / FAIL 0 / SKIP 0 ==
```
全 lane 合跑：`PASS 43 / FAIL 0 / SKIP 3`。docs-health 最终：`0 FAIL / 0 WARN / 0 NOTE · 182 个文档 · 14 个项目`。

## 未决项
- 见 SUMMARY.md「SKIP」四条（TUI 冒烟、技能注入、真机 auto-fork、npm 发布）。
- `~/.pi/agent` 有大量本批之前就存在的未提交改动，本批只改文件未代为提交（避免把无关改动混进一次 commit）。
