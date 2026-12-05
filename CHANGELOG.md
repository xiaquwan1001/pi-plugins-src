# Changelog

## 0.2.0 — 2026-12-05

- 补上本仓的第一批**行为测试**（16 条，`npm test`）：错误分类、候选排序、解析、格式化，
  以及用假 curl 跑通 firecrawl 的 search/fetch 成功与失败路径。此前 2140 行、0 测试。
  `test/ts-resolve.mjs` 是一个 `node:module` 解析钩子，让 `node --test` 能直接吃 `.ts` 源码
  （源码沿用 ESM 的 `./providers.js` 写法，pi 打包时解析到 `.ts`，Node 原生不做这个映射）。
- 修 **WAF 的 403 被当成配额问题**：`classifyFailure` 原本只对 401/402/429 做状态码优先，
  403 落到关键词匹配，而 `httpHint(403)` 的文案里自带 "quota" ⇒ Cloudflare 的
  「Just a moment...」被判成 quota、不被记住域名、不会自动改走渲染器/代理后端。
  现在 403 先看内容里的挑战特征，没有才是真·密钥失效。
- `package.json` 补 `scripts.test` / `scripts.validate`（此前没有）。

## 0.1.1

- 多后端搜索/抓取 + 本地 Firefox 渲染兜底；失败分类后重排候选（Plan B/C）。
