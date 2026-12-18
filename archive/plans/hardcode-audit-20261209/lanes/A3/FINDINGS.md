# A3 FINDINGS — 文档 / 日志 / 生成物面（只读审计）

口径来源：`.pi/plans/hardcode-audit-20261209/PLAN.md` §「口径」H1–H5。范围：根 `README.md` / `sessions.md` /
`registry.tsv` / `.gitignore`、`.pi/memory/`、`.pi/plans/*/{PLAN,REPORT}.md` + `lanes/**/*.md`、`archive/` 中**仍被 git 跟踪**的
件、`.github/`。12 个包目录内的源码/测试归 A1，本 lane 只在 §3(c) 做「漏网交叉核对」。
本次为**重试**（上一次同任务因网关超时未产出）。所有结论均带复现命令（§5）。
审计时间 2026-12-09 · 只读 · 唯一写操作：本文件 + `/tmp/a3-*`。

## 一页数字

统计分母：**git 跟踪**且落在 A3 范围的 275 个文本文件（`/tmp/a3_tracked_scope.txt`）。
下列每类为「命中文件数 / 命中行数」；正则是**宽松**的（会把「讲口径的文档句」也算命中），
所以它量的是**面**，不是「必须改的条数」——真正要改的逐条在 §2 表里。

| 类别 | 文件数 | 行数 | 代表 3 例 |
|---|---|---|---|
| H1 家目录绝对路径 | 141 | 470 | `README.md:21`（`/home/xuqianhui/pi-plugins/registry.tsv`）· `registry.tsv:53`（`~/pi-plugins/pi-agent-handoff`）· `.pi/memory/MEMORY.md:3`（`~/pi-plugins/<name>`） |
| H2 真实用户名 | 63 | 142 | `README.md:93`（`/home/xuqianhui1001/` 旧家目录变体）· `pi-file-write-guard/LICENSE:3`（`Copyright (c) 2026 xuqianhui`）· `sessions.md:185` |
| H4 私有项目名/路径 | 64 | 233 | `registry.tsv:79`（`~/pi-hub-suite` = pi-hub 服务端 + android 客户端）· `README.md:74`（`/home/xuqianhui/work/pi-subagents-7db673d4`）· `pi-mailbox/CHANGELOG.md:6`（裸 `pi-hub`） |
| H2 手机/邮箱/wxid | 5 | 13 | `.pi/plans/pi-hub-boot-launch-20261208/legacy-plan.json`（5）· `.../public-plan/REPORT.md:19,33,37`（`git@github.com:xiaquwan1001/...`）· `plugin-audit-20261206/wf-batch2.js`（1） |
| H3 主机/IP/代理端口 | 11 | 16 | `archive/systemd/pi-agents-cron.service:12-14`（`http_proxy=http://127.0.0.1:7890` + `no_proxy=…,ustc.edu.cn,edu.cn,nexavlinks.com`）· `upstream-handoff/LANE-C2.md`（3）· `plugin-audit-20261206/REPORT.md:53`（`127.0.0.1:9`） |
| H2 真实 session id/pid | 13 | 28 | `.pi/memory/MEMORY.md:9`（会话库目录 `--home-xuqianhui-pi-plugins--`）· `sessions.md:93`（真实 jsonl 文件名 `2026-12-05T14-50-56-977Z_01a246af-….jsonl`）· `session-owner-follower-20261207/prototype/owner-elect.test.mjs`（9） |
| 内部备份目录 | 25 | 38 | `.pi/memory/MEMORY.md:5`（`~/backups/pi-plugins-move-20261127-213434/MANIFEST.json`）· `archive/README.md`（5，`*.bak-2026*`）· `pi-hub-boot-launch-20261208/PLAN.md`（4） |
| 凭据路径 / agentDir | 51 | 92 | `registry.tsv`（14）· `README.md`（13，`~/.pi/agent/bin/pi-*` 软链入口）· `MEMORY.md:11`（`settings.json` 的 `packages`） |
| **合计（去重并集）** | 275 中 **172** | **823** | 见 §2 |

补充量化（路径写法分裂程度，A3 token 计数）：

| 写法 | 次数 | 备注 |
|---|---|---|
| `~/pi-plugins/<name>` | 108 | 主流写法（可移植，公开快照 sed 直接命中） |
| `/home/xuqianhui/…` | 71 | 生成物/计划文档里贴 `pi-plugins path` 原样输出 |
| `../../pi-plugins/<name>` | 53 | `settings.json` 相对路径（相对 `~/.pi/agent/`，出了仓就没意义） |
| `/home/xuqianhui1001/` | 4 | 历史家目录变体，`build.py:133-144` 专门为会话相关性判定生成 |

**git 之外但同在磁盘上**（重要）：`archive/pi-sessions-index-retired-20261206/` 是一个**未跟踪**的退役仓（自带 `.git`，
`.gitignore:13` 显式忽略），内有 `index.csv` 393 行 `/home/…` + `index.md`、`stats.md`，全树 gate 图案命中 6720/1043/25 行。
**它不进快照也不进 tarball**（见 §3、§4-F1），但它是本机上体量最大的单点隐私库。

## 发现表

严重度：P1 = 会进公开面且可识别到人/内网；P2 = 会进公开面但只泄露项目结构/一致性；P3 = 不进公开面（私有仓可接受），
或只是口径/可维护性。公开面两列：**快照** = `scripts/export-public-snapshot.sh` 产物；**tarball** = `npm pack` 产物。

| id | 严重度 | 类别 | 文件:行 | 现状 | 建议 | 公开面影响 |
|---|---|---|---|---|---|---|
| A3-01 | **P1** | H2 用户名 + H3 代理口（闸门假绿） | `scripts/export-public-snapshot.sh:141,144` | 闸门第 144 行的 `grep -rInE` **明文写着** `/home/xuqianhui`、`xuqianhui1001`、`pi-hub-suite`、`127.0.0.1:7890`；第 141 行 `./scripts/export-public-snapshot.sh:*) continue` 恰好把自己放行。第 3 步 sed 的替换 key 是 `/home/xuqianhui/`**（带尾斜杠）**，而闸门串里是 `/home/xuqianhui\|`（无斜杠）⇒ sed 也打不中。实测快照内该行原样存在 | 二选一：① 第 2 步 `rm -f scripts/export-public-snapshot.sh`（tarball 面不需要它，且它本是「本机生成/发布辅助」）；② 把模式串外置到未入仓的 `scripts/.scan-patterns`（`.gitignore` 掉）或在脚本里用变量拼接 / 读 env，使文件本身不含字面量。①成本更低 | **会**进快照（实测）；**不会**进 tarball（不在任何包 `files`） |
| A3-02 | **P1** | H2 署名不一致 | `pi-file-write-guard/LICENSE:3`、`web-search/LICENSE:3`、`mcp-stdio-server/`（无 LICENSE） | 12 个包里 10 份是 `Copyright (c) 2026 Qianhui Xu`，但 `pi-file-write-guard` 写 `xuqianhui`（**登录用户名**，不是署名），`web-search` 写 `Qinghuan Xia`（第三种拼法），`mcp-stdio-server` 没有 LICENSE 文件（其 `files` 里也没列）。`web-search` 的 `files` 同样没列 LICENSE | 统一 12 份为 `Copyright (c) 2026 Qianhui Xu`；给 `mcp-stdio-server` 补 LICENSE 并加入 `files`；`web-search` 的 `files` 补 `LICENSE`。注意闸门白名单 `./LICENSE:*` 让这行**永远不会红**，所以必须靠人工/一致性用例 | **会**进快照 + tarball（`pi-file-write-guard/LICENSE` 在 `files` 内） |
| A3-03 | P2 | H4 私有项目名裸露 | `pi-mailbox/CHANGELOG.md:6,78`；`scripts/npm-retire-deps-chain.sh:20-22,31,62`；公开 README 生成器 `scripts/export-public-snapshot.sh:88-89` | 闸门只认 `pi-hub-suite`（带 `-suite`），**裸 `pi-hub` 一路通行**：实测快照里 `pi-mailbox/CHANGELOG.md` 有 `消费方（如 pi-hub）`、`pi-hub UPLOAD_DIR`；`npm-retire-deps-chain.sh` 历史包名清单里 5 处 `pi-hub-server`；公开 README 里 `pi-auto` 那行被 sed 成「外部项目 `pi-hub`」——比原文更显眼 | 统一把裸 `pi-hub` 也纳入「私有项目名」名单（`pi-hub` → `the hub project`），或至少把 `pi-mailbox/CHANGELOG.md` 改写成「外部消费方」；`npm-retire-deps-chain.sh` 属发布辅助，可随 A3-01 一并从快照剔除 | **会**进快照（`scripts/*.sh` 保留）+ `pi-mailbox` **tarball**（CHANGELOG 在 `files`） |
| A3-04 | P2 | H1/H2 生成物（可接受但需登记） | `README.md:21,74,83,93`；`registry.tsv:53,69,78-83`；`sessions.md:93,114,185,231,242` | 三个生成物都是**本机 SSOT**：`build.py` 把 `pi-plugins path` 原始输出、`settings.json` 真实 `packages` 绝对路径、会话标题 / 真实 jsonl 文件名贴进去。`sessions.md` 甚至含用户历史命令行（`cd /home/xuqianhui/y700-elden`） | 现状**可接受**：第 2 步 `rm -rf .pi archive … sessions.md … registry.tsv` + 第 5 步**重新生成**公开 README（实测公开 README 零 `/home/`、零 `xuqianhui`）。建议只在 `.pi/memory/MEMORY.md` 补一句「`README.md`/`sessions.md`/`registry.tsv` = 本机 SSOT，公开面靠快照重生成，勿手改为可移植」以防有人「顺手脱敏」破坏 SSOT | **不会**进快照（删或重生成，实测）；**不会**进 tarball（根 `package.json` `private:true` 且无 `files`） |
| A3-05 | P2 | H1/H2 记忆库 | `.pi/memory/MEMORY.md:3,5,7,9,11` | 单文件 13 行里塞了：唯一物理位置 + 14 条过渡软链清单 + **内部备份目录** `~/backups/pi-plugins-move-20261127-213434/MANIFEST.json` + 会话库目录 `--home-xuqianhui-pi-plugins--` + `/proc` 写 fd 判据 + `settings.json` 相对路径 | `.pi` 整目录被第 2 步 `rm -rf .pi` ⇒ 不进公开面，**私有仓可接受**。但它是 **git 跟踪**的：一旦将来改用 `git filter-repo` 或把私有仓直接改 public（remote = `xiaquwan1001/pi-plugins`），这 13 行是最高密度泄漏点。建议在 PLAN 侧登记「此文件不可公开」，并给 `A:snapshot` 门加一条断言（快照里不得出现 `MEMORY.md`） | **不会**进快照（`.pi` 整删）；**不会**进 tarball |
| A3-06 | P2 | H3 代理口 + 组织域名 | `archive/systemd/pi-agents-cron.service:9-14` | 仍被 git 跟踪的 15 个 `archive/` 文件里，只有这一个含 `Environment=http_proxy=http://127.0.0.1:7890` / `https_proxy=…` / `no_proxy=…,ustc.edu.cn,edu.cn,nexavlinks.com`。其余 9 个单元（`archive/systemd/` 共 10 个跟踪文件）**已经可移植**（`Environment=TMPDIR=%h/.cache/pi-tmp`）。`archive/README.md` 把 `.bak-2026*` 备份件也一起跟踪了 | 结论 **(b) 是**：`127.0.0.1:7890` 仅在私有仓（`archive/` 被第 2 步整删，实测快照无 `archive/`）。无需改；若要更稳，把代理段改成注释示例（同 `pi-wechat-gateway/systemd/pi-wechat-gateway.service:11-15` 的做法） | **不会**进快照（`rm -rf archive`，实测）；**不会**进 tarball |
| A3-07 | P3 | H1 路径写法三套 | 见 §1 补充量化 | 同一事实三种写法并存：`~/pi-plugins/<p>`（108）·`/home/xuqianhui/pi-plugins/<p>`（71）·`../../pi-plugins/<p>`（53），另有 `1001` 历史变体（4）。前两种能被 sed 覆盖，但 `../../pi-plugins/` **没有任何 sed 规则**——它现在只在 `settings.json` 语境里出现（跟着 `registry.tsv` 一起被删），属侥幸 | 统一口径（§3 末给出）：**人读文档一律 `~/pi-plugins/<p>`**；`registry.tsv` 的 `install` 列保留 `../../pi-plugins/<p>`（它描述本机 `settings.json`，语义如此）；生成器输出（`pi-plugins path`）不得直接进文档，需过 `~/` 归约。新增第 4 条 sed 规则 `s#\.\./\.\./pi-plugins/#./#g` 兜底 | 现状：**不会**进快照（载体被删）；加规则后为「即使进也不会泄漏」 |
| A3-08 | P3 | H1/H2 日志面 | `pi-auto/src/kit/paths.ts:93-101`；`pi-agent-handoff/src/audit-log.ts:42-51`；`pi-mailbox/src/log.mjs:2,37` | 三类日志**确实写本机绝对路径与可识别人息**：`audit({cwd, command, pid, log})`（`pi-auto/src/units/bg/index.ts:113,132,151,307`）、handoff `<state>/agent-handoff/audit.log`、mailbox `<root>/logs/{error,requeued,dropped}.log`。落点全部是 `agentDir`（`~/.pi/agent/...`）**仓外** | 结论：**不会**被打包。① 不在 git；② 不在任何包 `files`；③ `prepublish-scan` 连 `test/`、`.pi/` 都拦，仓外文件压根不在 `npm pack` 清单里。**真正的转移风险**是「把日志/会话片段粘进 `.pi/plans` 或 `sessions.md`」——已发生（见 A3-04 的 `sessions.md:93,231,242`）。建议：`audit()` 的 `command` 字段截断时顺手把 `$HOME` 归约成 `~`（低成本、对排障无损） | **不会**进快照/tarball（仓外） |
| A3-09 | P3 | H5 快照 CI 脆弱点 | `.github/workflows/ci.yml:37-45`；`scripts/export-public-snapshot.sh:43-67` | 快照里删 `.pi/plans` 步骤靠**行级状态机**（`skip` 标志 + 正则），脚本自己在 `ci.yml:42-44` 注释「两处 .pi/plans 门必须连着排在 monorepo 门后面」。实测当前快照 `ci.yml` 无 `.pi/plans` 残留、step 块完整（未出现半截 YAML），但这是顺序敏感的实现 | 改为结构化删 step（按 `run:` 前缀匹配的 yaml 解析，不依赖相邻顺序）；或把内部门全收进一个 `- name: 内部审计门`，快照按 name 删一条 | 现状**不会**（实测）；脆弱性属可维护性 |

## 公开面规则核对

依据 `scripts/export-public-snapshot.sh` 的三条机制，逐条核对 A3 数据去向；**并已真跑一次快照到 `/tmp` 验证**（rc=0，259 文件 / 3.3 M）。

### 规则 1 — `rm`（第 2 步）：`rm -rf .pi archive __pycache__ sessions.md .no-backlinks bin build.py registry.tsv node_modules`

| 数据 | 会被 rm？ | 实测结论 |
|---|---|---|
| `.pi/memory/MEMORY.md`、`.pi/plans/*` | 是（`.pi` 整删） | 快照无 `.pi`（`ls` 报 No such file） |
| `sessions.md`、`registry.tsv`、`build.py`、`bin/` | 是 | 快照无这四项 |
| `archive/`（15 个跟踪文件，含 10 个 systemd 单元/定时器 + 1 个 `.bak`） | 是 | 快照无 `archive` |
| `archive/pi-sessions-index-retired-20261206/`（未跟踪） | 不在 `git archive HEAD` 里 | 从未进过快照 |
| **`scripts/`（含 `export-public-snapshot.sh` 自身）** | **否** ⚠ | **这是 A3-01 的漏口** |
| `.github/workflows/ci.yml` | 否（但要经规则 3 改写） | 见规则 3 |

### 规则 2 — `sed`（第 3 步）：7 条替换

`/home/xuqianhui/pi-plugins/`→`./`、`~/pi-plugins/`→`./`、`~/pi-hub-suite/pi-hub`→`the hub project`、`~/pi-hub-suite`→`the hub project`、
`/home/xuqianhui1001/`→`<home>/`、`/home/xuqianhui/`→`<home>/`、`--home-xuqianhui-pi-plugins--`→`--<home>-pi-plugins--`。

- **覆盖到的**：`~/pi-plugins/*`（108）、`/home/xuqianhui/pi-plugins/*`（71 中的多数）、`1001` 变体（4）、会话库目录名。
- **覆盖不到的**（逐条实测）：① `../../pi-plugins/*`（53，无规则，靠载体被删侥幸）；② `/home/xuqianhui/work/<repo>`（`README.md:74`、`registry.tsv:53`）——规则只匹配 `/home/xuqianhui/pi-plugins/`，但这两个载体都在 `rm` 名单里；③ **闸门串自身**（无尾斜杠，A3-01）；④ 裸 `pi-hub`（A3-03）。

### 规则 3 — 闸门（第 5 步）：`grep -rInE '/home/xuqianhui|xuqianhui1001|pi-hub-suite|127\.0\.0\.1:7890|ghp_…|gho_…|npm_…|BEGIN … PRIVATE KEY|AKIA…'`，带两条白名单

| 白名单 | 后果 |
|---|---|
| `./LICENSE:*\|*/LICENSE:*` | LICENSE 里的 `xuqianhui` **永不红**（A3-02 因此长存） |
| `./scripts/export-public-snapshot.sh:*` | **脚本自身的真实用户名/内网端口被放行**（A3-01，P1） |

闸门**不在**名单里的类别（会漏）：邮箱（除 `@github.com` 语境外无规则）、手机号、裸 `pi-hub`、`Qinghuan Xia`、`~/work/*`
（闸门无 `~/work`）、`~/backups/*`、真实 jsonl/session id。其中本 lane 实测：除 A3-01/A3-02/A3-03 三个具象外，其余**载体均被 `rm`/重生成挡住**，属「规则缺口但当前无实例」。

### 三个特别结论

**(a) 根 `README.md` 由 `build.py` 生成且含 `/home/<user>` —— 私有仓是否可接受？**
可接受，且**现在就已经安全**。理由（直接证据）：第 2 步不删 `README.md`，但第 5 步 `python3 … > README.public && mv README.public README.md` **整份重新生成**，生成器的 `HOST_LITERAL`/`HOST_REGEX` 只从 `registry.tsv` 的第 8 列（summary）取材并做替换。实测公开 README 首 12 行与全文中 `/home/`、`xuqianhui`、`~/pi-plugins`、`pi-hub-suite` 命中数 **均为 0**；`pi-plugins/README.md` 的 21 处 `/home`+`~` 一处未进。
**建议**：不改机制，只做两件收尾 —— ① 在第 5 步后加一条断言 `! grep -qE '/home/|xuqianhui' README.md`（现在靠第 5 步之后的全局闸门兜，等价但报错信息更指向 README）；② 把「裸 `pi-hub` → `the hub project`」加进生成器的 `HOST_LITERAL`（A3-03，实测公开 README 仍写着「外部项目 `pi-hub`」）。
**代价**：几乎为零（生成器已在，两行改动）；不做也**不会**泄漏路径/用户名，只是漏了「私有项目存在」这一层。

**(b) `archive/systemd/*.service` 的 `127.0.0.1:7890` 是否只在私有仓？**
**是。** 直接证据：`grep -rn 7890` 全树（排除 `node_modules`/`.git`/退役仓）共 4 处非文档命中——`scripts/export-public-snapshot.sh:144`（A3-01，在快照里）、`pi-mailbox/bin/contract-check.mjs:919` 与 `pi-wechat-gateway/test/unit-render.test.mjs:2,31,40,56`（把 `7890` 当**反面样例**断言，属有意保留的阴性控制，公开无害）、`archive/systemd/pi-agents-cron.service:12`。快照实测无 `archive/`。**tarball 面同样安全**：`pi-wechat-gateway` 的 `files` 含 `systemd`，但其单元模板只有 `http_proxy=http://127.0.0.1:<端口>` 注释占位（`:11-15`），且 `unit-render.test.mjs` 有 `assert.doesNotMatch(real, /7890/)` 用例守着。
**唯一残留**：`archive/systemd/pi-agents-cron.service` 的 `no_proxy` 含组织域名 `ustc.edu.cn`、`nexavlinks.com`，属 H3「可推内网身份」，同样只在私有仓。

**(c) 12 个包目录 / `scripts/` / `.github/` / `LICENSE` 里是否有漏网？**
用闸门的**同一份**正则跑全树（排除 `node_modules`、`.git`、`scripts/export-public-snapshot.sh`、`*/LICENSE`），按文件聚合后：
- **12 个包目录：0 命中** —— 无 `/home/<real user>`、无真实邮箱/手机号、无 LAN IP、无 `127.0.0.1:7890`（与 PLAN 验收项 `A:no-host-literals` 的现状一致）。
- **`.github/`：0 命中**（只有 `ci.yml`，无 `.md`）。
- **`scripts/`：3 类漏网** —— `export-public-snapshot.sh:144`（P1，A3-01）、`npm-retire-deps-chain.sh` 的 `pi-hub-server`（P2，A3-03）、`export-public-snapshot.sh:88-89` 把 hub 名映射成裸 `pi-hub`（P2，A3-03）。
- **`LICENSE`：3 处不一致** —— 见 A3-02（闸门白名单挡着，属「规则缺口 + 已有实例」，是本轮唯一被白名单掩盖的 H2）。
- **跨 lane 提醒**：`pi-mailbox/CHANGELOG.md` 在 `pi-mailbox` 的 `files` 内，所以 A3-03 同时是 **A4 的 tarball 面缺口**，不只是快照问题。

### 路径写法统一口径建议（回答第 4 问）

同一事实现有三套写法，建议按下表定一口径（`~/pi-plugins/<p>` 为主线）：

| 语境 | 唯一允许写法 | 理由 |
|---|---|---|
| 人读文档（`README.md` 生成段、`.pi/memory/*`、`.pi/plans/*`、包 `docs/`、`CHANGELOG.md`） | `~/pi-plugins/<p>` | 可移植、sed 已覆盖、`%h` 等价 |
| agentDir 下 | `~/.pi/agent/...`（advisory 档，允许） | 是 pi 的通用布局，非本机私货 |
| `registry.tsv` 的 `install` 列 | 保留 `../../pi-plugins/<p>` | 它描述的是 `~/.pi/agent/settings.json` 里的相对写法，换成 `~/` 反而失真 |
| 命令输出（`pi-plugins path`） | 不得直接粘贴进文档；粘之前过 `~/` 归约 | 现在 `README.md`/`registry.tsv` 的 `/home/…` 全是这么来的 |
| 绝不能出现 | `/home/<real user>`、`/home/<real user>1001`、`~/work/*`、`~/<x>-suite`、`~/backups/*` | — |

落地代价：`build.py` 里把 `path` 列的绝对路径在**输出前**做一次 `os.path.expanduser` 反向归约（1 处改动），
`export-public-snapshot.sh:32-41` 再加 1 条 `s#\.\./\.\./pi-plugins/#./#g`（1 行）。两处都是低风险。

## NOT-A-FINDING

1. **`archive/pi-sessions-index-retired-20261206/`（393 行 `/home/…`、`index.md`、`stats.md`、6720 处 gate 图案命中）** —— 不在 `git ls-files`（`git ls-files archive` 只回 15 个文件），且 `.gitignore:13` 有显式规则 `/archive/pi-sessions-index-retired-20261206/`，`git check-ignore -v` 确认命中。JD：`git archive HEAD` 不带它，`npm pack` 也不扫它。**判不进公开面。** 但它是本机单点隐私密度最高处，建议另开一条「本地数据治理」项（不在本轮 H1–H5 内）。
2. **`archive/` 里 10 个 systemd 单元/定时器用 `%h/…` 而非绝对路径** —— 已是可移植写法（`Environment=TMPDIR=%h/.cache/pi-tmp`、`ExecStart=%h/.pi/agent/bin/pi`），符合 H1「参数化」期望。不报。
3. **`pi-wechat-gateway/test/unit-render.test.mjs` 与 `pi-mailbox/bin/contract-check.mjs` 里的 `/home/`、`7890`** —— 是**阴性控制**（断言「不许出现」），字符串存在即功能存在。不报（A4 已有同类白名单口径）。
4. **`.pi/plans/*/lanes/**/*.md` 里大量 `/home/xuqianhui`、`~/pi-hub-suite`** —— 计划/审计记录本身就要求引用真实路径，随 `.pi` 整删。按 PLAN「`.pi` 只进私有仓」口径，均不报。
5. **`sessions.md` 的 270 行私有会话标题 / 真实 jsonl 文件名** —— 生成物、被 `rm`、且根包 `private:true`。不报（只在 A3-04 登记为 SSOT）。
6. **`prepublish-scan` 扫不到 `MEMORY.md`/`sessions.md`/`registry.tsv`** —— 这不是缺口：这三者本就不在 `git archive`/`npm pack` 的发布集合里，扫描器按「真实 tarball 清单」设计是对的。不报。
7. **`pi-auto` / `pi-agent-handoff` / `pi-mailbox` 日志写 `cwd`/`command`/`pid`** —— 落点 `agentDir` 仓外，不进任何发布物。不报（只在 A3-08 给了可选改进）。

## 复现命令

```bash
cd /home/xuqianhui/pi-plugins

# S0 范围：git 跟踪的 A3 文件（275）
git ls-files | grep -vE '^(pi-agent-handoff|pi-auto|pi-file-write-guard|pi-mailbox|pi-plugin-kit|pi-reload-queue|pi-session-integrity|pi-undo|pi-wechat-gateway|context-meter|web-search|mcp-stdio-server)/' \
  | grep -E '^(README\.md|sessions\.md|registry\.tsv|\.gitignore|\.pi/memory/|\.pi/plans/|archive/|\.github/)' > /tmp/a3_tracked_scope.txt
wc -l /tmp/a3_tracked_scope.txt

# S1 分类计数（每类 files/lines，宽松正则）
grep -cE '/home/[A-Za-z0-9._-]+|/Users/[A-Za-z0-9._-]+|~/pi-plugins|~/.pi/agent' $(cat /tmp/a3_tracked_scope.txt) | grep -vc ':0$'
grep -rho 'xuqianhui'    $(cat /tmp/a3_tracked_scope.txt) | wc -l   # H2
grep -rho 'pi-hub-suite\|~/work/\|~/[A-Za-z0-9._-]*-suite' $(cat /tmp/a3_tracked_scope.txt) | wc -l  # H4

# S2 路径写法三套
for p in '~/pi-plugins/' '/home/xuqianhui/' '../../pi-plugins' '/home/xuqianhui1001'; do
  printf '%-24s %s\n' "$p" "$(grep -rho -- "$p"[A-Za-z0-9._/-]* $(cat /tmp/a3_tracked_scope.txt) 2>/dev/null | wc -l)"; done

# S3 真跑公开快照（唯一允许的写：/tmp）
timeout -k 5 150 bash scripts/export-public-snapshot.sh /tmp/a3-snap-1 ; echo "RC=$?"
ls /tmp/a3-snap-1                                    # 无 .pi / archive / sessions.md / registry.tsv / build.py
grep -rn 'xuqianhui'  /tmp/a3-snap-1                 # => scripts/export-public-snapshot.sh:144 + pi-file-write-guard/LICENSE:3
grep -rn 'pi-hub'     /tmp/a3-snap-1                 # => pi-mailbox/CHANGELOG.md:6,78 + scripts/npm-retire-deps-chain.sh
grep -cE '/home/|xuqianhui' /tmp/a3-snap-1/README.md # => 0（README 重生成）

# S4 全树闸门图案（排除白名单），按文件聚合
grep -rInE "/home/xuqianhui|xuqianhui1001|pi-hub-suite|127\.0\.0\.1:7890|ghp_[A-Za-z0-9]{10,}|npm_[A-Za-z0-9]{20,}|BEGIN [A-Z ]*PRIVATE KEY" . \
  | grep -v '^\./\.git/' | grep -vE 'scripts/export-public-snapshot\.sh|/LICENSE:|^\./node_modules/' \
  | awk -F: '{print $1}' | sort | uniq -c | sort -rn | grep -E '^ *[0-9]+ \./(pi-|context-|web-|mcp-|scripts/|\.github/)'

# S5 LICENSE 一致性
for p in pi-agent-handoff pi-auto pi-file-write-guard pi-mailbox pi-plugin-kit pi-reload-queue \
         pi-session-integrity pi-undo pi-wechat-gateway context-meter web-search mcp-stdio-server; do
  printf '%-22s %s\n' "$p" "$(sed -n 3p $p/LICENSE 2>/dev/null || echo NO_LICENSE)"; done

# S6 日志面落点（仓外）
sed -n 92,102p pi-auto/src/kit/paths.ts          # audit() => path.join(autoRoot(), "audit.log")
sed -n 42,52p  pi-agent-handoff/src/audit-log.ts # auditPath(stateDir)
sed -n 1,20p   pi-mailbox/src/log.mjs            # <root>/logs/<kind>.log

# S7 退役仓是否被跟踪 / 被忽略
git ls-files archive | wc -l                     # => 15
git check-ignore -v archive/pi-sessions-index-retired-20261206/index.csv   # => .gitignore:13
```

## 交接给 L0 的裁定建议

1. **必改（P1）**：A3-01（快照第 2 步加 `rm -f scripts/export-public-snapshot.sh`，或模式串外置）、A3-02（LICENSE 12 份统一 + `mcp-stdio-server` 补 LICENSE）。
2. **建议改（P2）**：A3-03（裸 `pi-hub` 纳入替换名单，同时修 `pi-mailbox/CHANGELOG.md`——这条跨 A4 的 tarball 面）。
3. **只登记（P2/P3）**：A3-04/A3-05/A3-06/A3-08 —— 现状不进公开面，写入 PLAN「本机 SSOT / 不可公开」清单即可。
4. **口径类（P3）**：A3-07（三套写法归一）、A3-09（快照 CI 结构化删 step）。
