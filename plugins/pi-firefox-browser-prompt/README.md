# pi-firefox-browser-prompt

**本机只有 Firefox。** 这个扩展向 system prompt 注入两行判据，并把真正的操作细节留在按需读取的
`browser-details.md` 里 —— 避免每个会话每一轮都为「可能用不上的浏览器细节」付费。

## 常驻段（就这么多）

```
浏览器（本机仅 Firefox，无 Chromium/agent-browser/playwright）：`web_fetch` 读网页、`web_search` 搜索；
`provider="browser"` 才走本地 Firefox 渲染（WAF/必须 JS 时）。
有头渲染、复用登录态、脚本直驱、超时与排障：需要时读 `<npm 或软链位置>/browser-details.md`。
```

路径由 `import.meta.url` 现算，所以软链加载（`~/.pi/agent/extensions/firefox-browser-prompt`）和
`pi install npm:pi-firefox-browser-prompt` 两种形态都指向真实文件。

## 按需部分（`browser-details.md`）

1. 什么时候必须走本地渲染（auto 全失败 / SPA / 登录态）；
2. `touch ~/pi-firefox/headed` 切有头过 Cloudflare、扫码、人工点确认；用完 `rm -f`；
3. `PI_FIREFOX_PROFILE=~/pi-firefox/profile` 复用登录态（进程环境变量 ⇒ 改完重启 pi）；
4. `browserfetch.mjs fetch|search` 脚本直驱（单行 JSON，批量抓取更省）；
5. 排障表 + 「不要装 Chromium 系」的边界。

设计与取舍见 2026-12-05 那次改动：原文 500 字整段常驻 → 两行判据 + 一次 `read`。

## 安装

```bash
pi install npm:pi-firefox-browser-prompt
# 或本机开发
ln -s ~/pi-plugins/firefox-browser-prompt ~/.pi/agent/extensions/firefox-browser-prompt
```

## 测试

```bash
npm test   # 常驻段长度上限、细节文件存在性、注入只有一段
```

`browser-details.md` 的内容是给模型读的操作说明，改它不用改代码；只有判据本身变了才动 `index.ts`。
