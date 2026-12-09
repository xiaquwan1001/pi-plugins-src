# w3 LANE —— 12 个 workspace 的源码/测试/文档/元数据去本机数据

分支：`/home/xuqianhui/pi-plugins` HEAD（`de9d95b`）+ 本 lane 工作树改动。**未 commit、未 bump 版本号**。
边界：12 个包目录里的所有文件；**未碰 `*/docs/*.png`**（w4 重渲染）、`scripts/`、`bin/`、`build.py`、`.pi/plans/*`
（除本文件）；`registry.tsv` 只改了 3 处「用例 N」数字。

## 一页数字

| 项 | 读数 |
|---|---|
| 采纳条目 | A1：**19/19 全部落地**（含 A1-07 删 CI 文件）· A4：A4-02/03/04/05/07/08 · 追加：A3-02、A3-03、A3-08（L0 中途加派） |
| 改动文件 | **49**（47 改 + 2 新增：`mcp-stdio-server/LICENSE`、`pi-auto/test/audit-home.test.mjs`）+ `registry.tsv` 3 处数字 |
| 用例数变化 | pi-mailbox 66 → **69**（+2 双根、+1 boot 标记）· pi-auto 111 → **112**（+1 审计归约）· pi-wechat-gateway 87 → **88**（+1 legacy dir 口径）；其余 9 包不变 |
| 12 包 `npm test` | **全绿**：90 / 15 / 72 / 43 / 69 / 112 / 14 / 49 / 88 / 18 / 23 / 19，`fail=0` |
| `npm run typecheck` | **rc=0** |
| `node scripts/prepublish-scan.mjs` | **block=0**，advisory=60（53 `agent-dir` + 7 `external-project`，全部为 L0 白名单内） |
| `bash scripts/check-release-face.sh --tests` | **pass=12 fail=0** |
| 阴性控制 | A1-08 双根、A1-12 `PI_HUB_BOOT` 各做一次「改坏 ⇒ 红 ⇒ 还原 ⇒ 绿」，均按预期 |
| 残余 `/home/xuqianhui|xuqianhui|Qinghuan Xia|ustc-pool|dsf|wxid_` 命中 | **0 处真值**（6 行命中全是合法项，见 §四） |

## 二、逐条落地

### A1-06（P2）—— `pi-wechat-gateway/test/state.test.mjs`

两条真 `getUpdates` buf（含两个真 bot accountId + 真 message-id 摘要）换成**按线上结构复刻的假样本**：
`OLD_BUF` / `NEW_BUF` 仍是 base64 的 proto（`\n\x10\x08\x02…\x12:<acct>@im.bot:<msgid>`），账号换成
`deadbeef0001` / `fee1dead0002`（12 hex，`botOfCursor` 的判据 `[0-9a-f]{6,}@im\.bot` 一字未改）。
注释改成「按线上结构复刻的假样本……不是真账号」。断言同步（`botOfCursor(OLD_BUF) === "deadbeef0001"`）。

### A1-08（P2，hub 已确认）—— 附件白名单双根

`pi-mailbox/src/attachments.ts`：`uploadsDir(env): string` → **`uploadsDirs(env): string[]`**

- `PI_HUB_UPLOAD_DIR` 设了 ⇒ `[path.resolve(它)]`（单根，hub 显式 export 后的形态）；
- 未设 ⇒ `[<agentDir>/uploads, <home>/.cache/pi-hub/uploads]` —— 前者本包新默认（`agentDir()` 走
  `pi-plugin-kit`，即 `PI_CODING_AGENT_DIR` ‖ `<home>/.pi/agent`），后者旧根，**只作兼容读**。
  `home` 取 `env.HOME` 优先（与 `agentDir()` 同口径，单元能在一份临时家目录里同时造出两个根）。
- `resolveAttachment()` 的白名单判断改成 `[mailboxRoot(), ...uploadsDirs()]`。

`pi-mailbox/contract.md` §2 写清「双根 + 待 hub 显式 export 后收敛」，`CHANGELOG` 记 `Changed（兼容读）`。
新增用例（`test/attachments.test.mjs`）：

1. 未设 env ⇒ `<agentDir>/uploads` 与 `~/.cache/pi-hub/uploads` 里的图片都进 content 数组，根外仍
   `outside-allowlist` 降级；
2. 设了 env ⇒ 只剩它一个根（旧根降级）。

### A1-12（P3 + 跨仓契约）—— boot 标记

- `pi-agent-handoff/src/config.ts`：`BOOT_ENV` 加 `PI_HUB_BOOT`（现在五个名字），新增 `isBootMarker()`：
  `PI_HUB_BOOT` **只认字面量 `"1"`**（开关位），其余四个历史名「非空即真」。原注释指向不存在的
  `pi-auto/src/contract/paths.ts:isBootSession`，改成陈述本包判据 +「其余四个是历史读侧兼容名，无生产者」。
- `pi-mailbox/index.ts`：presence 的 `boot` 同步认 `PI_HUB_BOOT === "1"`；
  `bootSession = PI_BOOT_SESSION_ID ?? (PI_HUB_BOOT === "1" ? "hub-boot" : null)`（口径写进注释与 contract）。
- `pi-mailbox/contract.md`：新增「**boot 标记表**」（env / 生产者 / `boot` / `bootSession` 四列）。
- 用例：`pi-agent-handoff/test/handoff.test.mjs` 五个名字逐个命中 + `PI_HUB_BOOT=0|yes` 不算标记；
  `pi-mailbox/test/presence.test.mjs` 新增三条断言（无标记 ⇒ `false/null`、`PI_HUB_BOOT=1` ⇒ `true/"hub-boot"`、
  `PI_BOOT_SESSION_ID` 优先）。`test/harness.mjs` 的 `BOOT_ENV` 同步。

### A1-09 / 10 / 11 / 13 / 14 / 15 / 16 / 17 / 18 / 19 —— 文案与注释

| id | 落地 |
|---|---|
| A1-09 | `pi-auto/README.md:7-9`：`boot-sessions.json` + `~/.config/systemd/user/pi-hub-boot.{service,timer}` → 「**启动方**的事……会话清单与定时器由启动方自己配置」；`hub 拉起` → `启动方拉起`。`extensions/pi-auto.ts`、`src/units/boot/index.ts`（含「闸一/闸二」注释）、`src/contract.ts` 同步中性化 |
| A1-10 | `pi-wechat-gateway/src/config.ts` `hubSlug` 默认 `"hub"` → **`"inbox"`**，`src/router.ts` 兜底字面量同步；**确认 `hubSlug` 只当桶名**（`routeInbound` 的 `slug` → `stateDir/inbox-queue/<slug>/`，无判据依赖它）；README 数据流/历史条目/「等 P2b」都改；CHANGELOG 记 `Changed（默认值不兼容）` |
| A1-11 | `pi-mailbox`：`contract.md:34,149` `任意脚本（boot-agents、watchdog、手工 nudge）` → `托管会话的启动器`；`README.md:33`、`index.ts:24`、`bin/mailbox-send`（含**用户可见 stderr** `:265` 与 `:5,14,55`）里的 `nudge.sh` → 「启动器自己的通道」 |
| A1-13 | `pi-reload-queue/README.md`：本机安装布局（`~/.pi/agent/install/releases/1.8.0/node_modules/…`）→「已核对 pi 1.8.0（与仓内 `node_modules` 同版本）」，并标明后面 `dist/…:2836/2885/5614/3138` 只对应 1.8.0 |
| A1-14 | `context-meter/README.md`：删私有 pool 名（`dsf`/`dsf2`/`glm`）与「本机池声明 1,000,000」→「以你自己 provider 的 `contextWindow` 为准，`262,144` 与 `1,000,000` 两档都常见」；`:11` 的本机百分比样本改成量级表述 |
| A1-15 | `pi-session-integrity/README.md`：`4533 个会话 / 2.3 GB`、`4561 个目录 / 2.3 GB`、`成本是 2.3 GB` → 「数千个会话 / GB 级」；CHANGELOG 的历史实测数字按裁决**保留** |
| A1-16 | `pi-auto/src/policy/error-class.ts`：删「本机网关就是 litellm」 |
| A1-17 | `pi-auto/extensions/pi-auto.ts:108`（`本机 947 → 940 死` → 「实测样本里绝大多数是死件」）· `src/units/session/settle.ts:34`（`本机 5000` → 「第三方默认 5 s 量级」）· `test/pi-auto.test.mjs:1174`（`（本机 5000）` → `（5000）`） |
| A1-18 | `pi-mailbox/src/gc.ts`：删 `实测 576 个死目录` / `138 份里只有 8 个 pid 活着` / `实测 309 个目录 / 0 文件`，只留结论；`pi-session-integrity/CHANGELOG` 计数按裁决保留 |
| A1-19 | `context-meter/README.md:19`（`2026-12-08 审计 §1.3` 删）· `pi-wechat-gateway/README.md:279`（`等 P2b` 删）。源码注释里的 `审计 §x.y` 按 PLAN「明确不做 4」**未动** |

### A1-07 —— 删 `pi-file-write-guard/.gitlab-ci.yml`

`git grep` 确认仓内零引用（`grep -rn gitlab $(git ls-files)` 只命中它自己），CI matrix 已覆盖同一 job。文件删除。

### A4-03 / 04 / 07 / 08（+ A3-02）—— 发布面元数据

| 项 | 落地 |
|---|---|
| A4-03 | 新增 `mcp-stdio-server/LICENSE`（MIT，与其它 11 包同文）+ `files` 加 `LICENSE` |
| A4-04 | `context-meter/package.json`、`web-search/package.json` 的 `files` 加 `docs`（README 首行引 `docs/demo.png`）|
| A4-07 | `pi-file-write-guard/package.json` 补 `"author": "Qianhui Xu"`；`pi-mailbox`、`web-search`、`mcp-stdio-server`（A3-02）的 `files` 显式列 `LICENSE` |
| A4-08 / A4-06 部分 | `pi-file-write-guard`、`web-search` 的 `peerDependencies["@earendil-works/pi-coding-agent"]` `"*"` → `">=1.8.0"`（`typebox` 的 `*` 不动，那是另一个包） |

**超清单一处（请 L0 复核）**：`context-meter/package.json` 的 `files` 我也补了 `LICENSE` —— 它与 A4-07 判据
（「`files` 显式列 LICENSE」）同类，且同样原本缺；A4 表里漏列了这一包。不想要的话删一行即可。

`npm pack --dry-run --json` 复验（5 个受影响的包）：`LICENSE` 全在清单里；`context-meter`/`web-search` 多了
`docs/demo.png`。

### A4-05 —— LICENSE 署名统一

`pi-file-write-guard/LICENSE`（`xuqianhui`）与 `web-search/LICENSE`（`Qinghuan Xia`）→
`Copyright (c) 2026 Qianhui Xu`；其余 9 份未动（本来就是这个形态）。新补的 `mcp-stdio-server/LICENSE` 同文。

### A3-02 / A3-03 / A3-08（L0 中途加派）

- **A3-02**：见上表（`web-search` / `mcp-stdio-server` 的 `files` 显式列 `LICENSE`）。
- **A3-03**：公开文档里**裸项目名**中性化（**env 名 `PI_HUB_UPLOAD_DIR` / `PI_HUB_BOOT` 一律保留**）：
  `pi-mailbox/CHANGELOG.md`（0.7.4 段与 0.7.0 段的「pi-hub」）、`contract.md`（「pi-hub 上传目录」→
  「外部 hub 项目的上传目录」/「外部消费方」）、`pi-session-integrity/README.md:25,195` 与 `CHANGELOG.md`
  （4 处 `pi-hub` → 「外部 hub 项目 / 外部 hub 消费方」）。
- **A3-08**：`pi-auto/src/kit/paths.ts` 的 `audit()` 增加 `$HOME` 前缀 → `~` 归约（`cwd`/`command`/`log` 等
  字段，递归覆盖嵌套对象/数组；非 HOME 路径与数字原样）。新增 `pi-auto/test/audit-home.test.mjs`：
  `~/proj`、`~/bin/run.sh`、`~/state/auto/audit.log`、`nested.dir/tags` 都归约，`/opt/elsewhere/proj` 与 `n`
  不动，且整行不含 `home` 字面量。

## 三、改坏必红的阴性控制（实测）

| 控制 | 注入 | 结果 | 还原后 |
|---|---|---|---|
| A1-08 双根 | `uploadsDirs()` 未设 env 时只返回旧根（删掉 `<agentDir>/uploads`） | `pi-mailbox` **fail=1**：`未设 PI_HUB_UPLOAD_DIR：白名单是双根……` | **pass=69 fail=0** |
| A1-12 PI_HUB_BOOT | `BOOT_ENV` 删掉 `"PI_HUB_BOOT"` | `pi-agent-handoff` **fail=1**：`isBootSession: 五个 boot 标记……` | **pass=90 fail=0** |

## 四、残余命中逐条解释（复扫命令见下）

```bash
git ls-files -z <12 包> | xargs -0 grep -nP '/home/(?!me|u|user|you)|xuqianhui|Qinghuan Xia|ustc-pool|\bdsf\b|\bwxid_'
```

| 命中 | 为什么合法 |
|---|---|
| `pi-wechat-gateway/README.md:106` `/home/<you>/.pi/wechat` | 占位符（`<you>`） |
| `pi-wechat-gateway/test/unit-render.test.mjs:2,31,42` 的 `/home/` | **闸门判据本身**（渲染结果不许含家目录字面量） |
| `xuqianhui` / `Qinghuan Xia` / `ustc-pool` / `dsf` / `wxid_` | **0 处** |

`prepublish-scan` 的 60 条 advisory 全部在白名单内：53 `agent-dir`（`~/.pi/agent/<产品目录>`）+ 7
`external-project`，后者逐条：`pi-mailbox/src/attachments.ts:55`（`~/.cache/pi-hub/uploads` 兼容根的字面量）1 条 +
`pi-auto` 6 条（`README.md:7`、`extensions/pi-auto.ts:8`、`src/units/boot/index.ts:2` 的「例如外部 hub 项目的
`pi-hub boot`」与 `CHANGELOG.md:58,101,129` 的历史条目）—— 全部是契约性公开项，PLAN 裁定表 A4-09 已登记。

## 五、需要 L0 知道/裁定的事

1. **w1 新规则把 3 处旧插件路径判 block，我在本包内修掉**：`prepublish-scan` 的 `creds-split` 规则命中
   `pi-wechat-gateway` 三处「`os.homedir()`/`HOME` + `.pi/agent/wechat-assistant`」拼接（旧插件凭据/游标）。
   A1 原本判它们 NOT-A-FINDING（是公开上游插件的迁移来源），但门禁要求 block=0 ⇒ 我把三处收成**一个口径**
   `legacyPluginDir()`（`PI_WECHAT_LEGACY_DIR` 优先，否则 `agentDir()` + `wechat-assistant`，`agentDir` 来自
   `pi-plugin-kit`）。**行为差异**：现在会认 `PI_CODING_AGENT_DIR`（此前不认）；默认布局下完全等价。
   若 L0 认为「不该为过门而改行为」，回退这一处即可（3 文件 + 1 用例），但门会回到 block=3。
2. **A3-03 与 PLAN「明确不做 2」的边界**：我只中性化了 A3 点名的文件；`pi-auto` 仍写
   「启动方（例如外部 hub 项目的 `pi-hub boot`）」，`pi-mailbox` 仍写 `~/.cache/pi-hub/uploads` 路径字面量
   （真实目录名）。这两类保留 ⇒ 扫描面留 7 条 advisory。
3. **`reason: "hub"` 保留**：`pi-wechat-gateway/src/router.ts` 的 `Route.reason` 有 `"hub"` 字面量（日志/类型判别位，
   与桶名解耦）。A1-10 只要求改默认桶名，故未动；若要一并改，是 `router.ts` + `gateway.ts` 注释 + 1 条用例。
4. **CHANGELOG 结构**：10 个包加了 `## 未发布（2026-12-09 硬编码/本机数据整改；待 L0 统一发版号）` 段，
   版本号与 `package.json` 一律未动。`check-release-face.sh` 不解析 CHANGELOG 标题，`--tests` 仍 pass=12。
5. **`registry.tsv` 只改数字**：`pi-mailbox 66→69`、`pi-auto 111→112`、`pi-wechat-gateway 87→88（+2 条 skip 上限）`；
   其它列未动（该文件剩余的本机路径属 L0/A3 面）。
6. **`*/docs/*.png` 一个没碰**（6 张图仍含 A1-01…A1-05 的本机痕迹），等 w4 重渲染。
