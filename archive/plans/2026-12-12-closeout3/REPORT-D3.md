# REPORT-D3 — 把「随包发布的非主 README `.md`」做成生成式清单 + A/B/C 机检

批次：2026-12-12-closeout3 lane D3。**只新增两个脚本**，未改任何包内文档/源码，未改
`../2026-12-12-npm-selfdesc/gate.sh`，未 commit、未联网。

产出：

| 文件 | 作用 |
|---|---|
| `.pi/plans/2026-12-12-closeout3/docs-manifest.sh` | 生成清单：每个包 `package.json.files` ∩ 磁盘实际存在的 `.md`，排除主 `README.md`；`CHANGELOG.md` 有意豁免（与 `GATE-V2-GAPS.md` §4.2、`npm-selfdesc/gate.sh` 只对它跑 D 的口径一致）。可执行，也可 source（`manifest_rows` / `manifest_abs_files`）。 |
| `.pi/plans/2026-12-12-closeout3/gate-docs.sh` | 拿清单跑 A/B/C；`--list` 只打印清单；`--root DIR` 指到夹具根（阴性对照/基线复跑用）。三态退出码 0 / 1 / 3。 |

## 1. 清单（`--list`，当前状态）

```
$ bash .pi/plans/2026-12-12-closeout3/gate-docs.sh --list
== 随包 .md 清单（package.json.files ∩ 磁盘，排除主 README.md / CHANGELOG.md）：8 个（root=/home/xuqianhui/pi-plugins）
包 | 相对路径
pi-agent-handoff | skills/agent-handoff/SKILL.md
pi-auto | docs/error-nudge-scope.md
pi-auto | docs/schedules.md
pi-file-write-guard | README.zh-CN.md
pi-hub-status | skills/pi-hub/SKILL.md
pi-mailbox | contract.md
pi-reload-queue | docs/verification.md
pi-wechat-gateway | skills/wechat-gateway/SKILL.md
exit=0
```

与 `../2026-12-12-closeout2/GATE-V2-GAPS.md` §0 的 8 个文件**逐行一致**，但不再手抄：改 `files` 或加/删 `.md`
清单会自动跟着变。`pi-wechat-gateway/docs/` 等只有 `demo.png` 的目录贡献 0 个，`context-meter` /
`mcp-stdio-server` / `pi-plugin-kit` / `pi-session-integrity` / `pi-undo` / `web-search` 无对象。

## 2. 判据实现（照 `POLICY.md` / `gate.sh` 口径，对象换成这些文件）

| 判据 | 机检部分 | 人工部分（脚本输出里注明，不冒充 PASS） |
|---|---|---|
| **A 前置明确** | 文件里出现**外部前置信号**（`systemctl` / `journalctl` / `systemd-run` / `loginctl` / `mcp.json` / `@earendil-works/`，以及**非本包**的 `mailbox-send`）时，必须同时有「前置 / 前置条件 / 依赖 / 需要 / 要求 / Prerequisite」行，或 `pi install` / `npm i -g` 安装命令，否则 `A=FAIL` | 「前置写全了没有」（例如 pi-hub 只给 hub server 不给本包、systemd-only 无退化说明）仍需人看 |
| **B env 默认值（弱判据）** | 文件提到的每个具体 `PI_*` 变量，必须在**某个随包文档或主 README**里有默认值（表格首格，或同一行含「默认」）；`PI_X_*` 这种前缀通配按通配跳过并留一条提示 | 「文档里的默认值/行为与 `src` 真值是否一致」——这轮**只做到弱判据**，深判留人工，脚本每次都在脚注里说明 |
| **C 路径写法** | ① 禁本机绝对路径/本机安装副产物：`/home/<u>`、`/Users/<u>`、`/usr/bin/node`、`C:\Users`、`~/.pi/agent/bin/`；② 禁裸相对子目录：`state/`、`logs/`、`inbox/`、`inbox-queue/`、`inbox-queue-read/`、`outbox/`、`presence/`、`uploads/`、`delivered/`、`expired/`、`drafts/` 前一个字符不是 `/`、`~`、`<`、`$`（即没锚到 `<agentDir>` / `<root>` / `~/` / 已定义变量）；③ 裸状态文件名 `session-<pid>.json` | 「这个路径在别的机器上是否真实存在」仍需人看 |

C ② 的锚点集合：`<agentDir>/state/…`、`<root>/logs/…` 里子目录名前一个字符是 `/`，不会误报；`~/…`
不匹配；`${PI_X}/state/…` 同样不匹配。

## 3. 当前状态读数（exit 1，有真实缺口）

```
$ bash .pi/plans/2026-12-12-closeout3/gate-docs.sh
== 随包文档门禁 A/B/C：8 个文件
PASS pi-agent-handoff/skills/agent-handoff/SKILL.md：A=PASS B=PASS C=PASS
FAIL pi-auto/docs/error-nudge-scope.md：A=PASS B=PASS C=FAIL
     - C：裸状态文件名（没写根，读者无法定位）：28 / 38 / 67 行的 `session-<pid>.json`
FAIL pi-auto/docs/schedules.md：A=PASS B=PASS C=PASS
PASS pi-file-write-guard/README.zh-CN.md：A=PASS B=PASS C=PASS
PASS pi-hub-status/skills/pi-hub/SKILL.md：A=PASS B=PASS C=PASS
FAIL pi-mailbox/contract.md：A=PASS B=FAIL C=FAIL
     - B：提到的 PI_HUB_UPLOAD_DIR 在随包文档与主 README 里都没有默认值
     - C：裸相对路径：9/10 行 `logs/error.log`、32 行 `presence/`、36 行 `presence/`+`inbox/`+`logs/`+`state/`、37 行 `state/`、39 行 `presence/<pid>.json`（共 20+ 处，脚本 head -6）
PASS pi-reload-queue/docs/verification.md：A=PASS B=PASS C=PASS
FAIL pi-wechat-gateway/skills/wechat-gateway/SKILL.md：A=PASS B=PASS C=FAIL
     - C：裸相对路径：9 行 `outbox/`、`inbox-queue/`；27 行 `inbox-queue-read/`
== 合计：PASS=5 FAIL=3（清单 8）
== 机检抓到的缺口：A=0 B=1 C=3
exit=1
```

**注意时序**：任务点名的两个例子（wechat SKILL 缺前置、pi-auto docs 的本机路径）在**当前工作树里已被并发
lane D1/D2 修掉**（`git status` 里 `M pi-wechat-gateway/skills/...`、`M pi-auto/docs/schedules.md`），所以当前
复跑 A=0。为了证明 A/C 确实能抓到它们，我用 `HEAD` 版本的原文做了基线夹具（§4.2），A 在 wechat SKILL 与
schedules 上直接变红、C 在 `~/.pi/agent/bin/mailbox-send` 上直接变红。

当前仍红的 3 个文件是真缺口（D1 只改了 wechat SKILL 的语义与前置，没锚 `outbox/`、`inbox-queue-read/`；
`contract.md` 的 20+ 处裸子路径与 `error-nudge-scope.md` 的裸 `session-<pid>.json` 都没人动）。

## 4. 阴性对照（证明不会假绿）

### 4.1 空清单 ⇒ exit 3 SKIP（不是 0）

```
$ bash .pi/plans/2026-12-12-closeout3/gate-docs.sh --root /tmp/gate-docs-fix.*/empty
== 随包文档门禁 A/B/C：0 个文件
SKIP：清单为空（0 个随包非主 README 的 .md）——没有任何可检查对象，不是 PASS
      （原因：各包 package.json.files 未声明 .md，或目录里没有 .md；本门禁不会把空夹具当 PASS）
exit=3
$ bash .pi/plans/2026-12-12-closeout3/gate-docs.sh --root …/empty --list
== …：0 个 …
SKIP：清单为空（0 个随包非主 README 的 .md）——没有任何可检查对象，不是 PASS
exit=3
```

夹具：`empty/pkga/package.json` 只声明 `files:["README.md"]` + 一个 `README.md`。

### 4.2 逐判据坏样本（临时夹具，未入库）

```
$ bash .pi/plans/2026-12-12-closeout3/gate-docs.sh --root /tmp/gate-docs-fix.*/red
FAIL pkgb/docs/a-prereq.md：A=FAIL   # 有 systemctl，无「前置/依赖/需要」也无安装命令
FAIL pkgb/docs/b-env.md：B=FAIL      # 提到 PI_PKGB_UNDOC，README 表里没有
FAIL pkgb/docs/c-path.md：C=FAIL     # `state/pkgb/audit.log` 裸相对 + `/home/someone/x`
exit=1
```

### 4.3 用 `HEAD` 原文复跑（证明 A 抓 A1/A6、C 抓 C4/C1/C2）

把所有包的 `package.json`+`README.md` 取 `HEAD`，再把 8 个基线文档换成 `HEAD` 原文，`--root` 指过去：

```
FAIL pi-auto/docs/schedules.md：A=FAIL C=FAIL
     - A：提到外部前置（systemctl systemd-run mailbox-send）却没有前置声明/安装命令
     - C：11/16 行 `~/.pi/agent/bin/mailbox-send`（本机安装副产物）
FAIL pi-wechat-gateway/skills/wechat-gateway/SKILL.md：A=FAIL C=FAIL
     - A：提到外部前置（journalctl loginctl mcp.json systemctl）却没有前置声明/安装命令
     - C：9 行 `outbox/`、`inbox-queue/`；16 行 `inbox-queue-read/`
FAIL pi-auto/docs/error-nudge-scope.md：C=FAIL（26/32/61 行 `session-<pid>.json`）
FAIL pi-mailbox/contract.md：B=FAIL（PI_HUB_UPLOAD_DIR） C=FAIL（20+ 裸子路径）
== 合计：PASS=4 FAIL=4；机检抓到的缺口：A=2 B=1 C=4
exit=1
```

## 5. 覆盖：23 条里机检抓到几条、抓不到的是哪些

按 `GATE-V2-GAPS.md` 的 23 条逐条对照（"抓到" = 该条会在本门禁的 FAIL 输出里以**同类问题**出现）：

| 类 | 抓到 | 条号 | 说明 |
|---|---|---|---|
| A（6） | 2 | **A1**（wechat SKILL 无前置，HEAD 复跑红）、**A6**（schedules 只讲 systemd/`mailbox-send`，无前置，HEAD 复跑红） | A2 悬空 `mcp.json`、A3 缺本包安装+systemd-only、A4 `grow_loop` 不存在、A5「只在检出态成立」都需要语义/存在性判断，机检抓不到 |
| B（7） | 0 | — | B1–B7 全是「文档写的默认值/读数/版本 ≠ `src` 真值」。弱判据只能查「有没有写默认值」，查不出「写得对不对」；这轮另有 1 条不在 23 内的弱判据命中（见下） |
| C（6） | 5 | **C1/C2**（wechat SKILL 裸 `outbox/`、`inbox-queue-read/`，当前仍红）、**C4**（`~/.pi/agent/bin/`，HEAD 复跑红、D2 已修）、**C5**（裸 `session-<pid>.json`，当前仍红）、**C6**（`contract.md` 20+ 裸子路径，当前仍红） | C3（`$PI_CODING_AGENT_DIR/...` 没给默认值）——变量名本身在别的 README 里有默认值，弱判据放行，需要「锚点变量必须带默认值」的更强规则 |
| E（4） | 0 | — | E1–E4 全是两份文档互相矛盾（SKILL↔README、zh↔en），要跨文件语义比对，不在 A/B/C 里 |
| **合计** | **7 / 23** | A1 A6 C1 C2 C4 C5 C6 | 当前工作树（D1/D2 已修）复跑只剩 C1 C2 C5 C6 四条 |

额外命中（不在 23 条内）：`contract.md` 的 `PI_HUB_UPLOAD_DIR` —— 契约里只有「未设 ⇒ 双根」的行为描述，
没有任何地方给它默认值（表格首格/含「默认」的行都没有）。按本任务的弱判据字面成立，属于轻度文档缺口。

**抓不到的共同原因**：机检只做「形状」判断（有没有声明段、有没有默认值、路径有没有锚点），
而 B/E 判据的本质是「两个真源对不对得上」（文档 ↔ `src` / 文档 ↔ 文档），需要读代码或跨文件 diff，
不是本 lane 的 grep 能覆盖的；A3/A4/A5 则要判断「引用对象是否存在 / 平台假设是否写了退化」。
这些在脚本输出脚注里固定声明为人工判据，不冒充 PASS。

## 6. 用法 / 残余

```
bash .pi/plans/2026-12-12-closeout3/gate-docs.sh --list          # 清单（8 个）
bash .pi/plans/2026-12-12-closeout3/gate-docs.sh                 # A/B/C（当前 exit 1）
bash .pi/plans/2026-12-12-closeout3/gate-docs.sh --root <夹具根>  # 夹具/基线复跑
bash .pi/plans/2026-12-12-closeout3/docs-manifest.sh             # 只生成清单
```

残余：

1. 清单口径排除 `CHANGELOG.md`（有意，与 C2 §4.2 一致）；若将来要求把 CHANGELOG 纳入，改 `manifest_rows` 的一处 `case` 即可。
2. B 只到弱判据；深判（与 `src` 一致）仍需人工，且本轮 `PI_*` 默认值表的真源是各包 README，不是代码。
3. A 的信号是命令/宿主文件白名单（`systemctl|journalctl|systemd-run|loginctl|mcp.json|@earendil-works/|外部 mailbox-send`），
   新增外部命令不会自动进名单，需要同步；这是有意的低误报取舍。
4. C 的子目录名单也是白名单；`contract.md` 的 §4 历史段与 §6 日志字段表里的裸文件名不会误报（只查子目录与 `session-<pid>.json`），
   但 `delivered-ids.json` 这类单个裸文件名仍可能漏。
5. 本 lane 未 commit（父会话统一提交）。
