# Firefox 渲染细节（firefox-browser-prompt 的按需部分）

> 上面 system prompt 只留了判据；这些参数照抄即可。改完不需要重启 pi（运行中的会话即时生效），
> 除非改的是 `PI_FIREFOX_PROFILE` 这类进程环境变量。

## 1. 什么时候必须走本地渲染

- `web_fetch` / `web_search` 的 `provider="auto"` 会先用 API 后端（Firecrawl/Exa/Tavily/AnySearch/…），
  **都对同一域名失败**时才轮到本地 Firefox。想直接走本地：`provider="browser"`。
- 只需要「有 JS 才能出内容」的页面（SPA 渲染）或需要**登录态**的页面 —— 这两种 auto 也救不了，直接 `browser`。

## 2. 有头渲染（过 Cloudflare / 扫码登录 / 人工确认）

```bash
touch ~/pi-firefox/headed      # 切「有头真实渲染」：弹出真窗口，可人工点验证码/授权
# ...照常调用 web_fetch / web_search / browserfetch...
rm -f ~/pi-firefox/headed      # 用完切回无头（别忘了，否则后面每个抓取都弹窗）
```

- 标记文件是与扩展解耦的约定，**运行中的会话即时生效**，不用重启 pi。
- 没有图形会话时（纯 SSH/无 DISPLAY）有头渲染会失败：那种场合要用登录态，改用下面的 profile 方案。

## 3. 复用登录态

```bash
PI_FIREFOX_PROFILE=~/pi-firefox/profile    # 必须是 pi 进程的环境变量 → 改完要重启 pi
```

- 不设则每次都是**一次性临时 profile**，登录态不跨会话。
- 浏览器登录过之后 profile 目录会留 cookie/localStorage；敏感站点注意别把这目录同步/备份出去。

## 4. 脚本直驱（批处理 / 自己写循环）

```bash
node ~/.pi/agent/extensions/web-search/bin/browserfetch.mjs fetch <url> [--headed] [--timeout 45000]
node ~/.pi/agent/extensions/web-search/bin/browserfetch.mjs search '<query>' --limit 8
```

- 输出**单行 JSON**，直接喂 `jq`/python。
- `--timeout` 默认 45s；慢站在此基础上再放宽，但记得外层套 `timeout -k`。
- 这是 `web_fetch` 的同一后端，只是省掉模型侧的工具调用开销；一次抓很多页时更省。

## 5. 排障

| 现象 | 判据/处理 |
|---|---|
| 抓取返回空/超时 | 先 `--headed` 看是不是要人工过墙；再看 `~/.cache/pi-firefox/` 下的日志 |
| 提示找不到浏览器 | `which firefox`；本机 Firefox 缺失时装 `firefox`（不要装 Chromium 系，脚本只驱动 Firefox） |
| Cloudflare 一直挑战 | 有头 + 人工过一次，并在 `PI_FIREFOX_PROFILE` 里留 cookie |
| 会话里 memory 越跑越大 | 每次 fetch 都是新进程，通常不会；若自己写常驻 puppeteer 脚本则不受本说明约束 |

## 6. 明确不要做

- 不要尝试 Chromium / agent-browser / playwright / puppeteer：本机都没装，装也要额外几百 MB 且与既有脚本不兼容。
- 不要把 `~/pi-firefox/headed` 长期留着——有头窗口会抢用户屏幕焦点（本机对建可见窗口有硬规则）。
