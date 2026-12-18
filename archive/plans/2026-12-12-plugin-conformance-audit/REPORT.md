# 自研插件四问体检 — REPORT（2026-12-12）

口径：用户四条 —— ①内容自描述（不依赖本机知识/路径，装上就能用）②尽量复用 pi 原生、最小侵入
③功能与声称一致、边界清晰 ④npm 与 GitHub readme 最新且已发版。

方法：**不新写判据**，先跑既有门 + 三个外部真值对拍（npm 上架 tarball / 公开快照仓 / git 远端），
只补既有门测不到的那一层。所有数字都能指回下面列出的命令。

## 0. 结论（数字先行）

| 问 | 判定 | 证据 |
|---|---|---|
| ①自描述 | **PASS** | `gate.sh all` → PASS 13 / FAIL 0；13 个 tarball 自包含 13/13（`pi.extensions`/`bin`/`main` 入口文件全在包内、README 全在）；`/home/*`、`/usr/bin/node`、机器名/项目名命中 0 处（唯一 `/usr/bin/node` 是 shebang 与一条注释） |
| ②复用原生/最小侵入 | **PASS（2 处债）** | kit 原语单一实现（`/proc stat` 解析、原子 JSON 写只在 `pi-plugin-kit` 出现，仓内唯一重复是 `archive/*.orig`）；注册面 9 tools / 22 commands / 36 events / 5 CLI / 3 skills，与 `.pi/responsibility/registration.tsv` 双向对账 PASS（rows=78 packages=13）；边界 G1 dup=0 / G2 violations=0 / G3 violations=0；`docs/ownership.md` 已把事件/状态根/注册名三张表落盘 |
| ③功能≡声称、边界 | **PASS（1 处别名说明可接受）** | 注册名 39 个里 34 个能在本包 README/docs 逐字查到；剩 5 个是 `pi-session-integrity` 的 `/session-guard-*` 旧别名，README 用 `/session-guard*` 通配一句说明（非缺口）；`docs-gate` A/B/C 绿，E（description/README/promptGuidelines 三方一致）本轮抽验：`pi-file-write-guard` 的 description 与「默认 block」一致 |
| ④发版面 | **FAIL** | npm 版本 12/13 一致（`pi-auto` 3.3.0 未发布，registry 已如实标注）；**但 12 个已发布包里 11 个「同版本号内容 ≠ npm 上的 tarball」**（发版后又改了源码/文档，没 bump）；公开快照仓 `pi-plugins-src` 13 个包里 8 个版本落后 + `pi-hub-status` 整包缺失 |

一句话：**代码自身的自描述与边界是干净的；烂在「发版后改东西不发版」这一条上——npm 上同版本号的包
已经和源码不一致，公开快照仓落后 1–2 个版本。**

## 1. ①自描述：机器读数

```
bash .pi/plans/2026-12-12-npm-selfdesc/gate.sh all
→ PASS context-meter / mcp-stdio-server / pi-agent-handoff / pi-auto / pi-file-write-guard /
  pi-hub-status / pi-mailbox / pi-plugin-kit / pi-reload-queue / pi-session-integrity / pi-undo /
  pi-wechat-gateway / web-search   （A 安装段 / B env 表 / C 排障段 / D 无本机专有事实）
合计 PASS=13 FAIL=0 SKIP=0
```

**tarball 自包含（13/13 PASS）**：对每个包 `npm pack` 后按 `package.json` 的 `pi.extensions` /
`pi.skills` / `bin` / `main` 逐项在 tarball 里找，全部命中；每个 tarball 都带 `package.json` 与
`README.md`；没有任何 `workspace:` / `file:..` / `/home/…` 依赖。

**零本机专有事实**：解包 tarball 后 `grep -rInE '/home/[a-z]|/usr/bin/(node|env)|C:\\\\Users|xiaquwan1001|MDX5T|P40'`
命中仅 8 条，全部是 `#!/usr/bin/env node` 类 shebang + `pi-wechat-gateway/src/main.ts:13` 一条提到
「某些发行版的 `/usr/bin/node` 没编 TS 支持」的注释（属解释性文字，不带本机路径）。

## 2. ②复用原生 / 最小侵入：机器读数

```
bash tools/verify.sh --tests
→ SUMMARY pass=10 skip=0 fail=0 mode=full
   G1 names=9 dup=0 / G2 roots=5 violations=0 / G3 checked=13 declared=8 violations=0
   contract 28 / release-face 17 / registration-matrix rows=78 packages=13 / typecheck 0
```

- **共享原语单一实现**：`/proc/<pid>/stat` starttime 解析、`writeJsonAtomic`（writeFileSync+rename 成对形状）
  只在 `pi-plugin-kit/index.mjs` 出现；`grep` 全仓唯一其它命中是 `archive/session-lock.ts.orig-20261204`（冻结的历史件）。
- **kit 消费面**：12 个装机包里 8 个依赖 `pi-plugin-kit`（handoff 18 处 / auto 26 / guard 6 / mailbox 23 /
  reload-queue 8 / integrity 24 / wechat 22 / web-search 8 处引用）。
- **注册面**：9 tools、22 commands、36 events、5 CLI、3 skills、1 provider；与台账双向差集为空，
  说明「代码里注册的」和「自称注册的」没有漂移。
- 债 1（已知，已落表）：`agent_settled` 四方共管（pi-auto / handoff / reload-queue / session-integrity），
  无顺序契约 —— `docs/ownership.md` 已写明「settle 后最多一个主动派发者」，但**没有对应门**。
- 债 2（本轮新发现）：`web-search` 的 `pi-plugin-kit` pin 是 **0.4.0**，其余 7 个消费包都是 **0.5.0**；
  它只用 `agentDir()`（0.4.0 就有），所以不算错，但「全仓 pin 一致」这句话在 registry 里只对 7 包成立。
  另：`pi-wechat-gateway`/`web-search` 对 `mcp-stdio-server` 仍 pin 0.2.1（本地 0.2.2），registry 已写明。

## 3. ③功能 ≡ 声称：抽查

- 注册名逐字核对：tools/commands/CLI/skills 共 39 个名字，34 个能在本包 `README*.md`/`docs/`/`skills/`
  里查到；5 个未逐字出现的是 `session-guard{,-audit,-check,-conflicts,-fork,-legacy}` 旧别名，
  `pi-session-integrity/README.md:143` 用 `/session-guard*` 一句话覆盖，属**可接受的通配说明，不是缺口**。
- README 里已退役的东西没有死引用：`/session-guard-restore`、`/session-integrity-restore`
  在 README 里被明确写为「随副本机制一起退役」，代码里确实没有（`rg restore src/commands.mjs` 零命中）。
- 边界：三张表（事件→owner / 状态根→唯一写者 / 注册名→包）在 `docs/ownership.md`，且 G1/G2 机检与表同源。

## 4. ④发版面：FAIL（本轮唯一红）

### 4.1 npm 版本号（OK）

`npm view <pkg> version` ↔ 本地 `package.json`：**12/13 相同**；
唯一不同 `pi-auto-unattended` 本地 3.3.0 / npm 3.2.2 —— registry.tsv 已写明「本地 3.3.0 未发布」，**台账诚实**。

### 4.2 npm 同版本号内容（FAIL：11/12）

对每个包分别 `npm pack <name>@<ver>`（已发布）与 `npm pack`（本地 HEAD），解包 `diff -rq`：

| 包 | 差异文件数 | 差异文件（去掉 README/CHANGELOG 后的实质项） |
|---|---|---|
| pi-context-readout@0.1.7 | 1 | —（仅 README） |
| pi-plugin-kit@0.5.0 | 1 | —（仅 README） |
| mcp-stdio-server@0.2.2 | 1 | —（仅 README） |
| pi-undo-stack@0.1.5 | 1 | —（仅 README） |
| pi-reload-queue@0.1.5 | **0** | 完全一致（唯一干净的包） |
| pi-file-write-guard@0.4.2 | 4 | `package.json`（description 改写）、`src/config.ts` |
| pi-mailbox@0.10.1 | 3 | `bin/contract-check.mjs`、`contract.md` |
| pi-session-integrity@0.5.6 | 2 | `src/proc.mjs`（判活改走 kit） |
| pi-hub-status@0.1.0 | 2 | `extensions/pi-hub-status.ts`（注释中性化） |
| pi-web-search-local@0.3.5 | 3 | `index.ts`（promptSnippet 提供商列表）、`package.json`（description + kit 0.2.1→0.4.0） |
| pi-agent-handoff@0.10.2 | 5 | `src/brief-compose.ts`、`extensions/pi-subagents-support.ts`（`agentDirFromEnv` 改委托 kit） |
| pi-wechat-gateway@0.8.4 | 5 | `src/slug.ts`、`src/state-file.ts` |

含义：**同一个版本号，npm 上的代码 ≠ 仓库里的代码 ≠ tag 指向的代码**（tag 都在，但 tag 之后又有改动）。
装 `npm i pi-wechat-gateway@0.8.4` 的人拿到的 slug/state-file 与 GitHub `main` 不同，这就是「发版后不 bump 就改代码」的直接后果。

### 4.3 GitHub 面

- `git rev-list --left-right --count origin/main...HEAD` → `0 0`：**GitHub main 与本地 HEAD 一致**（README、代码都推了）。
- 每个包的发布 tag 存在（`pi-agent-handoff@0.10.2` … `pi-hub-status@0.1.0`），但如上，tag 内容落后于 HEAD。
- `ustc` 远端落后 3 个 commit（本批之前就未推，非本轮引入）。

### 4.4 公开快照仓 `xiaquwan1001/pi-plugins-src`

`bash scripts/check-release-face.sh --verify-snapshot` → **PASS 5 / FAIL 9 / SKIP 0**
（13 个在 export `PKGS` 里的包）：

| 落后（快照版本 → 本地） | 一致 |
|---|---|
| pi-agent-handoff 0.9.1→0.10.2、pi-auto 3.1.1→3.3.0、pi-file-write-guard 0.4.0→0.4.2、pi-mailbox 0.9.0→0.10.1、pi-plugin-kit 0.3.0→0.5.0、pi-reload-queue 0.1.3→0.1.5、pi-session-integrity 0.5.4→0.5.6、pi-wechat-gateway 0.8.0→0.8.4 | pi-undo 0.1.5、context-meter 0.1.7、web-search 0.3.5、mcp-stdio-server 0.2.2 |
| **pi-hub-status：快照仓里整包缺失**（`export-public-snapshot.sh` 的 PKGS 有它、已推快照没它 ⇒ 404 + 浅克隆确认无此目录） | |

## 5. 本轮顺带修的门（判据缺陷，不是放宽）

`scripts/check-release-face.sh` 的 snapshot 腿原实现有 4 个缺陷，实测都会给出错误三态：

1. **一次抓取失败 ⇒ 后面全部 SKIP**（`net_fail>0` 短路）：raw.githubusercontent 对「一口气 12 个包」会 429，
   实测把一次 429 变成 6 个包「未比对」（`SUMMARY fail=6 skip=7`，其中 7 个 SKIP 里 6 个其实拿得到真值）。
2. **拿 `api.github.com` 兜 CDN 缓存，匿名配额只有 60/h**：本轮实测 `rate_limit core remaining=0`，
   兜底整段失效 ⇒ 有把「raw 缓存旧值」误判成 FAIL 的风险。
3. **404 当成「无网」**：`curl -f` 吞掉状态码，`pi-hub-status` 在快照仓里缺失被报成 SKIP（假绿）。
4. **`IFS=$'\t'` + 空字段塌列**（本轮首跑踩到，已用 `|` 分隔 + 自注释说明）：`remote_ver` 为空时
   `raw_status` 串到前一列，缺席包走错分支。

现在的判定顺序（都在同一份文件里写了理由）：

- raw 只当快路径（每包 3 次尝试、1s 退避），**单个包失败只影响自己**；
- 需要复核时做**一次浅克隆**（~5MB，不烧 API 配额）拿真值，克隆成功即以克隆为准；
- `200` → 比版本；`404` → FAIL「快照仓缺该包」；raw 与克隆都拿不到 → SKIP（无网不 FAIL）；
- 拿到 raw 却说旧、又无法克隆复核 → 仍 FAIL，但说明里写明「未能排除 CDN 缓存」（不许悄悄当绿）。

**自证**：

| 检查 | 命令 | 读数 |
|---|---|---|
| 有判别力（同一次运行里两种极性都有） | `--verify-snapshot` | PASS 5 / FAIL 9（4 个真新、8 个真旧、1 个真缺） |
| 阴性控制：快照仓不存在 | 临时副本把 `SNAPSHOT_REPO` 改成 `…-does-not-exist` | **FAIL 13 / PASS 0**（全部「快照仓缺该包」） |
| 还原 | 复跑 | 回到 PASS 5 / FAIL 9 |

回归：`bash tools/verify.sh` → SUMMARY pass=8 skip=0 fail=0（fast 模式 8 腿全绿，snapshot 腿不在默认面内）。

## 6. 待办（都需要「对外发布」这一步，按规则留给用户点头）

| # | 动作 | 影响面 | 命令 |
|---|---|---|---|
| R1 | 给 11 个「同版本号内容已变」的包各发一个 patch（4 个只差 README 的也一起，保证 npm 页与源码一致） | 11 个 npm 包 | `npm version patch -w <pkg>` → `npm publish -w <pkg>`（需 OTP） |
| R2 | `pi-auto` 3.3.0 首发布 | 1 个 npm 包 | `npm publish -w pi-auto` |
| R3 | 重推公开快照仓（8 个落后 + `pi-hub-status` 缺失） | `pi-plugins-src@main` | `bash scripts/export-public-snapshot.sh <tmp>` → 推该仓 |
| R4 | 把 `ustc` 远端补推 3 个 commit | 内网 mirror | `git push ustc main` |
| R5 | 给 `agent_settled` 加一道「settle 后只许一个派发者」的机检（本轮只在 `docs/ownership.md` 写了纪律） | 代码+门 | 待定（可能要改 pi-reload-queue 走 pi-auto 队列） |
| R6 | `web-search` 的 `pi-plugin-kit` pin 0.4.0 → 0.5.0（纯对齐，无行为变化） | 1 个包 | 随 R1 一起 |

R1/R2/R3 是「一致性的真正修法」；不做的话，第 ④ 条会一直是红，且下一个人 `npm i` 到的东西与仓库不符。

---

## 7. 收尾（同日晚，债务清理 + 发版）

用户裁定：**先清债、再推送发版**。以下全部实测读数。

### 7.1 债务清理（代码 + 门）

| 债 | 处理 | 读数 |
|---|---|---|
| `agent_settled` 四方共管无顺序契约（② 的债 1） | kit 0.6.0 新增 `claimSettleDispatch(cycle, owner)`；handoff 0.10.3 / reload-queue 0.1.6 派发前拿仲裁，被抢则**不发、不清 pending**、落 `deferred` 审计、下周期重试。周期 ID = 宿主事件对象引用（`extensionRunner.emit()` 对同一次 settle 的所有 handler 传同一个 event），仲裁槽挂 `globalThis[Symbol.for("pi.settleDispatch.v1")]`（npm 装的各 plugin 各带一份 kit 副本，模块级变量不共享） | kit 用例 41→43、reload-queue 19→20、handoff 123→124；三包全绿 |
| 同一事件「无门」（② 的债 1 后半） | 新门 **G4**：`agent_settled` 里 `sendUserMessage` 的文件集合 ↔ `docs/ownership.md` 派发表**双向差集**，且每个派发者必须调过 `claimSettleDispatch` | `G4 dispatchers=2 listed=2 violations=0`；阴性控制三条（未登记 / 已过期 / 没调 claim）实测全红：`FAIL G4:unlisted|stale|no-claim` |
| kit pin 漂移（② 的债 2） | web-search 0.4.0 → 0.6.0 对齐；`mcp-stdio-server` 消费方 pin 0.2.1 → 0.2.3；registry 文案同步（原写「精确 pin 0.2.1」已过期） | `grep pi-plugin-kit */package.json` = 8 包全 0.6.0 |
| 快照门自身 4 缺陷 | 前一批已修（raw 快路径 + 浅克隆真值 + 404 判缺包 + 单包失败不连坐） | 本轮 `--verify-snapshot` **PASS 14 / FAIL 0** |
| 公共面残留本机知识 | scripts/README.md、docs-manifest.sh、gate-docs.sh、tools/verify.sh、docs/ownership.md 里的 `.pi/plans/...` 引用与 `~/pi-plugins` 注释改成自含说明；pi-hub-status 测试夹具私网 IP/端口改 RFC 5737 文档地址（`192.0.2.5` / `198.51.100.2`），`private-patterns` 只放行产品默认端口 `127.0.0.1:6768` 并加自测「邻居 6769 仍红」 | 快照导出扫描 `scan-dir files=299 block=0` |

### 7.2 发版（13 包）

- 版本：kit 0.6.0、pi-auto-unattended 3.3.0（首发）、其余 11 包 patch（handoff 0.10.3 / reload-queue 0.1.6 / wechat 0.8.5 / mailbox 0.10.2 / integrity 0.5.7 / guard 0.4.3 / web-search 0.3.6 / mcp-stdio 0.2.3 / context-meter 0.1.8 / undo 0.1.6 / hub-status 0.1.1）。
- npm：`npm-pub publish` 13/13 成功；`npm view` 逐个核对 **13/13 版本一致**。
- **内容一致性（上一批的红线）**：逐包 `npm pack <name>@<ver>`（已发布）↔ 本地 `npm pack` 解包 `diff -rq` ⇒ **13/13 files=0**（上一批是 12 个里 11 个有差异）。
- 干净安装冒烟：`/tmp/inst` 里 `npm i pi-agent-handoff@0.10.3 pi-reload-queue@0.1.6 pi-wechat-gateway@0.8.5` ⇒ 依赖解出 kit 0.6.0 / mcp-stdio-server 0.2.3，无缺失。
- 公开快照仓 `pi-plugins-src`：`2e74f8c → eeccb45`（4.1 MB / 299 文件，扫描 block=0），**13/13 版本与本地一致**，pi-hub-status 首次进快照。
- git：`origin/main`、`ustc/main` 均与 HEAD 一致（`0 0`）；13 个包 tag 两端都存在。
- 门：`bash tools/verify.sh --tests` → **SUMMARY pass=11 skip=0 fail=0**（新增 G4 后由 10 腿变 11 腿）。

### 7.3 明确没做

- `agent_settled` 的**派发顺序**仍是「先到先得」，不是优先级仲裁：按优先级就需要把派发推迟到所有 handler 之后，
  而宿主的 deferred 队列在 emit 结束时就 `splice(0)` 执行，跨出这个窗口发消息会变成「新起一轮」，风险大于收益。
  当前契约（同周期 ≤1 个派发者 + 被抢者下周期重试）已由 G4 与两包用例守住。
