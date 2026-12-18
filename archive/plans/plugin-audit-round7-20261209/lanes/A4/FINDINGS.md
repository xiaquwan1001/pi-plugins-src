# A4 — 发布面 / 文档面 / 门犬覆盖（第 7 轮审计，只读取证）

采集时间 2026-12-09 12:1x；HEAD `933c757`；工作树除本 plan 目录外干净（`git status --short` 仅 `?? .pi/plans/plugin-audit-round7-20261209/`）。
本轮所有读数都是现跑，命令见各 finding 锚点。本 lane 未改任何文件、未 install、未 commit、未 publish。

## 1. 版本四方表

复跑：`for p in …; do node -e "console.log(require('./'$p'/package.json').version)"; done` / `npm view <pkg> version` / `awk -F'\t'` 读 registry 第 6 列 / 快照仓 `https://raw.githubusercontent.com/xiaquwan1001/pi-plugins-src/main/<dir>/package.json`（本机无 `~/pi-plugins-src` 检出，按 `scripts/export-public-snapshot.sh:17` 的 PKGS 列表逐个取 raw）。

| 包（目录） | package.json | registry.tsv install 段 | README.md（生成物） | npm 已发布 | pi-plugins-src 快照 |
|---|---|---|---|---|---|
| pi-agent-handoff（pi-agent-handoff） | 0.4.1 | **无 npm 段**（只有 settings.json） | 同 registry（无 npm 段） | 0.4.1 | 0.4.1 |
| pi-context-readout（context-meter） | 0.1.4 | 0.1.4 | 0.1.4 | 0.1.4 | 0.1.4 |
| pi-file-write-guard | 0.3.5 | 0.3.5 | 0.3.5 | 0.3.5 | 0.3.5 |
| pi-session-integrity | 0.5.2 | 0.5.2 | 0.5.2 | 0.5.2 | 0.5.2 |
| pi-mailbox | 0.7.1 | 0.7.1 | 0.7.1 | 0.7.1 | 0.7.1 |
| pi-auto-unattended（pi-auto） | 2.1.0 | 2.1.0 | 2.1.0 | 2.1.0 | 2.1.0 |
| **pi-undo-stack（pi-undo）** | **0.1.4** | **0.1.3**（注「本地 0.1.4 未发布」） | 0.1.3（同注） | **0.1.3** | **0.1.4** |
| pi-web-search-local（web-search） | 0.3.2 | 0.3.2 | 0.3.2 | 0.3.2 | 0.3.2 |
| pi-wechat-gateway | 0.6.1 | 0.6.1 | 0.6.1 | 0.6.1 | 0.6.1 |
| pi-reload-queue | 0.1.0 | **无 npm 段**（status 写「未发布 npm」） | 同 registry | 未发布（`npm view` 空） | 0.1.0 |
| pi-plugin-kit | 0.2.0 | 0.2.0 | 0.2.0 | 0.2.0 | 0.2.0 |
| mcp-stdio-server | 0.1.0 | 0.1.0 | 0.1.0 | 0.1.0 | 0.1.0 |

- 其余 11 包：四方一致（README 由 `python3 build.py --check` → `无漂移` 保证 == registry）。
- 唯一真漂移：`pi-undo-stack` 本地/快照 0.1.4 vs npm 0.1.3。**registry 已写 0.1.3**（PLAN.md 基线里「registry 记 0.1.4 ⇒ 照抄装不上」已过期，见 F13）。
- 登记完整性：registry 12 行 ↔ 根 `package.json` workspaces 12 项 ↔ 磁盘 12 个含 package.json 的目录，**三者相等**；无「登记了但目录不存在」，无「目录存在但未登记」（`pi-budget` 软链在 README「未登记在册」节里显式说明）。

## 2. CI 覆盖矩阵（`.github/workflows/ci.yml`）

| 判据组 | 载体 | CI 跑吗 | 证据 |
|---|---|---|---|
| C1–C19 跨仓契约 | `pi-mailbox/bin/contract-check.mjs` | ✅（contract job） | ci.yml:26；本地 `SUMMARY pass=25 fail=0` |
| **C20–C24（本轮新增 5 条）** | 同上（contract-check 内） | ✅ | ci.yml:26；pass 行 C20 presence 必填集 / C21 导出快照 57 名 / C22 MCP 错误码 / C23 AutoState 18 字段 / C24 批合并单点 |
| monorepo 收敛门（基线/运行面/pack） | `monorepo-20261206/gate.sh --fast` | ✅ | ci.yml:37；`SUMMARY pass=25 fail=0 skip=6` |
| 第 6 轮门 **只 lane gates**（mono 基线 + C19 + 「ci 跑 gate」共 7 chk） | `plugin-audit-20261208/gate.sh --lane gates --fast` | ✅ | ci.yml:31；实测 `pass=7 fail=0 skip=1` |
| 第 6 轮门**其余 9 lane**（undo/small/switch/hub/kit/mcp/split-si/split-handoff/autowake ≈39 chk） | 同文件其它 lane | ❌ | 不在 ci.yml 任何 step |
| **lane docs：`build.py --check`（README/sessions 生成物漂移）+ docs-health** | `plugin-audit-20261208/gate.sh --lane docs` | ❌ | 判据在 gate.sh:248-249，lane_docs()（gate.sh:246），CI 从不调 |
| **P2 收口批门（`plugin-cooperation-p2-20261209`，A 段 9 chk + 生成物无漂移）** | 该 plan 的 gate.sh | ❌ | 实测 `--lane all --fast` → `pass=31 fail=0 skip=6`；ci.yml 无引用 |
| 配合修复批门（`plugin-cooperation-fix-20261209`） | 该 plan 的 gate.sh | ❌ | ci.yml 无引用 |
| **archive-and-design 门 45 chk**（含 matrix↔workspaces 差集、registry npm 段↔package.json、README 用例数、publish-prep） | 该 plan 的 gate.sh | ❌ | ci.yml 无引用；实测 `--lane all --fast` → **`pass=38 fail=2`**（见 F11/F12） |
| 逐包 `validate/test` + 根 typecheck + `npm pack --dry-run` | ci.yml packages matrix | ✅ | ci.yml:42-76；matrix 12 项 |
| **matrix ↔ workspaces 双向差集** | 只有 archive 门在查 | ❌ | 实测当前差集为空（12/12，matrix-only=[] workspace-only=[]），但无 CI 保护 |

结论：**C20–C24 已在 CI（经 contract-check）；p2 gate 不在 CI**。CI 真正覆盖的是「contract-check 25 条 + monorepo --fast + 6 轮门 lane gates 7 条 + 逐包 test/typecheck/pack」，其余 4 个 plan 门（≈31+18+45+39 条静态判据）全靠人记得手动跑。

## 3. Findings（按性价比排序）

| # | 级 | 一句话 | 锚点 / 复跑命令 | ≤15 行修法 | 值得做 / 风险 |
|---|---|---|---|---|---|
| F1 | P1 | `pi-undo-stack` 0.1.4 只在本地/快照，npm 停在 0.1.3，而 pi-undo README 描述的是 0.1.4 的「首条消息交给宿主 resetLeaf」；从 npm 装 0.1.3 的新人拿到的是被 6c32b98 删掉的 reset-root+反射逃逸版本 | `pi-undo/package.json:3`；`npm view pi-undo-stack versions` → `['0.0.0-stage','0.1.2','0.1.3']`，`dist-tags.latest=0.1.3`，`time.modified=2026-12-06T07:19:47Z`；`git show --stat 6c32b98`（2026-12-08）；`pi-undo/README.md:25-28` | 本轮已授权 bump/publish：直接发 0.1.4 并打 tag `pi-undo-stack@0.1.4`（现有 30 个 tag 里 undo 一个都没有）。若暂不发，把 README 第 25-28 行标题改成「Unreleased（0.1.4）」并同步 CHANGELOG，避免文档承诺 > 已发布行为 | 值得做（唯一「装出来的行为 ≠ 文档」的口子）；风险：publish 需 npm token + 之后重导快照 |
| F2 | P1 | 「registry 的 `npm:pkg@ver` == package.json」这条判据只存在于未接线的 archive 门，且**现在就是红的**；正则还把全角括号吃进版本串，也没有「本地未发布」这一合法态的写法 | `.pi/plans/archive-and-design-remediation-20261208/gate.sh:142-167`；复跑同款 python 片段 → `BAD: ['pi-undo-stack: registry pi-undo-stack@0.1.3（本地 vs pkg 0.1.4']` | 搬进 `contract-check.mjs` 作 C25（CI 自动跑）。判据改成：允许段尾 `（本地 X 未发布）` 形态，此时要求 registry 版本 == npm 已发布（可选网络闸）且括号内版本 == package.json；版本正则用 `[0-9][0-9A-Za-z.\-]*` 并把全角 `（）` 加入排除类 | 值得做（这是"四方一致"唯一的机检）；风险：CI 无网络时退化为只查「括号内 == package.json」 |
| F3 | P1 | CI 只跑 `--lane gates`（7 条），第 6 轮门另外 9 lane 的静态不变量、p2/fix/archive 三个门全都不在 CI；`build.py --check`（README/sessions 生成物）因此也**不在 CI** | `.github/workflows/ci.yml:31`；`grep -n '^lane_' .pi/plans/plugin-audit-20261208/gate.sh` → 10 个 lane；`gate.sh:246-249`（lane docs 里 build --check + docs-health） | ci.yml contract job 加两条 step：`bash .pi/plans/plugin-audit-20261208/gate.sh --lane docs --fast` 与 `bash .pi/plans/plugin-cooperation-p2-20261209/gate.sh --lane all --fast`（两者实测 rc=0，各 <1 min，除 docs 外都不跑包测试）。archive 门里通用判据搬走后整门归档 | 值得做（判据随计划目录腐烂是最大系统风险）；风险：plan 目录属内部件，公开快照 CI 已由 export 脚本剥掉这两步，不冲突 |
| F4 | P1 | `matrix ↔ workspaces` 双向差集只有 archive 门在查（未接线）。当前为空，但这是「留一个已删包 → 那条 job 只 `No workspaces found`」的已知回归面 | `.pi/plans/archive-and-design-remediation-20261208/gate.sh:38-52`；复跑 12 行 python → `matrix-only: [] / workspaces-only: []`（`workspaces=12, matrix=12`） | 与 F2 同批搬进 `contract-check.mjs`（C26，纯本地解析 yml + package.json，无网络）。判据：`set(matrix pkg) == set(workspaces)` | 值得做（10 行代码换掉一类静默 CI 空跑）；风险：极低 |
| F5 | P2 | monorepo 门的 settings.json 覆盖是写死的 6 个包，实际有 9 个本仓包直装；文件头自己写「9 条路径」，代码只查 6 → 注释与判据自相矛盾，`pi-undo`/`pi-session-integrity`/`pi-reload-queue` 三条直装面无人守 | `.pi/plans/monorepo-20261206/gate.sh:8`（注释「9 条路径」）、`:62`（`INSTALLED="pi-agent-handoff context-meter pi-file-write-guard pi-mailbox pi-auto web-search"`）、`:127`；`node -e 'console.log(require("~/.pi/agent/settings.json").packages)'` → 11 项（9 个 ../pi-plugins + sudo + pi-subagents 检出） | `INSTALLED` 改为从 `registry.tsv` 第 6 列 `settings.json:` 段现读（9 条，派生而非写死），并把 `ok "B:settings"` 的文案改成按计数生成 | 值得做（现读 SSOT 才是门该有的形状）；风险：`~` 展开与 `../../` 相对写法要统一 |
| F6 | P2 | registry 的 `legacy`（原位软链）与 `systemd user:`（已装单元）两列**零机检**：3 条软链、1 个单元现在都对，但断了没人知道；C19 只验「模板可渲染」，不验「已装单元 == 渲染结果」 | `registry.tsv:49`（legacy `~/pi-agent-handoff`）、`:52`（`~/pi-file-write-guard`）、`:65`（`~/.pi/boot-agents`）→ 实测 `readlink -f` 三条都指向 `~/pi-plugins/*`；`registry.tsv:50`（wechat 行 `systemd user: pi-wechat-gateway.service`）→ `~/.config/systemd/user/pi-wechat-gateway.service` 存在，ExecStart 与模板一致（`grep ^ExecStart`） | lane docs 加 2 条 chk：读 registry 第 4 列非 `-` 时 `test -L` 且 `readlink -f == path`；读 `systemd user:` 段时 `systemctl --user cat <unit>` 存在（无 systemd 环境诚实 SKIP）。第三轮已发生过「已装单元与模板不一致」，同形状可再发 | 值得做（3 行 + 1 行）；风险：CI 无 systemd ⇒ 必须 SKIP 而非 FAIL |
| F7 | P2 | pi-auto 的 boot-brief（`PI_HUB_BOOT=1` → 认领-rename `.pi/boot/INBOX.md`）是 registry/README 主推 feature，门犬零覆盖：contract-check 与全部 gate 里 `grep PI_HUB_BOOT\|INBOX.md` 无命中（p2 门 w1 段落**注释**提了「boot INBOX 年龄」，但 chk 列表里没有对应判据） | `pi-auto/src/units/boot/index.ts:78`（判 env）、`:107`（`fs.renameSync(inboxPath, target)` 认领）；`pi-auto/test/boot-brief.test.mjs` 存在；`grep -rn "PI_HUB_BOOT\|INBOX.md" .pi/plans/*/gate.sh pi-mailbox/bin/contract-check.mjs` → 无输出 | 在 p2 门 w1 lane 补 2 条 chk（注释里已承诺）：① 派发点字面量 `PI_HUB_BOOT` 与 boot 单元同源；② `pi-auto/test/boot-brief.test.mjs` 里必须存在「认领即 rename、二次启动不再投」用例名。均为 grep 级，秒级 | 值得做（README 头号新功能连"有用例"都没锁）；风险：低（改的是 gate，不动产品码） |
| F8 | P2 | 各包 README 的「用例 N」只有 pi-file-write-guard 被对拍（且那条在未接线的 archive 门里）；其余 11 包无门。当前 7 个有数字的全对，但口径没写明 mailbox 把 1 条 SKIP 计入 | 实测 `npm test`：handoff 81 / si 43 / mailbox `tests 63 pass 62 fail 0 skipped 1` / auto 93 / reload-queue 18 / kit 23 / undo 14；`grep -oE "用例 [0-9]+" README.md` → `81 43 63 93 18 23`；唯一对拍：`archive-and-design…/gate.sh:169-172`；mailbox SKIP 原因「缺写方模块（需同 checkout 的兄弟仓）」→ 实测兄弟仓 `pi-wechat-gateway/src/mailbox.ts` 已删，用例永久 SKIP | lane docs 加一条 meta 门：遍历 `registry.tsv` 的 12 个 path，抓 README 的「用例 N」与 `npm test` 的 `ℹ tests N` 对比（无数字则跳过）；README 措辞改成「用例 63（其中 1 条需兄弟仓同 checkout，单独跑时 SKIP）」 | 值得做（一次机检永久免手核）；风险：跑 12 包测试 ≈ 1-2 min，宜放在 `--fast` 之外 |
| F9 | P2 | mailbox 有一条用例因「依赖已删的 `pi-wechat-gateway/src/mailbox.ts`」永久 SKIP —— 门/文档都不报，`63 pass` 里少一条是静默的 | `cd pi-mailbox && npm test` → `﹣ 真对拍：3 个真实写方落盘的 payload` + `# 缺写方模块（需同 checkout 的兄弟仓）：pi-wechat-gateway/src/mailbox.ts`；`monorepo-20261206/gate.sh:55` 把 `src/mailbox.ts` 明确列入 deliberately-removed | 二选一：① 用例改成「兄弟模块缺失即 `t.skip` 并在 SUMMARY 显示 SKIP 数」；② 用 fixture 里冻结的 3 条 payload 做对拍（不依赖兄弟仓），把真实写方形状留在 contract.md 的表格里 | 值得做（唯一「门里绿、覆盖里空」的点）；风险：改测试属产品面，留给 worker |
| F10 | P2 | 公开快照仓的同步完全无门：`export-public-snapshot.sh` 只有隐私扫描，不校验「快照版本 == package.json」或「快照与远端一致」。这次 12 包版本都对（含 undo 0.1.4），但下次忘记重导没人发现 | `scripts/export-public-snapshot.sh:17`（PKGS 12 项）、`:82-105`（扫描闸门只查本机路径/凭据）；实测 raw 取 12 个 package.json，版本与本地逐一相等 | 给脚本加 `--verify`：导出到临时目录后与 `git ls-remote`/raw 的 `package.json` 版本字段比对 + 比对生成的 `README.md`；或更省事：在 lane docs 加 chk，`curl -s` 12 个 raw package.json 比对版本（无网 SKIP） | 值得做（唯一防「快照落后」的机检）；风险：CI 里多 12 次外网请求 ⇒ 放 `--fast` 之外 + 失败时 SKIP 而非红 |
| F11 | P2 | archive 门 `A:pi-auto 无 renameSync 副本` 判据过宽，当前是**假红**：命中 `pi-auto/src/units/boot/index.ts:107` 的 INBOX 认领 rename，不是 JSON 原子写。若按 F3 把该门接进 CI 就会误伤 | `archive-and-design…/gate.sh:111`（`! grep -rq 'renameSync' pi-auto/src`）；实测 `FAIL A:pi-auto 无 renameSync 副本`；对照 20261208 门 `gate.sh:181-190` 用的是「同文件 writeFileSync+renameSync 成对形状」，正确且 pass | 删掉 archive 门这条（新门已用正确形状覆盖），或改成同款成对形状 + 白名单注释；`process.kill(pid,0)` 那条同理核对一遍再决定去留 | 值得做（假红会训练人无视门）；风险：低 |
| F12 | P2 | 第 6 轮门的 lane docs 的 `build.py --check` 与 docs-health 是本仓唯一的「生成物/文档健康」机检，却只在本机手动 lane 里跑；公开快照仓的 CI 也被 export 脚本主动剥掉两条 plan gate step ⇒ 公开面只剩 contract-check + 逐包 test | `plugin-audit-20261208/gate.sh:248-249`；`scripts/export-public-snapshot.sh:49-66`（python 剥 step 的注释「CI 去掉跑内部计划的 step」）；现测 `python3 build.py --check` → `无漂移`，`docs-health --brief` → `0 FAIL / 0 WARN / 0 NOTE · 184 个文档` | 私仓 CI 加 lane docs --fast（见 F3）。公开面：要么在 export 后的 `README.md` 里补一句「公开 CI 只跑 C1–C24 + 逐包 validate/test/pack」，要么把「生成物无漂移」做成不需要 `.pi/plans` 的独立脚本（`scripts/check-generated.sh`）让两边都跑 | 值得做（文档漂移是最容易悄悄发生的）；风险：低 |
| F13 | P3 | PLAN.md 基线的「版本三方」一行已过期：写「registry 记 0.1.4 ⇒ 照抄装不上」，但 `registry.tsv:69` 实测已是 `npm:pi-undo-stack@0.1.3（本地 0.1.4 未发布）`，README 生成物同；本轮**不存在**新照抄装不上的风险 | `registry.tsv:69`；`git status --short` 干净 ⇒ 该修正已在 HEAD；`python3 build.py --check` → `无漂移` | 不要按基线描述再"修"一次 registry；L0 裁定时把该行更新成「registry 0.1.3 == npm 0.1.3，本地/快照 0.1.4 未发布」 | 值得做（避免重复改同一处引入新漂移）；风险：无 |
| F14 | P3 | registry 的 install 列在 handoff 行完全省掉 npm 段（npm 上 0.4.1 已发布），新人/外部仓从注册表看不出有 npm 包；reload-queue 省掉是合理的（真未发布），但两种"省略"看起来一样 | `registry.tsv:49`（handoff 无 `npm:`）、`:66`（reload-queue 无 `npm:`，靠 status 列写「未发布 npm」）；`npm view pi-agent-handoff version` → 0.4.1 | handoff 行补 `npm:pi-agent-handoff@0.4.1`；reload-queue 行显式写 `npm:pi-reload-queue（未发布）` 段，让 F2 的 C25 能区分「漏写」与「未发布」 | 值得做（补完 F2 才不留歧义）；风险：无 |
| F15 | P3 | 生成物 README 的「目录里未登记在册的条目」把 `package.json` / `package-lock.json` / `node_modules` / `scripts` / `.github` / `bin` 等一一列出并标「（未写说明）」，每次 refresh 重现 12 行噪声，docs-health 不报 | `README.md:45-60`；`build.py:426-428`（`unregistered_entries` = 目录里不在 registry 的条目）、`:538` | 该节加白名单（生成器自用文件 + 目录结构件），只对「像个包」的未登记目录报警（含 `package.json` 或 `extensions/`） | 值得做（低）；风险：白名单本身会成为下一个漂移点，注释写清 |
| F16 | P3 | 快照仓只有 1 个 commit 且无 tag，npm 与快照的对应关系只能靠版本字段推；`pi-undo-stack` 连本地 git tag 都没有（24 个 tag 里 11 个包有，undo/wechat 0.5.0/context 0.1.3 缺） | `git tag --list | wc -l` → 30 个 tag，覆盖 8 个在用包（handoff 5 / auto 4 / mailbox 5 / write-guard 3 / wechat 3 / si 2 / web-search 2 / context 1 / kit 1）+ 2 个已退役包（session-follow 2 / session-lock 2）；**undo 0 个、reload-queue 0 个、mcp-stdio-server 0 个** | 发布脚本里已发版本打 `<pkg>@<ver>` tag（release.sh 现况见 `.pi/plans/monorepo-20261206/release.sh`）；补打 0.1.4 发布时的 tag | 值得做（低）；风险：无 |

## 4. 可机检但未机检的判据（对照 README feature 抽查 10 条后的缺口清单）

抽查的 10 条（`README.md:69-90` 表 + 各包 README）：handoff `/handoff-new` 同源 ✅C14；context `40/60/80%` 阈值 → 代码 `THRESHOLDS = [40,60,80]`，**无门**；write-guard 截断 fail-closed ✅C13；si 6 条命令 ✅（`test/commands.test.mjs` + archive 门「命令面未缩水」）；undo `/undo`+alt+u ✅（20261208 lane undo 4 chk）；mailbox expiresAt → 代码 `src/contract.mjs:116` + 测试，**无门**；mailbox presence 必填集 ✅C20；wechat 退出码 0/2/3/4/78 → `src/main.ts:60` 常量 + `test/crash.test.mjs`，**无门**；wechat mcp 3 工具 ✅（mcp.json `direct` + `src/mcp.ts` 工具表，`grep -oE 'name: "web_[a-z]+"' web-search/mcp-server.mjs` → 3）；auto boot-brief **无门**（F7）；kit 导出名清单 → `pi-plugin-kit/index.mjs` 9 个导出在 README 手写，**无门**；reload-queue `/reload-later`(rl) ✅（`grep registerCommand` → `reload-later`/`rl`）；mcp-stdio 分帧/协议版本 ✅C18+测试。

综合成 5 条最值得补的（已并入上表 F2/F4/F6/F7/F8）：

1. **registry `npm:` 段 ↔ package.json ↔ npm 已发布**（F2，archive 门里现红，未接线）
2. **CI matrix ↔ workspaces 双向差集**（F4，archive 门里现绿，未接线）
3. **registry `settings.json:` 段 ↔ 实际 settings.json**（F5，monorepo 门硬编码只查 6/9）
4. **registry `legacy` 软链 / `systemd user:` 单元存在性**（F6，零覆盖）
5. **README「用例 N」↔ `npm test` 实测**（F8，只有 write-guard 一条被对拍）

## 5. 文档声称 vs 实测（抽查 6 个包）

| 包 | README 声称 | 实测 | 结论 |
|---|---|---|---|
| pi-agent-handoff | 用例 81；`/handoff-new`；`PI_AUTO_*` 无 | `ℹ tests 81 pass 81`；C14 同源（`handoff 注册=handoff-new`） | 一致 |
| pi-session-integrity | 用例 43；6 条命令 + `PI_SESSION_INTEGRITY_*` 8 个 env（README:155-162） | `tests 43 pass 43`；env 逐个在 `src/guard.mjs:48-54` 以 `core.envValue("X")` 前缀形式存在（`BEAT_MS/SCAN_MS/SCAN_MB/SOFT_STREAK/DEBUG/DEBUG_LOG` + `OFF/FRESH_MS/CANCEL_SWITCH`）；claim TTL `max(45s,3×BEAT)` 与 `src/paths.mjs:16` `DEFAULT_BEAT_MS=15_000` 自洽 | 一致（初次 grep 全文未命中是因为走前缀拼装，已复核） |
| pi-mailbox | 用例 63；`PI_WECHAT_INBOX_TTL_MS`（README 只作历史叙述） | `tests 63 pass 62 skipped 1`（SKIP 原因见 F9）；`PI_WECHAT_INBOX_TTL_MS` 只出现在 CHANGELOG「随 mailbox 模式一起删了」，非现行 env | 数字口径需注明 SKIP（F8） |
| pi-auto | 用例 93；`PI_HUB_BOOT=1` boot-brief；`/handoff-new`（仅作存在性判据，非本包命令） | `tests 93 pass 93`；`PI_HUB_BOOT` 在 `src/units/boot/index.ts:78`；本包只注册 `auto`/`timer`（`grep registerCommand`），README:106/157 明说「判据是命令表里有 /handoff-new」 | 一致（`/handoff-new` 不是本包命令，写法已注明） |
| pi-wechat-gateway | README:11 `npm i -g pi-wechat-gateway`；退出码 0/2/3/4/78；CLI 子命令 `run/status/mcp/install/uninstall` | `src/main.ts:47-60` 常量口径一致；`grep -rhoE '"(run|status|mcp|install|uninstall)"' src/*.ts` → 5 个全在；已装单元 ExecStart 用 node + `bin/pi-wechat-gateway.mjs run` 与模板一致 | 一致 |
| pi-reload-queue | 用例 18；`/reload-later` + `/rl` + `ctrl+shift+r` + `reload_runtime`；明确「没有 `/reload-cancel`」 | `tests 18 pass 18`；`registerCommand` → `reload-later`/`rl`；`grep -rn reload-cancel` 只命中 README:112 的"没有它"这句 | 一致 |
| pi-undo（附加） | README:25-28 首条消息「宿主自己 resetLeaf + refreshFinalizedContext」（0.1.4 行为）；CHANGELOG 用例 14 | `tests 14 pass 14`；但 npm 0.1.3 不含该实现 | **不一致（对 npm 用户）→ F1** |

## 6. 待裁定分歧

1. **f1 的处置口径**：本轮已授权 publish，但 0.1.4 是「行为变化（删 reset-root + 反射逃逸）」——按仓库惯例（`handoff-auto-mailbox-seam` 门里 `A2 no-version-bump` 的精神）是否算 patch 而非 minor？本地已是 0.1.4，直接发即可，但 CHANGELOG 的「Unreleased」段要不要在发布时提到 0.1.4 标题下，需 L0 定。
2. **门判据搬家范围**：把 archive 门 45 条里仅 2 条（matrix/registry-npm）搬进 contract-check（contract-check 会从 25 条涨到 27 条，是"跨仓契约"文件名下的语义扩张）还是新建 `scripts/check-release-face.sh` 由 CI 调？倾向后者更干净，但会多一个门载体。
3. **公开快照仓是否该有版本/tag 可言**：export 脚本刻意单 commit 无历史无 tag（registry.tsv 注释 2026-12-08 段），那 F16 的「本地 git tag」就成了唯一的版本锚；是否接受「npm dist-tags 是唯一版本真源，快照只跟 HEAD」——若接受，F10 的 verify 只需比版本字段，不必比内容。
