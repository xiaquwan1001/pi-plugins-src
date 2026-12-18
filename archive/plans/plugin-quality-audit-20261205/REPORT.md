# 自研插件质量审计（2026-12-05）

范围：`~/pi-plugins` 下 13 个自研/附属插件（`pi-archimedes` 是上游 fork，只做登记检查，不审代码）。
方法：读源码 + 各仓自测实测 + 运行 `pi-plugins doctor` + 现场状态采样（信箱/状态目录）。
每个数字都能指回一条命令或文件。

## 0. 总表

| 插件 | src 行 | test 行 | 测试 | 职责/声称 | 主要问题（严重度） |
|---|---|---|---|---|---|
| pi-file-write-guard | 1034 | 580 | 44 pass | 一致 | bashgate 引号无感知误报（中） |
| pi-undo | 241 | 179 | 8 pass | 一致 | **不是 git 仓**，源码无版本历史（高） |
| pi-review-chain | 253 | 157 | 11 pass | 一致 | 无（buildScript 拼源码是唯一脆弱点，有引号测试） |
| firefox-browser-prompt | 40 | 33 | 3 pass | 一致 | 无 |
| context-meter (pi-context-readout) | 279 | 288 | 16 pass | 一致 | settle 路径静默吞掉阈值注入（高）；命名残留 |
| pi-agent-handoff | 323 | 515 | 18 pass | 一致 | `inChildProcess` 与 pi-auto 漂移（中） |
| pi-wechat-gateway | 1650 | 798 | 45 pass | 一致 | 跨包对拍测试指向已退役插件 → 永久静默 SKIP（中） |
| pi-mailbox | 396 | 133 | 8 pass | 一致（但 CLI 未随包） | 投递失败泄漏 `.delivering`（高）；信箱无 GC（高）；`bin/mailbox-send` 不在仓/包内（高） |
| pi-sessions-index | 346 | 0 | 仅 ast 语法 | 一致 | 零行为测试；硬编码项目会话目录（中） |
| pi-sub-view | 1426 | 294 | 22 pass | 一致 | README 安装段与现状不符（低）；与 session-lock/follow 重复实现 tail+render（中） |
| pi-session-lock | 1665 | 1180 | 全 pass | **超出声称** | 1073 行未提交、0.5.0 未发；import pi-tui 内部符号；职责从「锁」膨胀成「锁+冲突弹窗+fork+只读跟随 UI+信箱转发」（高） |
| pi-auto | 4036 | 1799 | 全 pass | 一致（但单文件过大） | 版本三方漂移；4 个未推提交；bash/TS 双实现无对拍门；extension 单文件 2720 行（高） |
| web-search | 2140 | **0** | 无 test 脚本 | 一致 | 全仓最大的零测试面（高） |

## 1. 管理上的漏洞（跨仓，按影响排序）

1. **发布状态三处不一致**（`package.json` / npm / `registry.tsv`）：
   - pi-auto：`package.json` 0.11.0，npm 0.9.4，registry `活跃 0.9.3`；`origin/main` 落后本地 4 个提交。
   - pi-session-lock：`package.json` 0.5.0，npm 0.3.1，registry 0.3.1；1073 行改动未提交（含 `bin/`、`follow.mjs` 未入库）。
   - pi-mailbox：`package.json` 0.2.0，npm 0.1.0；1 个提交未推。
   - pi-agent-handoff：1 个提交未推。
2. **pi-undo 没有 git 仓**：`git status` → “不是 Git 仓库”。registry 写着 `github.com/xiaquwan1001/pi-undo`，npm 也发了 0.1.0，但本机源码没有任何版本历史，也无法 push。
3. **pi-mailbox 的对外 CLI 不在仓里**：README 通篇用 `mailbox-send ...`，`package.json files` 只有 `index.ts/README.md`，`bin/mailbox-send` 实际只存在于 `~/.pi/agent/bin/mailbox-send`（另一个仓）。npm 装下来的包**没有任何可用入口**，名册/投递只能靠本机那份未跟踪脚本。
4. **`registry.tsv` 的 install 列是自由文本，把它自己的检查器打红了**：`pi-plugins doctor` 报 2 个假 FAIL（`context-meter` 的 install 字段被写成 “settings.json: …；npm:… 已发布”，`pi-auto` 写成 “settings.json: npm:pi-auto-unattended” 而 doctor 期望 `npm:pi-auto-unattended`）。
5. **门禁口径不统一**：`validate`（agent-handoff/auto/context-meter/review-chain/undo/wechat）、`check`+`pack:check`（file-write-guard）、`test`（mailbox/sub-view/firefox）、**没有**（web-search、sessions-index 只有 ast 语法检查）。8 个包没有 CHANGELOG。
6. **运行期垃圾无回收**：`~/.pi/agent/mailbox/inbox/` 有 581 个目录、其中 **576 个是死 pid**、共 5.4 MB，零清理（presence 有 teardown，inbox 没有）；`error.log` 3.0 MB。

## 2. 职责与声称是否匹配

- 基本相符的：file-write-guard（三道门 + 有界逃生，README 与代码逐条对得上）、review-chain（只注册一个 workflow 资源，边界写得比代码还严）、firefox-browser-prompt（40 行，只塞一段常量）、undo（四件事）、mailbox（一条投递通道）。
- **pi-session-lock 名不副实（往大的方向）**：名字与 registry 摘要写的是「单会话单写者建议锁；core.mjs 一份实现」，实际 1018 行扩展做了冲突询问弹窗、`ctx.fork` 分支复制、只读跟随 TUI（277 行 `follow.mjs`）、经 pi-mailbox 转发输入、paseo 轮持锁/让锁协商。它还 `import { Editor, matchesKey, truncateToWidth } from "@earendil-works/pi-tui"` —— 直接吃宿主 TUI 内部符号，pi 一升级就可能整窗废掉。建议拆两半（锁/core 层 vs 跟随查看器），或至少在摘要里如实写清楚。
- **pi-auto 摘要与包名漂移**：SCOPE.md 自称「v0.8.2、1769 行」，实际 2720 行、0.11.0；`SCOPE.md` 里给的代码锚点行号已全部错位（文档自称锚点可复查，现在不可复查）。
- pi-sub-view README 仍在教 `ln -s … ~/.pi/agent/extensions/pi-sub-view`，本机扩展目录里早已没有这个软链（现在走 settings `packages`）。

## 3. 代码能否精简（重复实现 / 体量）

同一份知识被抄成多份，且**没有对拍门**（只有注释写「必须同构/同口径」）：

| 逻辑 | 副本 | 对拍门 |
|---|---|---|
| `slugFor` | pi-auto `extensions/pi-auto.ts:99`、pi-auto `lib.sh:40`、wechat `src/slug.ts` | 两侧各有一个 `tmp/a.b@c → tmp-a-b-c` 的用例（巧合级），wechat 那份对拍路径指向已退役的 `boot-agents/extensions/nightly.ts`，**永久 SKIP** |
| `inChildProcess` | pi-auto（6 个 env 判据）、agent-handoff（4 个，缺 `PI_SUBAGENT_PARENT_SESSION`、`PI_ASYNC_NATIVE_RUNNER`） | 无 |
| `agentDir()` / `PI_CODING_AGENT_DIR` | session-lock core、write-guard config、pi-auto、sub-view、agent-handoff | 无 |
| 会话 jsonl 增量 tail + 渲染 | pi-sub-view `lib/sessions.mjs`+`view.mjs`、session-lock `follow.mjs` | 无（两份独立实现同一件事） |
| mailbox 文件契约（presence/inbox/expiresAt/dedupeKey） | pi-mailbox、pi-auto `enqueueMailbox`、wechat `src/mailbox.ts` | 无 schema 校验，靠约定 |

体量问题：pi-auto 扩展 2720 行单文件（纯函数 1–1240 + 钩子 1241–2720，可按 state/plan/timer/bg/handoff 拆模块）；web-search 2140 行零测试（其中 `providers.ts` 的解析层全是纯函数，最该测、最容易测）。

## 4. 实测到的具体缺陷（可复现）

1. **pi-mailbox：投递失败会永久丢消息**（`index.ts:316-319`）。多阶段投递先整批改名 `.delivering` 认领；`singles` 循环遇到第一次 `send()` 失败就 `break`，**其余已认领的文件既不投递也不放回**，`.delivering` 不在 `*.json` 扫描范围内 ⇒ 永久滞留、消息丢失。同类：进程被杀留下的 `.delivering` 也没有过期回收。
2. **context-meter：settle 路径静默吃掉阈值注入**（`extensions/pi-context-readout.ts:263-266`）。`agent_before_settle` 调 `check(ctx)` 却丢弃返回值，而 `check()` 已经把阈值写进 `fired`。复现（用仓内 harness）：40% 起步 → 调到 50% → 只跑 `agent_before_settle` → `sent = 0`；随后 `turn_end` 也 `sent = 0`。即该会话的 40/60/80 自动提示被烧掉，直到百分比回落 10 点重新武装。
3. **pi-file-write-guard：bashgate 引号无感知**（`src/bashgate.ts` `REDIRECT_RE`）。实测 `git commit -m "fix: a > b"`、`rg "foo>bar" src/`、`echo "a>b"` 全部被判 `redirect` 文件变异。默认 warn 只是噪声，但把 `codes.bash_mutation` 设成 block 就会拦正常命令（第三次才放行）。另 `kind` 联合类型里 `"tee"` 重复。
4. **pi-wechat-gateway：跨包契约测试静默失效**（`test/router.test.mjs:64-76`）。对拍对象 `~/pi-plugins/boot-agents/extensions/nightly.ts` 已随 boot-agents 退役，`catch {}` 吞掉 import 失败 ⇒ 测试名仍写「与 boot-agents 的 nightly 扩展同口径」，实际永远不比对。

## 5. 建议动作（按优先级）

**P0 会丢数据/静默失效**
1. mailbox：`break` 改为「失败即把本批剩余 `.delivering` 放回信箱」；加 `.delivering.*` 过期回收（如 1h）+ inbox 死 pid 目录 GC。
2. context-meter：`agent_before_settle` 只 `paint`，或把注入逻辑抽成共用函数（注入失败也别把阈值记成已发）。
3. wechat：删掉那条指向死路径的对拍，或改成对 pi-auto 的 `slugFor` 对拍（并把三份 slug 统一到一个 fixture 门）。

**P1 管理与发布**
4. pi-undo 建 git 仓并推到 registry 里写的远端，补 tag/CHANGELOG。
5. session-lock 提交并决定发不发 0.5.0（不发就把 `package.json` 版本退回 0.3.1，别让「已发版」与「已实现」错位）；pi-auto 的 registry 版本与 npm 对齐到 0.11.0 并推那 4 个提交。
6. 把 `bin/mailbox-send` 收回 pi-mailbox 仓（`files` 加 `bin`），本机改成软链，避免「包与入口分离」。
7. `registry.tsv` 的 install 列改成结构化（只允许 `settings.json: <path>` / `npm:<pkg>@<ver>` / `systemd user: <unit>` 三种，由 `pi-plugins doctor` 严格解析），修掉 2 个假 FAIL。
8. 统一门禁入口：每仓都有 `npm run validate`（web-search、sessions-index 先补最小行为测试；sessions-index 至少测 `project_from_dirname` 与 csv 写出）。

**P2 精简与职责**
9. pi-auto：拆 `extensions/pi-auto.ts` 为纯函数模块 + 钩子模块；给 bash↔TS 的两份同源逻辑加一条对拍门（`slugFor`、`jobFingerprint`、plan lock）——现在只有注释在保证。
10. session-lock：把只读跟随 UI 拆出（或与 pi-sub-view 合并成一份 tail+render 实现），core 保持零宿主依赖。
11. web-search：先给 `providers.ts` 解析层与 `client.ts` 分类/排序纯函数补测试（这块不难且最值钱）。
12. bashgate：先把命令按引号/heredoc 切词再匹配 redirect（`shlex` 级拆词或跳过引号区间）。

**P3 文档漂移**
13. pi-auto `SCOPE.md` 的版本/行号锚点、pi-sub-view 安装段、8 个缺 CHANGELOG 的包。

## 附：复现命令

```bash
# 各仓自测（当前全绿，除 web-search / sessions-index 无行为测试）
for d in context-meter pi-file-write-guard pi-session-lock pi-wechat-gateway pi-mailbox pi-sub-view pi-auto; do
  (cd ~/pi-plugins/$d && npm test --silent 2>&1 | tail -3); done
# 管理面
cd ~/pi-plugins && pi-plugins doctor
for p in pi-auto-unattended pi-session-lock pi-mailbox; do npm view $p version; done
git -C pi-undo status            # → 不是 Git 仓库
ls ~/.pi/agent/mailbox/inbox | wc -l ; find ~/.pi/agent/mailbox/inbox -type f | wc -l
```

---

# 第二轮：按 P0→P3 顺序修复（2026-12-05 同日）

全部改动都有回归用例，且**每条新用例都做过阴性控制**（把实现退回旧版确认它变红）。

## P0 会丢数据/静默失效（已修，均已发版）

| # | 修复 | 证据 | 版本 |
|---|---|---|---|
| 1 | **pi-mailbox 投递失败丢消息**：这一轮没投出去（`send` 失败 break / 合并失败）的已认领文件一律放回信箱；新增 `collectInboxGarbage()`：`.json.delivering` 超 10 分钟放回、证据文件留 7 天、死 pid 目录留 1 天 | 新增 2 条用例（失败重试、GC），旧实现下 2 条全红；现场清掉 137 个死目录 | 0.2.0 |
| 2 | **context-meter settle 静默吃阈值**：拆 `observe()`/`claim()`，`turn_end` 与 `agent_before_settle` 共用 `checkAndInject()` | 新增 settle 边界用例，旧实现下红 | 0.1.3 |
| 3 | **wechat 跨包对拍指向退役插件**：`slugFor` 与 pi-auto 统一为「相对 $HOME 路径」算法；对拍改为 import 在用的实现、拿不到就显式 skip | 46 条用例；旧 basename 实现下对拍红 | 0.3.0 |

## P1 管理与发布（已做）

- **pi-undo 建仓**：`git init` + `CHANGELOG` + tag `v0.1.0`，新建 `github.com/xiaquwan1001/pi-undo` 并推送（此前 registry 写着这个仓，实际不存在）。
- **版本三方对齐**：session-lock 1073 行未提交 → 提交 + `v0.5.0` + 发 npm（并补 CHANGELOG）；pi-auto 4 个未推提交 → 推送 + `v0.11.0/v0.11.1` + 发 npm；mailbox 提交 + `v0.2.0` 发 npm；wechat 提交 + `v0.3.0` 发 npm；context-meter `v0.1.3`；web-search `v0.2.0`；sessions-index `v0.2.0`；file-write-guard `v0.3.1`。
- **`bin/mailbox-send` 收进 pi-mailbox 仓**（`package.json` 的 `bin`），本机 `~/.pi/agent/bin/mailbox-send` 改成软链。
- **registry 与 doctor**：`registry.tsv` 的 install 列改成结构化（`settings.json:` / `npm:` / `systemd user:` / `CLI:`，`;` 分段，说明只许写在段尾括号里）；`~/bin/pi-plugins` 加 `install_segments()` 解析（括号内不分段、括号字符本身不进路径）。`pi-plugins doctor` 从 5 处待处理 → **整体：正常**。
- **统一门禁入口**：web-search 与 sessions-index 从「0 行为测试」补到 16 条各；所有 13 个仓 `npm test`/`npm run validate` 全绿。

## P2 精简与职责

- **pi-auto**：`extensions/pi-auto.ts` 2720 行 → `src/state.ts`（1226，文件契约+纯函数）+ 钩子层（1589），入口 `export *` 保持外部 import 路径不变；新增 `test/parity.test.mjs` 对拍 bash↔TS 的同源逻辑。**对拍当场抓到真 bug**：`pi_plan_today_hash` 的命令替换剥掉结尾换行 ⇒ 广播作用域下 bash/TS hash 不一致 ⇒ tick 每次判脏、`deliveredTo` 被重置、同一份广播补充反复投递（已改为直接管道 `sha1sum`）。发行 0.11.1。
- **pi-file-write-guard**：bashgate 匹配前先 `maskQuoted()`（单/双引号正文与 heredoc 正文抹成等长空格），`git commit -m "fix: a > b"` 等不再误报；真重定向照旧命中。发行 0.3.1。
- **pi-wechat-gateway / web-search**：`classifyFailure` 对 403 先看挑战特征（Cloudflare 的 403 原本因 `httpHint(403)` 文案含 "quota" 被判成配额，导致不记域名、不换渲染器）。web-search 发行 0.2.0。
- **pi-session-lock**：不做大拆分（会把 TUI 渲染从 TS 挪进 `.mjs`，风险大于收益），改为**如实画像**：registry 摘要写明 0.5.0 起包含 fork/只读跟随/paseo 让锁，不再是「纯建议锁」。

## P3 文档漂移

- pi-auto `SCOPE.md` 去掉行号锚点、修正「v0.8.2 / 1769 行」；pi-sub-view 安装段与现状对齐；firefox-browser-prompt / pi-review-chain / pi-sub-view / 其余各仓补齐 CHANGELOG。

## 仍然待办（未做，需人决定或风险较高）

1. **pi-session-lock 拆分**：把只读跟随的 TUI 渲染从扩展挪到 `follow.mjs`（或与 pi-sub-view 的 tail+render 合并成一份实现）。当前两份实现对同一件事（增量 tail + 渲染当前分支）各写一遍。
2. **wechat 出站链路**：`pi-notify` 退役后**没有任何组件往 outbox 写**，`pi-wechat-gateway send` 只能手工发。需要决定由谁写 outbox（pi-mailbox 反方向？agent 工具？）。
3. **`inAgentChild` 判据重复**：pi-auto 有 6 个 env 判据、pi-agent-handoff 只有 4 个（缺 `PI_SUBAGENT_PARENT_SESSION`、`PI_ASYNC_NATIVE_RUNNER`），建议合并成一个共享片段或加对拍。
4. **pi-sessions-index 硬编码** `PI_PROJECT_SESSION_DIRS` 默认值（两个具体项目路径），应改成从 `~/.pi/agent/settings.json` 或 plan.json 读。
5. **mailbox 兼容双写**：`~/.pi/agent/bin/mailbox-send` 现在是软链（本机 OK），但别的机器上仍需要 `npm i -g pi-mailbox` 才能拿到 CLI —— README 里得写明这一点。
