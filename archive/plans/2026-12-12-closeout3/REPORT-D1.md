# REPORT D1 — pi-wechat-gateway 文档修正（批次 2026-12-12-closeout3）

改动面：`pi-wechat-gateway/skills/wechat-gateway/SKILL.md`、`pi-wechat-gateway/README.md`。
**未改源码**（只读 `src/router.ts` / `src/mcp.ts` / `src/config.ts` / `src/gateway.ts` / `src/queue.ts` 取真值）。

## 验收读数

- `bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh pi-wechat-gateway` → `PASS pi-wechat-gateway：A=PASS B=PASS C=PASS D=PASS`，exit 0（改前同读数）。
- `cd pi-wechat-gateway && npm test` → `tests 88 / pass 87 / fail 0 / skipped 1`（改前读数相同：87 pass / 1 skip）。

## 逐条对照

### B1（最高优先）`now` 的真实语义 — SKILL.md:15 → :26

原文：
```
| `wechat_send` | `text` + `slug`/`pid` 二选一，`priority`，`reply` | `priority` 默认 **`digest`**（免打扰窗口内排队），要立刻发用 `now`，`urgent` 永远发；`reply=true`（或 `urgent`）把该会话记为「最近提问」 |
```
新文：
```
| `wechat_send` | `text` + `slug`/`pid` 二选一，`priority`，`reply` | `priority` 默认 **`digest`**（多条合并成一条发）；**`urgent` 是唯一绕过免打扰的**（永远发）；`now` 只是「不合并、自己单独一条」，免打扰窗口（默认 23:40–07:30）内与 `digest` 一样排队——所以**别用 `now` 表达「立刻」**，它不报错也不发回执，只是被压到窗口结束；`reply=true`（或 `urgent`）把该会话记为「最近提问」 |
```

真值来源（`now` 到底等于什么，逐行确认，没有猜）：
- `src/router.ts:107-110` `shouldSend`：`if (priority === "urgent") return true; return !inQuietHours(...)` ⇒ **只有 urgent 绕免打扰**，`now`/`digest` 在窗口内一律 `continue`（`src/gateway.ts:223-224` 的 `if (!shouldSend(...)) continue;`）——即留在 outbox 等下一轮，不丢、也不报错。
- `src/router.ts:118` `priorityOf`：不认的值一律回落 `"digest"`（默认值真源）。
- `src/gateway.ts:227-231`：`priority === "digest"` 才进 `digests[]` 合并，其它（`now`/`urgent`）走 `sendOne` **单独一条**。⇒ `now` 与 `digest` 的**唯一**区别是「不参与 digest 合并」，与「立刻」无关。
- `src/mcp.ts:125`：成功只回 `已入队（slug=…, priority=…）：<file>` ⇒ 没有回执，也没有「会被压到窗口结束」的提示（任务里「不报错不回执」的代码依据）。
- `src/mcp.ts:121` `requiresReply: args.reply === true || priority === "urgent"` ⇒ `urgent` 自带「最近提问」，`now` 不带（原文该半句正确，保留）。
- `src/mcp.ts:72` 工具 schema 的描述本身就写「默认 digest：免打扰窗口内排队，urgent 永远发」（没有把 `now` 说成立刻，与 src 一致）。
- 免打扰默认窗口：`src/config.ts:127-128`（`23:40` / `07:30`）。
- 测试侧独立确认：`test/router.test.mjs:54` `assert.equal(shouldSend("now", 2 * 60, q), false)`。

### A1+A2 前置段 + 悬空 `mcp.json` — SKILL.md:11 → 新增 :11-21

原文（删）：
```
## 三个工具（MCP server 名 `wechat`，见 `mcp.json`）
```
新文（新增「前置」段，标题去掉悬空引用）：
```
## 前置（这两步没做，下面三个工具一个都不存在）

本 skill 只是**说明书**：`pi install npm:pi-wechat-gateway` 把这份说明交给模型，**服务本体不随之安装**。

1. 装服务本体：`npm i -g pi-wechat-gateway`（Node ≥ 22.19）→ `pi-wechat-gateway install`（写 systemd user
   单元）→ `pi-wechat-gateway login`（首次扫码）→ `loginctl enable-linger $USER`（不启用则退出登录即停）。
   没有可用的 systemd user 会话时 `install` 直接拒绝（退出码 4），改用 `pi-wechat-gateway run` 前台跑。
2. 接进 MCP：把 `"wechat": { "command": "pi-wechat-gateway", "args": ["mcp"] }` 写进宿主的
   `~/.pi/agent/mcp.json` 的 `mcpServers`。**这个文件不由本包提供、也不自动生成**，要自己写；完整片段在
   包根 `README.md` 的「MCP server（stdio）」一节。

## 三个工具（MCP server 名 `wechat`）
```

`mcp.json` 是什么（仓内 `rg -n 'mcp\.json' pi-wechat-gateway` 的结果）：
- 包内**没有**这个文件：`package.json.files` = `bin/src/systemd/docs/README.md/CHANGELOG.md/LICENSE/skills`，磁盘上也不存在。
- 命中只有三处说法：`README.md:104`「写进 `~/.pi/agent/mcp.json` 的 `mcpServers`，由 L0 接线」、`src/config.ts:65` 注释里的历史配置、`bin/*.mjs:18` 的报错文案「或在 mcp.json/unit 里把 command 指到那样的 node」，加 `CHANGELOG.md` 两处历史条目。⇒ 真值是**宿主侧手写文件**，没有生成器。故改写为真实路径 + 明说「不由本包提供、也不自动生成」，并指回 README 的完整片段。

真值来源：`README.md:12-31`（`npm i -g` + `install` + `enable-linger` 三步）、`README.md:43-44`（无 systemd user 会话 ⇒ `install` 退出码 4、退路 `run`）、`README.md:104-111`（`~/.pi/agent/mcp.json` 片段）、`package.json:files`、`src/config.ts:127` 附近的 `PI_WECHAT_SYSTEMD` 语义（README:179 同）。

### A2 同类悬空引用（`docs/`）— SKILL.md:34 → :45

原文：
```
细节（配对、路由前缀、TLS、安卓/桌面接法）看包根 `README.md` 与 `docs/`；本 skill 只留入口与判据。
```
新文：
```
细节（配对、路由前缀、环境变量、TLS、安卓/桌面接法）看包根 `README.md`（`docs/` 里只有一张 `demo.png`）
与 `CHANGELOG.md`；本 skill 只留入口与判据。
```
真值来源：`ls pi-wechat-gateway/docs/` = 只有 `demo.png`（GATE-V2-GAPS §0 的前提纠正，本机实查一致）。

### E1 入站标签 — README.md:144-145、:151-152（改 README，SKILL 本来就对）

原文：
```
前缀只有 `【微信】`（落点会话本身就是按 slug 路由出来的，正文里再带 slug 是噪音）；
...
| 正常（≤10 分钟） | `【微信】跑一下测试` |
| 压了超过 10 分钟（没人拉 / 网关停机后补回） | `【微信·积压 3 小时（12-04 09:00 发出）→ 先确认是否仍要执行】跑一下测试` |
```
新文：
```
前缀是 `【pi:wechat:in】`（`src/router.ts` 的 `INBOUND_TAG = notifyTag("wechat", "in")`；落点会话本身就是按 slug
路由出来的，正文里再带 slug 是噪音）；
...
| 正常（≤10 分钟） | `【pi:wechat:in】 跑一下测试` |
| 压了超过 10 分钟（没人拉 / 网关停机后补回） | `【pi:wechat:in-stale】 积压 3 小时（12-04 09:00 发出）→ 先确认是否仍要执行：跑一下测试` |
```
真值来源：`src/router.ts:24` `INBOUND_TAG = notifyTag("wechat","in")`；`:58` 正常件 = `` `${INBOUND_TAG} ${body}` ``（标签后**有空格**）；`:59` 积压件 = `` `${notifyTag("wechat","in-stale")} 积压 ${ageText(age)}（${stampText(sent)} 发出）→ 先确认是否仍要执行：${body}` ``。契约测试：`test/router.test.mjs:107-115` 直接断言 `【pi:wechat:in】` / `【pi:wechat:in-stale】`。

### B4（读数过期）— README.md:281

原文：
```
  回归门禁 `test/config.test.mjs` 三条（默认值 / 覆盖 / 空串与非法值）。
```
新文：
```
  回归门禁 `test/config.test.mjs`（现 8 条，含默认值 / 覆盖 / 空串与非法值三组）。
```
真值来源：`grep -c '^test(' pi-wechat-gateway/test/config.test.mjs` = **8**（第 43/105/116 行正好是「默认值 / 覆盖 / 空串与非法值」那三组，没有删除，所以原文的「三条」是缩水读数而不是错项）。

### B5（版本过期）— README.md:38-40

原文：
```
`npm publish` 本包会让安装态下 `pi-wechat-gateway mcp` 崩在 `Cannot find package 'mcp-stdio-server'`、
所有子命令崩在 `Cannot find package 'pi-plugin-kit'`。npm 上的 0.5.0 还不带 `pi-plugin-kit`，所以本地抬到了
0.6.0（抬版本才能重发）。
```
新文：
```
`npm publish` 本包会让安装态下 `pi-wechat-gateway mcp` 崩在 `Cannot find package 'mcp-stdio-server'`、
所有子命令崩在 `Cannot find package 'pi-plugin-kit'`。当前 `0.8.4` 的 `dependencies` 就是这两个的精确 pin
（`mcp-stdio-server` 0.2.2 / `pi-plugin-kit` 0.5.0，无 `^`）；要换版本就同步改 `package.json` 与这里的读数。
```
真值来源：`pi-wechat-gateway/package.json` `version=0.8.4`、`dependencies.mcp-stdio-server=0.2.2`、`dependencies.pi-plugin-kit=0.5.0`（均为无 `^` 的精确版本）；`../pi-plugin-kit/package.json`=0.5.0、`../mcp-stdio-server/package.json`=0.2.2 与 pin 一致。

## 没做的（明确边界）

- C1/C2（SKILL 里 `outbox/`、`inbox-queue-read/` 裸相对路径缺 `<stateDir>` 锚点）不在 D1 三条内，未改。
- `README.md:268` 的「入站只带 `【微信·<slug>】` 没有时间」是 **2026-12-05 故障复盘里的过去态**（描述被修掉的那个 bug 的根因），不是现在时，故保留；若后续要求「全仓不要再出现 `【微信】` 字样」再统一处理。
- 未改 `CHANGELOG.md`（本 lane 只许两个文件）；CHANGELOG 顶部「未发布（文档）」段可由父会话在提交时补一行。
- 不 commit。
