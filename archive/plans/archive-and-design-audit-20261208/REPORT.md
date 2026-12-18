# REPORT — 远端归档标记核查 + 本地插件设计审计（2026-12-08，第 7 轮）

L0 汇总 4 条只读 lane：`lanes/{remote-archive,design-session,design-io,publish-surface}/REPORT.md`。
本轮**未改产品代码/未改 registry/未发布/未做任何远端写**（`git status --porcelain` 只有本 slug）。

## 0. 门读数

| 项 | 读数 | 命令 |
|---|---|---|
| 本轮审计门 | `pass=26 fail=0 skip=0` rc=0 | `bash .pi/plans/archive-and-design-audit-20261208/gate.sh --lane all` |
| 阴性控制 1（删报告） | rc=1（1 FAIL） | 移走 `lanes/design-io/REPORT.md` → 还原 |
| 阴性控制 2（插 `TODO`） | rc=1（1 FAIL） | 追加一行 `TODO` → 还原 |
| 阴性控制 3（改源码内容） | rc=1（`FAIL A:readonly … pi-undo/README.md`）；`touch` **不**触发（git 按内容判净）→ 还原 rc=0 | `echo >> pi-undo/README.md` |
| 被审对象的门（lane 实测） | monorepo `--fast` `pass=25 fail=0 skip=6` rc=0；契约 `pass=20 fail=0`；registry↔README `build.py --check` 无漂移；5 包 `npm test` 175 pass + 1 skip | 见 `lanes/publish-surface/REPORT.md` §台账 |

---

## 1. Q1：远端 archived 是「真过时」还是「旧标记没撤」？

**结论：10 个 archived 里 8 个决定正确，2 个标记陈旧；且 1 个（`pi-context-readout`）根本不代表过时。**

- **不是一批**：9 个 `pi-*` 在 `2026-12-06T12:47:27Z…12:48:13Z` 同批归档（先推 banner commit 再 archive）；第 10 个 `lobcorp-remake` 是 `2026-12-05` 的 Godot 壳仓，与插件无关，已被 `lobcorp-remake-rs` 取代。
- **真搬迁 / 真退役（7 个，归档正确）**：`pi-agent-handoff`、`pi-auto`、`pi-context-readout`、`pi-file-write-guard`、`pi-mailbox`、`pi-web-search-local`、`pi-wechat-gateway` —— banner 声称的 monorepo 路径全部命中 HEAD，且归档后 monorepo 继续改（pi-auto 15 commit / 0.11.5→2.0.0，mailbox 13 / 0.4.1→0.6.2，wechat 4 / 0.4.0→0.5.0）。
- **标记陈旧（2 个，需改 banner）**：`pi-session-lock`、`pi-session-follow` —— banner 指向 monorepo `pi-session-lock/`、`pi-session-follow/`，这两个目录已于 **2026-12-07（`d02eb62`）删除**，功能被 `pi-session-integrity` 取代（`git ls-tree HEAD --name-only` 无此二者；`git log --oneline --all -- pi-session-lock | head -1` = `d02eb62`）。
- **零漂移特例**：`pi-context-readout` 旧仓 HEAD = monorepo = npm = `0.1.4` —— 它的 archived 只表示「源码搬走」，不含过时含义，banner 应补一句免得读者误判。

| 仓 | 归档时刻 | banner 路径在 HEAD? | npm | 旧仓/monorepo/npm 版本 | 判定 |
|---|---|---|---|---|---|
| pi-agent-handoff | 12-06T12:48:04Z | 是 | 0.3.0 在线 | 0.2.0 / 0.3.0 / 0.3.0 | 正确归档 |
| pi-context-readout | 12-06T12:48:05Z | 是（`context-meter/`） | 0.1.4 在线 | 0.1.4 / 0.1.4 / 0.1.4 | 正确归档（零漂移） |
| pi-file-write-guard | 12-06T12:48:06Z | 是 | 0.3.4 在线 | 0.3.3 / 0.3.4 / 0.3.4 | 正确归档 |
| **pi-session-lock** | 12-06T12:48:07Z | **否** | 0.7.2 在线未 deprecate | 0.7.1 / 已删 / 0.7.2 | **标记陈旧** |
| **pi-session-follow** | 12-06T12:48:09Z | **否** | 0.1.2 在线未 deprecate | 0.1.1 / 已删 / 0.1.2 | **标记陈旧** |
| pi-mailbox | 12-06T12:48:10Z | 是 | 0.6.1 在线 | 0.4.1 / 0.6.2 / 0.6.1 | 正确归档 |
| pi-auto | 12-06T12:48:11Z | 是 | 0.12.1 在线 | 0.11.5 / 2.0.0 / 0.12.1 | 正确归档（漂移最大） |
| pi-web-search-local | 12-06T12:48:12Z | 是（`web-search/`） | 0.3.1 在线 | 0.3.0 / 0.3.1 / 0.3.1 | 正确归档 |
| pi-wechat-gateway | 12-06T12:48:13Z | 是 | 0.4.1 在线 | 0.4.0 / 0.5.0 / 0.4.1 | 正确归档 |
| lobcorp-remake | 12-05T09:03:22Z | n/a（无 banner） | 无 | — | 正确归档（非插件） |

**与「12-05 曾误归档 11 仓后 unarchive」的关系**：那次已撤销（`registry.tsv` 头部记录），本次 10 个是 12-06 的**另一批**，banner 文案也说明了搬迁去向 ⇒ 不是同一遗留。

---

## 2. Q2/Q3：残留问题

- **Q2 代码漂移**：旧仓普遍落后 monorepo（上表），归档仓只作历史快照，**不影响**本机使用（`settings.json` 全部指向 `~/pi-plugins/*` 本地路径，`install 列 9/9 命中`）。
- **Q3 公开包 + 私有源码**：9 个在架 npm 包里 **没有一个**指向匿名可读的活源码 —— 6 个公开仓已 archived（只读快照），3 个（`pi-auto-unattended`/`pi-context-readout`/`pi-web-search-local`）指向 **private + archived** 仓（匿名 404），monorepo 本身也是 private（`gh repo view xiaquwan1001/pi-plugins --json isPrivate` = true）。这是本轮**唯一没有现成答案**的设计问题（三选一见 §5 待裁定）。

---

## 3. Q4：本地插件设计审计（delta）

### 3.1 复核仍成立（第 6 轮已修好的，别回头重做）

- 分层真成立：`pi-plugin-kit` 只 import `node:{fs,os,path}`；`/proc/` 解析只剩 kit；MCP framing 已收口到 `mcp-stdio-server`（wechat 251→208 行、web-search 两个 bin 只留 tools 表）。
- 宿主面干净：5+6 个包 `src|extensions` 里已无 `as unknown as` / `resetLeaf` / `dist/core`（第 6 轮 pi-undo 那处越界已消除）。
- 唯一主人成立：`pi-reload-queue` 不落盘、`context-meter` 零写入、会话状态单一写口、owner 指针只由 si 写。
- wechat 六码契约与 systemd `RestartPreventExitStatus=3 78` 对得上（4 只走 CLI install/lifecycle，不进单元）。
- 门已全绿：第 6 轮「13 FAIL / 12 条基线陈旧」**已失效（修完）**。

### 3.2 P1（本轮新发现，建议先做）

| # | 问题 | 证据 | 验收 |
|---|---|---|---|
| P1-1 | **CI matrix 死腿**：仍列已删的 `pi-session-lock`/`pi-session-follow`（`npm pkg get name -w …` → `No workspaces found`，两条 job 必红），且缺 `pi-session-integrity`/`pi-reload-queue`/`pi-plugin-kit`/`mcp-stdio-server` | `.github/workflows/ci.yml:47-48` vs `package.json` workspaces | matrix 与 workspaces 差集为空；`npm pkg get name -w pi-session-integrity` 不回 No workspaces |
| P1-2 | **发布脚本死清单**：`ALL_PKGS` 含 2 退役、缺 5 现行包 | `.pi/plans/monorepo-20261206/release.sh:30` | `release.sh --dry-run` 打印 12 条、无 FAIL，且 plugin-kit/mcp-stdio-server 排在消费者前 |
| P1-3 | **registry 4 行「npm:版本」在 npm 上不存在**（wechat 0.5.0 / mailbox 0.6.2 / session-integrity 0.5.0 / auto 2.0.0） | `npm view <pkg> versions \| tail -1` | `npm view` 与 `rg -o 'npm:[a-z-]+@[0-9.]+' registry.tsv` 逐行相等 |
| P1-4 | **write-guard `readGateTools:["edit"]` 不启用 `not_read`**（README 承诺的 strict 行为少一半，无用例） | `pi-file-write-guard/extensions/write-guard.ts:275`（`notReadOn = cfg.requireRead && isWrite`）vs `:276`（`staleOn … readGatesApply`）；`README.md:100` | 改 `readGatesApply` + 补 1 例；`npm test -w pi-file-write-guard` 71→72 全绿 |
| P1-5 | **C19 只核模板不核已装单元**：本机单元仍带退役键 `PI_WECHAT_DELIVER=queue` | `~/.config/systemd/user/pi-wechat-gateway.service:34` vs 模板无该键 | `grep -c PI_WECHAT_DELIVER <unit>` = 0 |
| P1-6 | **hub 自实现投递偏离 mailbox 契约**：`mailboxRoot()` 不展开 `~`（`PI_MAILBOX_DIR=~/mbox` 读写不同目录 ⇒ 静默丢信）、payload 无 `expiresAt`（绕过 pid 复用拦截） | `~/pi-hub-suite/pi-hub/src/session-owner.mjs:243-250,268-272` vs `pi-mailbox/src/paths.mjs:23-40`、`contract.mjs:105-119` | `PI_MAILBOX_DIR='~/mbox'` 下 `mailboxRoot()` 返回 `$HOME/mbox`；hub 改用 `pi-mailbox/contract` 的 `writeMessage` |
| P1-7 | **发布口径在技能里被写反**：仍「deprecate 而不是 unpublish」，与 12-07 用户更正相反 | `~/.pi/agent/skills/.../pi-extension-dev/SKILL.md:103-104`、`references/publish-and-audit.md:17` | `rg -n 'deprecate 而不是 unpublish' ~/.pi/agent/skills ~/.pi/agent/rules` 无输出 |

### 3.3 P2（去重复实现 / 口径可信，可批量）

- 原子 JSON 写 **4 份副本**（`pi-auto/src/units/{timer,bg}/store.ts`、`pi-session-integrity/src/paths.mjs:133-142`、`pi-mailbox/src/contract.mjs:44-63`）；pid 判活 **4 份**（含 pi-auto 两处未用 kit）。
- 日志轮转 **3 处实现**（mailbox 自带 / kit / pi-auto 常量抄写）；provider auth 三元组 **5 份**重复。
- kit 原子写固定 `<file>.tmp`，跨进程同名互踩（wechat 自己那份 `${file}.${pid}.tmp` 反而更严）；web-search 的 `.env` 读全量→写全量非原子（中途死会截断用户 API key）。
- 门与注释不符：`.pi/plans/plugin-audit-20261208/gate.sh:166` 声称机检「原子写防回流」，实际只有 `/proc` 判据 ⇒ 4 份副本抓不到。
- `OWNER_VERSION` 只写不校验；`/auto on` 与 `auto_switch on` 两实现行为不一致（命令分支不调 `wakeIdleNow`）。
- `session-guard.ts` 仍 800 行；4 处测试覆盖缺口（`/auto on|off`、`drainInbox .bad`、claim 竞态、`rearm new|fork`）。
- 文档/SSOT 小漂移：`registry.tsv:25`「退役 pi-undo-stack」与现行包名自相矛盾；`registry.tsv:57` 从不写真实包名 `pi-undo-stack@0.1.4`（npm 上 `pi-undo` 是别人的包）；`README.md:81`/`registry.tsv:45` 仍把退役的 session-lock/follow 当现状；write-guard README 写「44 条用例」实为 71。
- 明确**不要做**：不要把 `pi-mailbox` 的 pid 判活并进 kit（契约出口被外部仓直接 import，加依赖会让裸 `.mjs` 解析失败）；不要删 `pi-reload-queue`（宿主 `/reload` 忙时丢弃的缺口仍在 `dist/modes/interactive/interactive-mode.js:2836`）。

---

## 4. 建议的下一批（未执行，按你的裁定排）

1. **批 A（纯机械，不碰发布态）**：P1-1 CI matrix、P1-2 release.sh、P1-7 技能口径、P2 文档/SSOT 小漂移、P1-5 清本机单元退役键。验收：`ci.yml` matrix ↔ workspaces 差集为空 + `release.sh --dry-run` 12 条 + 两道门 rc=0。
2. **批 B（代码小修 + 判据）**：P1-4 write-guard `not_read`、kit `.tmp` pid 化、gate kit lane 补原子写判据（带阴性控制）、`/auto on` 补 `wakeIdleNow`、`OWNER_VERSION` 校验。验收：各包测试全绿 + 改坏即红。
3. **批 C（收口重复实现）**：pi-auto 两处 → kit；日志轮转三处 → kit；web-search `.env` 原子写；hub 改用 `pi-mailbox/contract` + 补 `expiresAt`。验收：`rg -n 'renameSync|process\.kill\(pid, 0\)' pi-auto/src | wc -l` = 0。

## 5. 待你裁定（都要动远端/发布态，本轮一律没做）

| # | 事项 | 选项 | 时限 |
|---|---|---|---|
| D-1 | `pi-session-lock` / `pi-session-follow` banner 失真 | unarchive → 改 banner → 再 archive（唯一路径） | 无 |
| D-2 | npm 退役两包 | **unpublish**（`pi-session-lock@0.7.2` 先、`pi-session-follow@0.1.2` 后，因 lock 依赖 follow `^0.1.0`）；做不到才 deprecate | **72h 窗口到 2026-12-09 13:2xZ** |
| D-3 | P1-3 那 4 行 registry | ①真发 4 个包（wechat 0.5.0 / mailbox 0.6.2 / si 0.5.0 / auto 2.0.0）②退回已发版本 + status 写「本地领先未发布」 | 无（但影响 SSOT 可信度） |
| D-4 | 公开包 + 私有源码 | (a) unarchive 单个 public 镜像仓（双写代价）(b) monorepo 转 public（须先剔除 `.pi/plans/**`）(c) 接受现状 + 改 npm `repository` 字段（仍 404，只是不再误导到快照） | 无 |
| D-5 | `pi-undo` 命名 | 改 registry 注释（推荐）还是改名 | 无 |
| D-6 | P1-6 hub 修法归属 | 外派一个 hub lane（hub 是外部仓）还是本轮由我最小改（`~` 展开 + `expiresAt`） | 无 |

## 6. 未核实

- npm token 是否有 unpublish 权限（`registry.tsv:20-21` 记录 12-06 曾因 granular token 无权限只能 deprecate）⇒ D-2 走哪条的前提。
- 4 个「本地领先」版本是否已在 npm staged 审核中（未带 token 查 `/-/stage`）。
- 旧仓与 monorepo 的**行数级**代码差（只给版本 + 归档后 commit 数，未拉 tarball diff）。
- hub attach 端到端（真起 pi 子进程 → 注入）未跑；`pi-plugin-kit.pidAlive` 与 pi-auto `processAlive` 的 `EPERM` 语义差异未在别的用户进程上实测。
- 真机 TUI 行为（`/undo` 首条消息、write-guard notify 渲染）无 API 凭据未验。

---

## 7. 处置结果（2026-12-08 晚补记）

用户裁定后已执行，详见 `.pi/plans/archive-and-design-remediation-20261208/REPORT.md`：

| 裁定项 | 结果 |
|---|---|
| D-1 两仓 banner 失真 | **完成**：unarchive → 改文案（目录已删 / 由 pi-session-integrity 取代 / npm 已 deprecated）→ 再 archive（`dd3d4f7`、`b3e82ba`） |
| D-2 npm 退役 | **部分完成**：10/10 版本全部 deprecate；**unpublish 被 npm 政策挡**（`403 …bypass two-factor authentication…`），需用户新建不带 bypass 的 token + OTP 才能删 `pi-session-lock@0.7.2` |
| D-3 registry 4 行 | **真发**：`pi-plugin-kit@0.1.0`、`mcp-stdio-server@0.1.0`（两个缺失的精确 pin 依赖）+ mailbox 0.6.2 / si 0.5.0 / auto 2.0.0 / wechat 0.5.0；干净目录装过验证 |
| D-4 公开源码 | **已执行（B 方案）**：建 `xiaquwan1001/pi-plugins-src`，`scripts/export-public-snapshot.sh` 导出 3.0 MB/242 文件、隐私扫描 0 命中、快照内可 `npm install` 与跑测试；12 个包 `repository` 已改指它，权威开发仓仍私有 |
| D-5 pi-undo 命名 | **完成**：registry/README 写实为 `pi-undo-stack`（npm 上 `pi-undo` 是第三方包） |
| D-6 hub 修法 | **完成**：hub 改用 `pi-mailbox/contract`（`~` 展开 + `expiresAt`），顺带删掉手写原子写副本 |
| P1-1..P1-7 / P2 去重 | **完成**：详见整改 REPORT §4；两道门全绿（本轮门 45/0，第 6 轮门回归 48/0） |
