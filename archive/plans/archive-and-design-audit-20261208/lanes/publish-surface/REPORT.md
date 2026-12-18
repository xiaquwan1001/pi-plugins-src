# lane publish-surface · 发布面 / 文档口径 / 门健康（2026-12-08，只读）

## 结论

- **4 行 `npm:` 声称的版本在 npm 上不存在**（wechat 0.5.0 / mailbox 0.6.2 / session-integrity 0.5.0 / auto 2.0.0），直接违反 `registry.tsv:6` 自己定义的「`npm:<pkg>@<ver>` → 已发布版本」：`npm view pi-wechat-gateway versions | tail -1` 只到 `0.4.1`，`pi-mailbox` 到 `0.6.1`，`pi-session-integrity` 到 `0.3.0`，`pi-auto-unattended` 到 `0.12.1`；版本列表里都没有 `-stage` 条目（`npm view <pkg> versions`）。**L0 的版本漂移事实复核仍成立。**
- **`pi-undo` 行名字没写实**：`registry.tsv:57` 的 name 列写 `pi-undo`、install 列只有 settings 路径，从不出现真实包名 `pi-undo-stack`；而 `registry.tsv:25` 又写「2026-12-06 精简：退役 pi-undo-stack」，与 `pi-undo/package.json:2`（`"name": "pi-undo-stack"`, 0.1.4）+ `npm view pi-undo-stack version`=0.1.3 自相矛盾；npm `pi-undo` 确为第三方（`npm view pi-undo maintainers` = richardanaya，0.1.0，2026-07-18）。说明只存在于 `pi-undo/README.md:9`，SSOT 里没有。
- **install 列可机检性：settings.json 9 条全部命中**（`~/.pi/agent/settings.json` 的 `packages` 11 条 = 9 条本仓路径 + `pi-subagents` pin + `npm:@pi-archimedes/sudo@2.16.0`）；**workspace 内部依赖 6 条精确 pin 全对**（pi-plugin-kit ← auto/handoff/write-guard/session-integrity 均 `0.1.0`；mcp-stdio-server ← wechat/web-search 均 `0.1.0`）。
- **README 与 registry 零漂移**（`python3 build.py --check` → `无漂移`, rc=0），但两者一起把退役件当现状：`README.md:81` / `registry.tsv:45` 仍写「contract … pi-session-follow 与 pi-session-lock 复用」，这两包 2026-12-07 已 rm（`registry.tsv:22`）。
- **门已全绿，第 6 轮 §1.1「13 FAIL「12 条基线陈旧」」已失效（修复）**：`MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh --fast` → `SUMMARY pass=25 fail=0 skip=6` rc=0，退役包改走 `SKIP A:files:pi-session-lock 整包已退役（目录删除）`，`A:files:pi-wechat-gateway`/`A:files:pi-auto` 均 PASS；`node pi-mailbox/bin/contract-check.mjs` → `SUMMARY pass=20 fail=0`。
- **发布链两处包清单陈旧（新发现）**：`.github/workflows/ci.yml:66-75` matrix 仍列 `pi-session-lock`/`pi-session-follow`（`npm pkg get name -w pi-session-lock` → `npm error No workspaces found`），且缺 4 个现行包；`.pi/plans/monorepo-20261206/release.sh:30` 的 `ALL_PKGS` 同样含 2 退役、缺 5 现行包（session-integrity / reload-queue / plugin-kit / mcp-stdio-server / undo）。
- **发布口径在技能里被写反**：`~/.pi/agent/skills/software-development/pi-extension-dev/SKILL.md:103-104` 与 `references/publish-and-audit.md:17` 仍写「`deprecate` 而不是 `unpublish`：granular token 没有 unpublish 权限」，与 `rules/publish-ci.md`「先 unpublish，不能才 deprecate」（2026-12-07 用户更正、`registry.tsv:20-21`）相反；两处指针 `registry.tsv:27-30` 也已漂到 12-05 的清理注释。
- **公开包源码入口现状（一句）**：8 个在架包的 `repository.url` 仍指向已 archived 仓（agent-handoff / file-write-guard / mailbox / wechat-gateway / session-lock / session-follow 为 archived-public；web-search-local / pi-auto / context-readout 为 archived-**private** ⇒ 外部读者点进去 404），只有 `pi-session-integrity@0.3.0` 指向本 monorepo `pi-plugins`（private）。

## 逐项台账

三方版本对拍（`python3 -c "json.load(...)"` 逐包 + `npm view <pkg> version deprecated dist-tags.latest time.modified`）：

| 包（registry name 列） | registry `npm:` 段 | package.json name@version | npm version / time.modified | 判 |
|---|---|---|---|---|
| pi-agent-handoff | 0.3.0（无 npm 段，仅 settings） | pi-agent-handoff@0.3.0 | 0.3.0 / 2026-12-06T15:12Z | 一致 |
| pi-wechat-gateway | pi-wechat-gateway@0.5.0 | pi-wechat-gateway@0.5.0 | **0.4.1** / 2026-12-06T13:29Z | **声称已发但 npm 无 0.5.0** |
| pi-context-readout | pi-context-readout@0.1.4 | pi-context-readout@0.1.4 | 0.1.4 / 2026-12-06T06:10Z | 一致 |
| pi-file-write-guard | pi-file-write-guard@0.3.4 | pi-file-write-guard@0.3.4 | 0.3.4 / 2026-12-06T13:22Z | 一致 |
| pi-web-search-local | pi-web-search-local@0.3.1 | pi-web-search-local@0.3.1 | 0.3.1 / 2026-12-06T13:30Z | 一致 |
| pi-mailbox | pi-mailbox@0.6.2 | pi-mailbox@0.6.2 | **0.6.1** / 2026-12-07T01:37Z | **npm 无 0.6.2** |
| pi-session-integrity | pi-session-integrity@0.5.0 | pi-session-integrity@0.5.0 | **0.3.0** / 2026-12-07T10:36Z | **npm 无 0.5.0** |
| pi-auto | pi-auto-unattended@2.0.0 | pi-auto-unattended@2.0.0 | **0.12.1** / 2026-12-07T01:38Z | **npm 无 2.0.0** |
| pi-reload-queue | 无（status 写「未发布 npm」） | pi-reload-queue@0.1.0 | 404 | 诚实 |
| pi-plugin-kit | 无（同上） | pi-plugin-kit@0.1.0 | 404 | 诚实 |
| mcp-stdio-server | 无（同上） | mcp-stdio-server@0.1.0 | 404 | 诚实 |
| pi-undo | **无 npm 段**（行内不写包名） | **pi-undo-stack@0.1.4** | pi-undo-stack 0.1.3；pi-undo 0.1.0=第三方 | **名字没写实 + 本地领先** |

deprecated 全空、dist-tags.latest 全部在位（`npm view <pkg> deprecated`）⇒ 无「退役未摘」新增项；`pi-session-lock@0.7.2`/`pi-session-follow@0.1.2` 复核仍成立（未 unpublish 未 deprecate）。

install 列核验（`python3` 解析 `~/.pi/agent/settings.json` 与 `registry.tsv` 第 6 列）：9/9 `settings.json:` 路径命中；`workspace 内部依赖:` 两条 6 个消费者 pin 全等 `0.1.0`。唯一机检瑕疵：`registry.tsv:40` 把说明直接粘在路径后（`…pi-file-write-guard（2026-12-05 从 extensions 软链迁入）`），按 `registry.tsv:4`「自由说明只许写在段尾括号里」逐段 `; ` 切分的天真解析会读成不存在的路径（我第一版脚本即误报 MISSING）。

门读数（今日本机）：

| 门 | 命令 | 读数 |
|---|---|---|
| monorepo --fast | `MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh --fast` | rc=0，`pass=25 fail=0 skip=6`（skip = 2 退役包×2 + `B:pack:*` + `D:clean`） |
| 契约门 | `node pi-mailbox/bin/contract-check.mjs` | rc=0，`pass=20 fail=0`（第 6 轮为 18） |
| 第 6 轮审计门 | `bash .pi/plans/plugin-audit-20261208/gate.sh --lane gates --fast` | rc=0，`pass=7 fail=0 skip=1` |
| registry↔README | `python3 build.py --check` | rc=0，`无漂移` |

剩余 FAIL：**0 条**（不是「基线陈旧」也不是真问题）；新问题不在门里 —— `monorepo gate.sh:164` 只 grep `ci.yml` 里有无 `contract-check`，`A:sub-ci-merged`（`gate.sh:145`）只看子包 `.git`/workflow 是否残留，**没有 matrix↔workspaces 对拍**，所以 CI 那两条死腿门看不到。

## 建议动作

- **P1 修 4 行 npm 口径**：要么真发（`npm-pub publish -w pi-wechat-gateway -w pi-mailbox -w pi-session-integrity -w pi-auto`），要么把 `registry.tsv` 的 `npm:` 段退回已发版本并在 status 列写「本地 0.5.0 未发布（Unreleased）」。验收：`for p in pi-wechat-gateway pi-mailbox pi-session-integrity pi-auto-unattended; do npm view $p version; done` 与 `rg -o 'npm:[a-z-]+@[0-9.]+' registry.tsv` 逐行相等。
- **P1 修 CI 包清单**：`.github/workflows/ci.yml:66-75` 删 `pi-session-lock`/`pi-session-follow` 两行，补 `pi-session-integrity`/`pi-reload-queue`/`pi-plugin-kit`/`mcp-stdio-server`（连同各自 validate/test 命令）。验收：`python3 -c "import json,re;ws=json.load(open('package.json'))['workspaces'];ci=re.findall(r'pkg:\s*([\w-]+)',open('.github/workflows/ci.yml').read());print(set(ws)^set(ci))"` 输出空集；`npm pkg get name -w pi-session-integrity` 不回 `No workspaces found`。
- **P1 修发布脚本包清单**：`.pi/plans/monorepo-20261206/release.sh:30` `ALL_PKGS` 换成 12 个现行 workspace，并显式排序（plugin-kit 先于 4 个消费者、mcp-stdio-server 先于 wechat/web-search）。验收：`bash .pi/plans/monorepo-20261206/release.sh --dry-run`（干净树上）逐包打印 12 条且无 `不是包目录` FAIL。
- **P1 修发布口径写反**：`SKILL.md:103-104` 与 `references/publish-and-audit.md:17` 改成「先 `npm unpublish <pkg>@<ver>`（<72h 且有 publish 权限），不能才 `deprecate`」，指针改指 `rules/publish-ci.md`「先 unpublish」与 `registry.tsv:20-21`。验收：`rg -n 'deprecate 而不是 unpublish' ~/.pi/agent/skills ~/.pi/agent/rules` 无输出。
- **P2 补 registry 的 pi-undo 行**：name 列写 `pi-undo（npm: pi-undo-stack）`，install 段加 `npm:pi-undo-stack@0.1.4`（或「0.1.4 未发布」），并删/改 `registry.tsv:25` 的「退役 pi-undo-stack」为「2026-12-06 曾退役、同日晚复活」。验收：`python3 build.py --check && rg -n 'pi-undo-stack' registry.tsv` 两条以上命中且不再含「退役 pi-undo-stack」。
- **P2 清两处退役件引用**：`registry.tsv:45`（→ README.md:81）的「pi-session-follow 与 pi-session-lock 复用」改为「历史复用方已退役」；顺带 `pi-mailbox/contract.md:33,129`、`pi-mailbox/README.md:131` 同一句。验收：`rg -n 'pi-session-follow 与 pi-session-lock 复用' README.md registry.tsv` 无输出且 `python3 build.py --check` rc=0。
- **P2 把 registry↔npm 对拍做进机检**：在 `monorepo gate.sh` 增 `A:registry-npm`（逐条 `npm view` 缓存 30 行，或 `--fast` 下只比对本地 `package.json` 与 `npm:` 段），并把 matrix↔workspaces 对拍加进 `D:ci`。验收：故意把 `registry.tsv` 某行改成 `@9.9.9` 后 `bash .pi/plans/monorepo-20261206/gate.sh --fast` rc≠0，还原后 rc=0。

## 未核实

- wechat 0.5.0 / auto 2.0.0 / mailbox 0.6.2 / session-integrity 0.5.0 是否「已在 staged 审核中」：`npm view <pkg> versions` 未见 `-stage` 项，`/-/stage` 端点未查（需带 token，本轮只读不做鉴权调用）。
- `pi-context-readout` / `pi-web-search-local` / `pi-auto` 的 npm `repository.url` 指向 private archived 仓，外部读者是否真 404 未用匿名会话取（`gh` 只证明仓 `visibility=PRIVATE`+`isArchived`）。
- 归档仓 banner 与 npm 元数据的对外影响（是否需要 public 镜像 / monorepo 转 public）属 Q3，归 lane `remote-archive` 与用户裁定，本 lane 未判。
