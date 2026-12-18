# L1 — browser-skill（firefox-browser-prompt → 原生 skill）

## 改了什么

- 新建 `$HOME/.pi/agent/skills/research/firefox-browser/SKILL.md`：frontmatter `name: firefox-browser`、
  description 53 字符（含 网页/浏览器/WAF）、「何时用 / 何时不用」、`## 触发词`、常驻 3 行判据
  （`web_fetch` 读网页 / `web_search` 搜索 / `provider="browser"` 才走本地 Firefox）。
- 新建 `references/browser-details.md`（3828B，带目录，信息不丢：有头渲染、登录态、脚本直驱、排障、
  禁止 Chromium 系）。
- 可移植性：技能内所有路径改 `$HOME/...`，无用户名/主机名；
  过期路径 `~/.pi/agent/extensions/web-search/bin/browserfetch.mjs` → `$HOME/pi-plugins/web-search/bin/browserfetch.mjs`（已确认存在）。
- 原仓：README 顶部退役横幅（绝对路径 + 理由）、CHANGELOG `0.2.1 退役`；**未删** index.ts / browser-details.md。

## gate

```
  PASS  常驻判据含 provider=browser
  PASS  原仓 README 有退役横幅
  PASS  原仓 CHANGELOG 记退役
  SKIP  SKILL 被新会话正确注入（需重启/TUI 人工验）
== 汇总：PASS 9 / FAIL 0 / SKIP 1 ==
```

## commit

`c16dedd`（firefox-browser-prompt 仓，仅 README.md + CHANGELOG.md）。`~/.pi/agent` 未 git add/commit。

## 未决项

- SKIP 项需人工验：重启后新会话 description 可见、正文仅按需 read。
- 技能目录新生效依赖 L5 重生 `SKILLS-INDEX.md`；`settings.json` 摘除条目亦由 L5 完成。
