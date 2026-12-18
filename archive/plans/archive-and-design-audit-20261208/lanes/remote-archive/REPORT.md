# lane remote-archive — 远端 archive 标记核查（2026-12-08）

## 结论
- **10 个 archived 不是一批**：9 个 `pi-*` 在 `2026-12-06T12:47:27Z…12:48:13Z` 同批归档（各仓先推 banner commit，再 `archived=true`），第 10 个 `lobcorp-remake` 更新时刻是 `2026-12-05T09:03:22Z` 且与插件无关。复核 L0 计数成立：43 仓 / archived 10（`gh repo list xiaquwan1001 --limit 200 --json name,isArchived,isPrivate`）。
- **只有 2 个仓属「标记陈旧」**：`pi-session-lock`、`pi-session-follow` 的 banner 声称路径 `pi-session-lock/`、`pi-session-follow/` 在 monorepo HEAD **已不存在**（`git ls-tree HEAD --name-only` 无这两个目录；删除 commit `d02eb62 2026-12-07 17:58:18 +0800 退役 pi-session-lock/follow`）。其余 7 个 banner 路径全部命中 HEAD（`pi-agent-handoff/ pi-auto/ context-meter/ pi-file-write-guard/ pi-mailbox/ pi-wechat-gateway/ web-search/`）。
- **其余 7 个 pi-* 的归档决定正确（真退役/真搬迁，非旧标记未撤）**：归档后 monorepo 仍在改，`git log --since=2026-12-06T12:48:00Z -- <dir>` 计数 pi-auto 15 / pi-mailbox 13 / pi-agent-handoff 6 / pi-wechat-gateway 4 / pi-file-write-guard 3 / web-search 3；旧仓 HEAD 版本普遍落后（pi-auto 0.11.5 → monorepo 2.0.0，pi-mailbox 0.4.1 → 0.6.2，wechat 0.4.0 → 0.5.0）；唯一零漂移的是 `pi-context-readout`（见下条）。
- **`pi-context-readout` 零漂移**：旧仓 HEAD = monorepo = npm `0.1.4`（三个读数相同）⇒ 它的 archived 只表示「源码搬走」，不含任何过时含义；banner 路径写的是 `context-meter/`（与本地目录名一致，正确）。
- **npm 面 9 包全部在线、全部未 deprecate、全部未 unpublish**：`curl -s https://registry.npmjs.org/<pkg>` 的 `versions[*].deprecated` 全为空、无 `unpublished` 键、`dist-tags.latest` 全在（`npm view <pkg> version deprecated dist-tags`）。
- **`pi-session-lock@0.7.2` 依赖 `pi-session-follow@^0.1.0`**（registry 元数据 `versions['0.7.2'].dependencies`）⇒ 两者必须同批处置，且顺序是先 lock 后 follow，否则 lock 安装会 404。
- **72h unpublish 窗口还没关**：0.7.2 发布于 `2026-12-06T13:20:42.933Z`、0.1.2 于 `2026-12-06T13:22:59.593Z` ⇒ 截止 `2026-12-09T13:20/13:22Z`。今天 12-08 仍在窗口内，「先 unpublish」(`~/.pi/agent/rules/publish-ci.md:60-68`) 的差距是**未执行**，不是规则不允许；过窗就只能 deprecate（publish-ci.md:68）。
- **公开包 + 私有源码的缺口比 PLAN 里写的更宽**：6 个 archived 仓是 public（匿名 `curl -o /dev/null -w %{http_code}` = 200），但 `pi-auto-unattended` / `pi-context-readout` / `pi-web-search-local` 这 3 个**公开 npm 包**的 `repository.url` 指向 private 且 archived 的仓（匿名访问 404），monorepo 也 private（`gh repo view xiaquwan1001/pi-plugins --json isPrivate` = true，匿名 404）⇒ 9 个公开 npm 包里没有一个指向可匿名阅读的活源码。

## 逐项台账
| 仓 | 归档时刻 (updatedAt) | banner 声称路径在 HEAD? | 对应 npm 包状态 | 本地/远端版本差（旧仓 HEAD / monorepo / npm） | 判定 |
|---|---|---|---|---|---|
| pi-agent-handoff | 2026-12-06T12:48:04Z | 是 `pi-agent-handoff/` | 0.3.0 在线未 deprecate | 0.2.0 / 0.3.0 / 0.3.0 | 正确归档 |
| pi-context-readout | 2026-12-06T12:48:05Z | 是 `context-meter/` | 0.1.4 在线未 deprecate | 0.1.4 / 0.1.4 / 0.1.4 | 正确归档（零漂移） |
| pi-file-write-guard | 2026-12-06T12:48:06Z | 是 `pi-file-write-guard/` | 0.3.4 在线未 deprecate | 0.3.3 / 0.3.4 / 0.3.4 | 正确归档 |
| pi-session-lock | 2026-12-06T12:48:07Z | **否**（`d02eb62` 已删目录） | 0.7.2 在线未 deprecate | 0.7.1 / 本地已 rm / 0.7.2 | **标记陈旧**（banner 失真）+ npm 待 unpublish |
| pi-session-follow | 2026-12-06T12:48:09Z | **否**（同上） | 0.1.2 在线未 deprecate | 0.1.1 / 本地已 rm / 0.1.2 | **标记陈旧** + npm 待 unpublish |
| pi-mailbox | 2026-12-06T12:48:10Z | 是 `pi-mailbox/` | 0.6.1 在线未 deprecate | 0.4.1 / 0.6.2 / 0.6.1（0.6.2 未发） | 正确归档 |
| pi-auto | 2026-12-06T12:48:11Z | 是 `pi-auto/` | 0.12.1 在线未 deprecate | 0.11.5 / 2.0.0 / 0.12.1 | 正确归档（漂移最大） |
| pi-web-search-local | 2026-12-06T12:48:12Z | 是 `web-search/` | 0.3.1 在线未 deprecate | 0.3.0 / 0.3.1 / 0.3.1 | 正确归档 |
| pi-wechat-gateway | 2026-12-06T12:48:13Z | 是 `pi-wechat-gateway/` | 0.4.1 在线未 deprecate | 0.4.0 / 0.5.0 / 0.4.1 | 正确归档 |
| lobcorp-remake | 2026-12-05T09:03:22Z | n/a（无 banner，README 是项目 README） | 无 npm 包 | 不适用；private | 正确归档（Godot「壳」仓，前身于 live 的 `lobcorp-remake-rs`，与插件无关） |

## 建议动作
- **P1（banner 修正，待用户裁定后由 L0 执行）**：给 `pi-session-lock`、`pi-session-follow` 换一句真话，例如「源码与历史曾并入 monorepo `pi-plugins` 的 `pi-session-lock/`、`pi-session-follow/`，该目录已于 2026-12-07 删除（`d02eb62`），功能由 `pi-session-integrity` 取代；本仓只读保留为历史快照，**不再对应任何在维护源码**」。验收：`gh api repos/xiaquwan1001/pi-session-lock/readme --jq .content | base64 -d | head -3` 含 `pi-session-integrity` 且不含「路径 `pi-session-lock/`」。（需先 `gh api -X PATCH repos/.../archived=false`，属远端写，本轮不做）
- **P1（npm 退役，72h 窗口 2026-12-09T13:2xZ 前）**：`npm unpublish pi-session-lock@0.7.2 --otp=<code>` 然后 `npm unpublish pi-session-follow@0.1.2`；做不到则 `npm deprecate pi-session-lock@0.7.2 "retired: use pi-session-integrity"` + 同句给 follow。验收：`npm view pi-session-lock@0.7.2 version`（期望 404）或 `npm view pi-session-lock@0.7.2 deprecated`（期望有文本）；复核 `curl -s -o /dev/null -w '%{http_code}' https://registry.npmjs.org/pi-session-lock`（+`--prefer-online`，per publish-ci.md:70-71）。
- **P1（Q3 三选一，待用户裁定）**：(a) unarchive 一个 public 镜像仓 —— 代价：长期双写/双推，与 monorepo SSOT 冲突；(b) monorepo 转 public —— 代价：`.pi/plans/**` 内部审计与配置需先剔除/迁出（`.pi/plans/monorepo-20261206/PLAN.md:57` 已记录此约束）；(c) 接受现状 + 改 npm `repository` 字段 —— 代价：需为 9 个包各发一个补丁版本，且指向的 private URL 对匿名用户仍是 404（只是不再误导到 archived 快照）。验收（只读）：`for p in pi-agent-handoff pi-auto-unattended pi-context-readout pi-file-write-guard pi-mailbox pi-session-lock pi-session-follow pi-web-search-local pi-wechat-gateway; do npm view $p repository.url; done`；`curl -s -o /dev/null -w '%{http_code}\n' https://github.com/xiaquwan1001/pi-plugins`（现状期望 404）。
- **P2**：`lobcorp-remake` 无需动作，最多在其 README 加一句「已被 `lobcorp-remake-rs` 取代」。验收：`gh api repos/xiaquwan1001/lobcorp-remake --jq .archived`（=true）。
- **P2**：给 `pi-context-readout` 的 banner 补一句「与 npm/monorepo 版本一致、无代码漂移」，避免读者误以为 0.1.4 已过时。验收：`gh api repos/xiaquwan1001/pi-context-readout/readme --jq .content | base64 -d | sed -n 3p`。

## 未核实
- 当前 npm token 是否有 unpublish 权限（`~/.npmrc` 未检查；registry.tsv:20-21 记载 2026-12-06 曾因 granular token 无权限而只能 deprecate）——这是 P1 npm 动作能否走 unpublish 的前提。
- `pi-session-follow` 是否被**仓库外**的第三方包依赖：只核了 `pi-session-lock@0.7.2` 与本地各 `package.json`（零命中），未做 npm 全站反查。
- `lobcorp-remake` 的精确归档时刻：GitHub API 无 `archived_at`，只能用 `updatedAt`（2026-12-05T09:03:22Z）近似。
- monorepo `pi-plugins` 的 `updatedAt` 恰为 `2026-12-06T12:47:31Z`（与归档批同秒）而 `isArchived=false`，原因未核实（疑 API 副作用），不影响结论。
- 旧仓与 monorepo 的**行数级**代码差：本轮只给「版本 + 最后 commit + 归档后 commit 数」，未拉 tarball 做 diff。
