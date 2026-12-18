# REPORT C1 — 提示一致性（lane C1，2026-12-12-closeout2）

范围：只改提示文本 / README 文案，**没有**动任何 if/分支/默认值。**未 commit**。

## 0. 前提核验（先确认再动手）

- `browser` 确实是可选 provider，不是文档臆造：
  - `web-search/tools.ts:27` `PROVIDER_IDS = ["auto","firecrawl","brave","exa","tavily","brightdata","anysearch","browser"]`（`web_search`/`web_fetch` 的 `provider.enum` 都是 `[...PROVIDER_IDS]`，`tools.ts:41`/`60`）；
  - `web-search/providers.ts:469` `id: "browser"`，`providers.ts:509` 注册表末尾；`capabilities: { search: true, fetch: true }`（`providers.ts:474`）；
  - `web-search/test/mcp-server.test.mjs:120` 断言 enum 含 `browser`。
  ⇒ **前提成立**，按任务执行。
- 任务写的行号 `index.ts:78` 实际是 **:77**（`promptSnippet` 行）；CLOSEOUT §5.1 写的 `src/index.ts:77` 路径也不对（本包是 `web-search/index.ts`，没有 `src/`）。行号/路径记在这里，不改任务语义。

## 1. web-search：provider 列表三处对齐（已改）

对齐口径：**集合 = {firecrawl, brave, exa, tavily, brightdata, anysearch, browser}，顺序 <-> 显示名固定为
Firecrawl / Brave / Exa / Tavily / Bright Data / AnySearch / Firefox**，即沿用 `WEB_SEARCH_DESCRIPTION` 的显示名体系
（它本来就用 "Bright Data"、"Firefox"），README 表用 `id | label` 两列承载同一映射（`browser` ↔ `Firefox (headless)`）。

| # | 位置 | 改前 | 改后 |
|---|---|---|---|
| 1 | `web-search/index.ts:77` `promptSnippet` | `…across configured providers (Firecrawl/Brave/Exa/Tavily/Bright Data/AnySearch)` | `…across configured providers (Firecrawl/Brave/Exa/Tavily/Bright Data/AnySearch/Firefox)` |
| 2 | `web-search/tools.ts:78` `WEB_SEARCH_DESCRIPTION` | `(Firecrawl, Brave, Exa, Tavily, Bright Data, AnySearch, Firefox)` | **未改**（本来就全，作为对齐基准） |
| 3 | `web-search/README.md:21` 后端表 | `\| browser \| Firefox (headless) \| ✅ \| ✅ \| no — local fallback \|` | **未改**（本来就有，行序与上面一致） |
| 4 | `web-search/index.ts:5` 模块头注释（同一份 provider 列表，D 类同源） | `…Firecrawl / Brave / Exa / Tavily / Bright Data / AnySearch` | 追加 ` / Firefox` |

补充：`promptGuidelines`（`index.ts:82`）本来就有 `pass provider='browser' to force it immediately`，所以「Firefox」显示名 ↔ `browser` 枚举值的桥在同一个工具的 guideline 里；`web_fetch` 的 snippet 亦已写 `Firefox fallback`（`index.ts:100`）。

未改但相关（集合本来就全，仅命名是 "local Firefox"）：`web-search/mcp-server.mjs:92`、`web-search/package.json:4`。见 §4 残余 R2。

## 2. 其余 12 包扫描：真实矛盾/漏项（只改文本）

扫描方式：`rg -n 'promptSnippet|promptGuidelines' <pkg> --glob '!node_modules'` + 各包 `registerTool/registerCommand` 的 `description`
与 README 的能力表/默认值表逐条对照。

### 2.1 已修（2 处，都是文本，不改行为）

| 包 | 位置 | 矛盾 | 处置 |
|---|---|---|---|
| context-meter | `context-meter/README.md:13` | README 写「**本包不自带任何提示词**」，而代码确实注册了 `description` + `promptSnippet` + 1 条 `promptGuidelines`（`extensions/pi-context-readout.ts:152-158`）。真实设计意图是「prompt 里不写数字/阈值」，不是「没有提示面」 | 改成：「工具自带的那点提示面（`description` / `promptSnippet` / 一条 guideline）只说『要数字就调 `context_usage`』，不含任何阈值百分比；也不要求你在 `AGENTS.md` 里登记」 |
| pi-auto | `pi-auto/src/units/bg/index.ts:310` `promptGuidelines[1]` | 提示里写「命令里必须自带 `timeout -k`（**硬规则 14**）」——「硬规则 14」是本机私人 rules 编号，随 npm 发出去的提示里没人能解析（同批次 `pi-wechat-gateway` 已因同类问题清掉过「硬规则 2」，见其 `CHANGELOG.md:6`）；且与 README `:50` 的口径有张力：README 说工具自己有 6 h 超时保底，所以「写漏 `timeout -k` 也不会永久挂住」 | 改成「命令里自带 `timeout -k`（给命令自己一条先 TERM 后 KILL 的硬上限）」——保留建议、去掉本机编号、不再与 README 的保底口径打架 |

### 2.2 逐包结论（无矛盾，未改）

| 包 | 提示面 | 结论 |
|---|---|---|
| pi-agent-handoff | `extensions/pi-agent-handoff.ts:195-199` | 一致：guideline 的「brief 优先于 done/todo/human」「三段全空 ⇒ no-brief 拒绝」「terminate 本轮结束、丢进程内排程、后台 async subagent 跟过去」分别对应 README `:53-60`/`:70`；README `:79-80` 也点名本包带 `promptSnippet`+skill |
| pi-auto（timer） | `src/units/timer/index.ts:236-240` | 一致：「最长 7 天」= `src/units/timer/store.ts:20` `MAX_TIMER_MS = 7*86400000`；「跨天用 systemd timer + mailbox-send」= 工具返回文案 `:313` |
| pi-auto（bg） | `src/units/bg/index.ts:307-312` | 默认值一致：guideline 里的 `${DEFAULT_BG_TIMEOUT_MS/3_600_000} h` 渲染成 **6 h**，与 README `:184` `PI_AUTO_BG_TIMEOUT_MS` 默认 `21600000`(6 h) 一致；「会话被 kill ⇒ 唤醒丢失、下次 `list` 收货」= README `:50` `bg-lost` |
| pi-auto（switch） | `src/units/session/switch.ts:69-75` | 一致：「无人值守会话默认已开」= README `:170` `PI_AUTO_DEFAULT_ON` 默认 `1`；「交棒唯一入口 = `session_handoff`，`action:"handoff"` 只是 deprecated alias」= README `:48`/`:235` |
| pi-reload-queue | 只有 `description`（`extensions/pi-reload-queue.ts:126-134`），**无** snippet/guidelines | 一致：「重载后 pi-auto 在 `session_start` 重排 idle，默认 5 分钟、当天有界，不是立刻续轮」= README `:19-20`/`:101-105` |
| pi-wechat-gateway | 只有 MCP 工具 `description`（`src/mcp.ts:64-78`），无 snippet/guidelines | 一致：`priority` 默认 `digest` = `src/router.ts:117-119` `priorityOf` 兜底；「urgent 永远发、now/digest 免打扰窗口内排队」= README `:193` |
| mcp-stdio-server | 无工具注册 | 库（`library-only`），无提示面 ⇒ N/A |
| pi-plugin-kit | 无工具注册 | 库 ⇒ N/A |
| pi-file-write-guard | 无工具注册（`pi.on("tool_call")` 钩子，`extensions/write-guard.ts:195-312`） | 无提示面 ⇒ N/A（description/README 的「block by default」已在第一批对齐） |
| pi-hub-status | 只有人工 `/hub` 命令（`:46`） | 人看的命令 description，不是模型提示 ⇒ N/A |
| pi-mailbox | 只有人工 `/mailbox` 命令（`index.ts:394`） | 同上 ⇒ N/A |
| pi-session-integrity | 只有人工命令（`src/commands.mjs:120-188`） | 同上 ⇒ N/A |
| pi-undo | 人工 `/undo` 命令 + `alt+u` 快捷键（`extensions/undo.ts:127-139`） | 同上 ⇒ N/A |

## 3. 验证读数

- `bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh all` → **PASS=13 FAIL=0 SKIP=0**（改动后重跑，与改前同）。
- `cd web-search && npm test` → **49 pass / 0 fail**（改前 49，同读数；`mcp-server.test.mjs:120` 的 enum 断言仍绿）。
- `cd context-meter && npm test` → **15 pass / 0 fail**（同改前）。
- `cd pi-auto && npm test` → **148 pass / 0 fail**（同改前；`pi-auto.test.mjs:827-830` 的「prompt 面无 `action:"handoff"`、必含 `session_handoff`」断言仍绿）。
- `git status --short`：仅 3 个已改文件被修改（`context-meter/README.md`、`pi-auto/src/units/bg/index.ts`、`web-search/index.ts`），无暂存（`git diff --cached` 空）。

## 4. 残余（未在本 lane 做）

- **R1（口径风险，已缓解但未消除）**：`web_search` 的 `promptSnippet` 用显示名「Firefox」，枚举值是 `browser`。桥在 `promptGuidelines` 最后一条（`provider='browser'`）。若父会话偏好 id 命名，可把三处统一成 `browser`（需同时改 `WEB_SEARCH_DESCRIPTION` 与 README 表头口径）——那属于命名体系切换，不在本 lane 自作主张。
- **R2**：`web-search/mcp-server.mjs:92`（"local Firefox"）与 `web-search/package.json:4`（"a local Firefox renderer as the blocked-page fallback"）已含 browser 语义，只是措辞是 "local Firefox"；不在任务点名的三处内，未动。
- **R3**：`pi-auto/src/units/bg/index.ts:309` 的示例命令 `timeout -k 60 9600 bash tools/…` 里的 `tools/…` 是本机仓约定路径（非 `~/`、非 `/home/x`，D 类不命中），未改；如果父会话要「示例不假设仓布局」，这是下一批的事。
- **R4**：13 包里 `promptSnippet`/`promptGuidelines` 只存在于 4 个包（context-meter、pi-agent-handoff、pi-auto×3、web-search），其余 8 个包没有提示面 —— 这一轮「提示 vs README」检查到那里就是 N/A，不是漏查。
