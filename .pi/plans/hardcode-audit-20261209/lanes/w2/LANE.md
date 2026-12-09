# LANE w2 — 门禁 / 脚本可移植性（wave B 实施回执）

- lane：w2（实施），上级：`.pi/plans/hardcode-audit-20261209/PLAN.md` 的 L0 裁定表（A2-01/02/03/05/06/07/08/10/12/13/14）
- 输入：`lanes/A2/FINDINGS.md`（14 条，带实测读数）
- 纪律：外部命令一律 `timeout -k`；只改边界内文件；未 commit

---

## 一、结论一页

| A2 条目 | 状态 | 落点 |
|---|---|---|
| A2-10 `bin/pi-plugins` 的 ROOT/slug | 改完，实测通过 | `bin/pi-plugins:29-45`（ROOT 由 `__file__` 推导、`AGENT_DIR` 尊重 `PI_CODING_AGENT_DIR`、`session_slug()` 取代 `--home-xuqianhui-pi-plugins--`） |
| A2-05 monorepo `B:registry` | 改完，假红转 SKIP | `.pi/plans/monorepo-20261206/gate.sh:143-165` |
| A2-06 hub lane | 改完 | `.pi/plans/plugin-audit-20261208/gate.sh:33-34`（`PI_HUB_DIR` 优先）、`:150-157`（无 `$HUB` 统一一条 SKIP） |
| A2-07 三处硬默认 | 改完 | `mailbox-attach-refs/gate.sh:4-9`、`attach-file-forward/gate.sh:4-7`、`plugin-native-remediation-20261206/gate.sh:8-14` |
| A2-08 `hasgrep_code` | 改完 | `scripts/gate-lib.sh:62-73`；6 门 12 条判据换过去（清单见 §四） |
| A2-12 日志名 | 改完（只 gate-lib） | `scripts/gate-lib.sh:14-15,23` + 各 helper |
| A2-13 两条过期判据 | 改完，`--lane all --fast` 由红转绿 | `.pi/plans/plugin-cooperation-p2-20261209/gate.sh:24-36` |
| A2-14 8 个取证/复现脚本 | 改完，无家目录字面量 | §五 |
| A2-01/02/03（门侧） | 改完，2 条假绿转 SKIP | `.pi/plans/plugin-audit-round7-20261209/gate.sh:163-170,178-187` |

**净效果**：修掉 4 条假绿（2 条 PASS-冒充-SKIP、1 条条件性空过、1 条注释可满足）+ 3 条假红（`B:registry` 传染链、hub lane、三条历史门的本机默认值）。

---

## 二、改了哪些门（逐条）

### 1. `bin/pi-plugins`（A2-10）
- `ROOT = dirname(dirname(realpath(__file__)))`（本文件在 `bin/` 下）；`REGISTRY`/`SESSIONS` 相对 ROOT。
- `AGENT_DIR = PI_CODING_AGENT_DIR or ~/.pi/agent`；`SETTINGS`/`sessions` 目录都走它（原来写死 `HOME/.pi/agent`）。
- `:391` 的 `--home-xuqianhui-pi-plugins--` 换成 `session_slug(ROOT)`。规则不是猜的：宿主
  `dist/core/session-manager.js:296` 是 `"--" + cwd.replace(/^[/\\]/,"").replace(/[/\\:]/g,"-") + "--"`；
  用现有目录名反验同式（`.pi` 的点保留、`/` 变 `-`）：

```
$ ls ~/.pi/agent/sessions | grep -x -- '--home-xuqianhui-pi-plugins--'   → 命中
$ python3 … session_slug('/home/xuqianhui/pi-plugins')                  → --home-xuqianhui-pi-plugins--   （与目录名逐字相等）
```
- 仓库不在 `~/pi-plugins` 也能用（把 `bin/pi-plugins` + `registry.tsv` 拷到 `/tmp/fakeco`）：

```
$ /tmp/fakeco/bin/pi-plugins list | tail -1   → 统一入口: /tmp/fakeco        rc=0
$ /tmp/fakeco/bin/pi-plugins path pi-mailbox  → …/pi-mailbox（走 /tmp/fakeco/registry.tsv）
$ bin/pi-plugins check                        → 无漂移  rc=0；path/list/doctor 子命令均正常
```

### 2. monorepo `B:registry`（A2-05）
新增两道判据，全部是**诚实三态**（`0 → PASS`、`77 → SKIP`、CLI 指向别处 → SKIP、其余 → FAIL）：
- CLI 的 `readlink -f` 或它所在的 `bin/` 上一级 ≠ 本 checkout ⇒ `SKIP pi-plugins CLI 指向别处（…）`；
- 有 CLI 且是本 checkout，但输出里有 `FileNotFoundError`/`No such file` ⇒ SKIP；`rc=77`（build.py 本机外 SKIP）⇒ SKIP。
- 其余失败仍判红（实测：并发 lane 造成 `drift README.md` 时本条照旧 **FAIL**，没有把真红洗成 SKIP）。

### 3. `plugin-audit-20261208`（A2-06 + A2-01/02/03）
- `HUB="${PI_HUB_DIR:-$HOME/pi-hub-suite/pi-hub}"`（外部项目定位，允许；不存在一律 SKIP）。
- `lane_hub` 开头 `[ -d "$HUB" ] || { skip "A:hub:*" …; return; }` —— 不存在的路径不再交给 `hasgrep`/`node -e`（原来给两条 FAIL 加一段 ENOENT 栈）。
- `lane_docs`：`build.py --check` 的 `rc=77` → SKIP（原来 `chk` 把 77 记 FAIL = 假红）；`docs-health` 缺工具 → SKIP（原来 `~/.pi/agent/bin/docs-health` 直接 `chk`，本机外必红）。

### 4. 三条历史门（A2-07）
- `mailbox-attach-refs`：`ROOT` 自推 + `PM="${PM:-$ROOT/pi-mailbox}"`；缺目标 `exit 77` + `GATE: SKIP`。
- `attach-file-forward`：`HUB="${HUB:-${PI_HUB_DIR:-$HOME/pi-hub-suite/pi-hub}}"`；缺目标 `exit 77`。
- `plugin-native-remediation`：`PLUGINS` 自推；`HOME_DIR="${HOME:?…}"`（删掉 `:-/home/xuqianhui` 死默认值）；
  `AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME_DIR/.pi/agent}"`，`SKILLS`/`SKILLS-INDEX`/`settings.json`/`npm` 全走它；
  新增 `need()`：缺 skills/agent 目录/registry/已装 bundle ⇒ 记 SKIP 并退出该 lane（原来 `[ -f X ] || fail`）。

### 5. `plugin-audit-round7`（A2-01/02/03 门侧）
- `A:w6 docs-health`：`chk … "[ ! -x … ] && exit 0; …"` ⇒ 拆成 `if [ ! -x "$docs_health" ]; then skip …`（工具缺失不再记 PASS）。
- `A:w6 generation`：`chk … "case … SKIP*) exit 0"` ⇒ `case rc in 0→ok / 77→skip / *→bad`。
- 新增 `AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"`（docs-health 路径不再写死 `$HOME`）。

### 6. `plugin-cooperation-p2`（A2-13）
两条判据所指数值已随「pending 兜底挂点」从 `settle.ts` 搬到 `runtime.ts`，实测原判据恒红：

| 门 | 原判据 | 现状 | 新判据 |
|---|---|---|---|
| `A:w1 pending 有超时 env` | `hasgrep PI_AUTO_HANDOFF_PENDING_MS pi-auto/src/units/session/settle.ts` | 符号在 `runtime.ts:61`（`pendingTimeoutMs()` 里真读） | `hasgrep_code … runtime.ts` |
| `A:w1 pending 超时后重新武装` | `awk '/handoff-pending-lost/,/^\t\t}/' settle.ts` | `audit({kind:"handoff-pending-lost"})` 在 `runtime.ts:233`，之后两行才 `if (keepAlive) rt.armIdle(...)` | `grep -A6 'handoff-pending-lost' runtime.ts \| grep -q armIdle` |

判别力已验（§六 K2）；**没有删判据**（行为仍在，只是换了文件与段落形态）。

---

## 三、`hasgrep_code`（A2-08）

`scripts/gate-lib.sh` 新增 `hasgrep_code <id> <ERE> <路径...>`：命中行里**行首注释**（`#` / `//` / `*` / `<!--`）不算数，
过滤正则同时兼容「grep 带文件名前缀」与「单文件无前缀」两种输出：
`^([^:]*:)?[0-9]+:[[:space:]]*(#|//|\*|<!--)|^[[:space:]]*(#|//|\*|<!--)`。

选用规则（写进 lib 注释）：判据说的是「**代码**里有这个符号」才用它；判据本来就是「文档/README 里写了」的仍用 `hasgrep`。
只换「命中里注释 ≥ 代码」确实有风险的那些（脚本先统计 hits/code 再人工复核）：

| 文件:行 | 判据 | 命中/代码 |
|---|---|---|
| `plugin-cooperation-fix-20261209/gate.sh:50` | `A:w2 env 可覆盖` | **1/0（唯一命中就是注释）** → 同时把路径从 `extensions/*.ts` 改到真源 `src/wait.ts`（`WAIT_MS_ENV`） |
| `plugin-audit-20261208/gate.sh:75` | `A:undo 用 navigateTree` | 5/1 |
| `plugin-audit-20261208/gate.sh:206` | `A:mcp web-search 用共享骨架` | 3/1 |
| `plugin-audit-20261208/gate.sh:245` | `A:auto 回归用例存在` | 2/1 |
| `plugin-audit-20261208/gate.sh:157` | `A:hub 用 pi-session-integrity/core` | 首条命中是注释（代码 2 条） |
| `plugin-audit-round7/gate.sh:43,71,83,137` | timers `.bad` / C25 / last-handoff 写侧 / notifications-cancelled | 2/1、7/2、7/1、3/1 |
| `plugin-cooperation-p2/gate.sh:33,59,60,66,26` | timers 坏件 / 两个 env 名单 / fork 等待 / pending env | 2/1、2/1、2/1、2/1、搬迁后 3/1 |

A2 原报告的「93 条里只有 1 条纯注释命中」结论不变（我用正确的前缀过滤重跑了一遍：确实只有 fix:50 是 0 代码命中）。

---

## 四、`|| exit 0` / `|| true` 复查清单（A2-01/02/03 门侧要求）

| 位置 | 形态 | 处置 |
|---|---|---|
| `plugin-audit-round7/gate.sh:172` | `chk "…" "[ ! -x X ] && exit 0; …"` | **改**：显式 `skip`（工具缺失原被记 PASS） |
| `plugin-audit-round7/gate.sh:163` | `chk "…" "case … SKIP*) exit 0"` | **改**：显式 `skip`（rc=77 原被记 PASS） |
| `plugin-audit-20261208/gate.sh:248` | `chk "A:registry 与目录一致" "…build.py --check"` | **改**：rc=77 → `skip`（原来记 FAIL 假红） |
| `plugin-audit-20261208/gate.sh:249` | `chk "A:docs-health 0 FAIL" "~/.pi/agent/bin/docs-health …"` | **改**：缺工具 → `skip`；路径走 `$AGENT_DIR` |
| `monorepo-20261206/gate.sh:88,100,118` | `|| true` | **不动**：纯计数（`wc -l`、`grep -c`）与「有无登记」取值，不构成三态分支 |
| `plugin-native-remediation/gate.sh:103,144` | `|| true` | **不动**：同上（计数/`head` 管道兜底） |
| 其余 `-h|--help) … exit 0` | 参数分支 | 不动 |

---

## 五、A2-14：8 个取证/复现脚本

全部去掉家目录/版本号字面量（`grep -rn /home/xuqianhui .pi/plans --include='*.mjs'` 现在 **0 命中**）：

| 文件 | 改法 |
|---|---|
| `plugin-audit-round7…/lanes/A1/repro/{boot-stale,q1-abort-no-arm,q1-stale-pending-timer,q2-mergebatch}.mjs` | 静态 import 改相对 `../../../../../../pi-auto/…`（6 级 = repro→A1→lanes→batch→plans→.pi→仓根） |
| `…/repro/q5-timers-bad.mjs` | 动态 `await import("../../../../../../pi-auto/src/units/timer/store.ts")` |
| `plugin-cooperation-fix-20261209/repro-bg-lost.mjs` | 动态 import 改 `../../../pi-auto/test/helpers.mjs` |
| `session-owner-follower-20261207/evidence/{attach-writes,probe-multiwriter}.mjs` | `SessionManager` 由 `PI_CODING_AGENT_DIR \|\| ~/.pi/agent` + `install/current-version` **动态解析**；缺文件抛清楚错误（`读不到 …/current-version：设 PI_CODING_AGENT_DIR 指向 pi 的 agent 目录`） |

顺带把「用法（在 pi-auto/ 下）」改「用法（任意目录）」（相对 import 后 cwd 无关）。自测：

```
$ node --check <8 个文件>                                    → 全部 ok
$ cd /tmp && node <repo>/…/repro/q2-mergebatch.mjs            → 正常输出（cwd 无关）
$ PI_AUTO_AGENT_STATE=/tmp/piauto-w2 node …/q5-timers-bad.mjs  → 正常输出
$ PI_CODING_AGENT_DIR=/tmp/nope node …/evidence/probe-multiwriter.mjs → Error: 读不到 /tmp/nope/install/current-version：…
```

---

## 六、验收数字（命令 + 读数）

**A. 陌生 HOME（要求：只许 pass/skip）**

```
$ FAKE=$(mktemp -d); HOME=$FAKE MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh --fast
SUMMARY pass=7 fail=0 skip=6 fast=1          rc=0          ← 修前：FAIL B:registry FileNotFoundError（rc=1）
   （不加 MONOREPO_ALLOW_DIRTY=1 时唯一 FAIL 是 D:clean「未提交 …」= 本批改动未 commit，与本条无关）

$ FAKE=$(mktemp -d); HOME=$FAKE bash .pi/plans/plugin-audit-round7-20261209/gate.sh --lane all --fast
SUMMARY pass=70 fail=0 skip=15 fast=1 lane=all             ← 修前 pass=72/fail=0/skip=13（两条「诚实 SKIP」被记成 PASS）
   （写稿时复跑：pass=69 fail=1 skip=15 —— 唯一红是 `A:w6 快照仓 pkgjson 基线同步 web-search 的 files`，
    由 w3 中间态的 `web-search/package.json` 引起，与 HOME/本 lane 无关，见 §八.1）
SKIP A:w6 docs-health 0 FAIL        无 …/.pi/agent/bin/docs-health（本机外）     ← 修前是 PASS
SKIP A:w6 generation                SKIP 读不到 ~/.pi/agent/settings.json（本机外 checkout）…  ← 修前是 PASS

$ FAKE=$(mktemp -d); HOME=$FAKE PI_HUB_DIR=$FAKE/nope bash .pi/plans/plugin-audit-20261208/gate.sh --lane hub --fast
SUMMARY pass=0 fail=0 skip=1 fast=1 lane=hub               rc=77（只有 SKIP）  ← 修前：pass=2 fail=2 skip=1（2 FAIL + ENOENT 栈）
```

**B. 本机正常环境（要求：四条门全绿；数值取自并发 lane 未落盘的干净窗口，见 §八.1）**

```
$ MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh --fast
SUMMARY pass=25 fail=0 skip=6 fast=1        B:registry → PASS（与 CLI 同 checkout）

$ bash .pi/plans/plugin-audit-20261208/gate.sh --lane gates --fast
SUMMARY pass=7 fail=0 skip=1 fast=1 lane=gates              ← 修前（陌生 HOME 下）pass=6 fail=1（A:mono:fast 传染）

$ bash .pi/plans/plugin-audit-round7-20261209/gate.sh --lane all --fast
SUMMARY pass=72 fail=0 skip=13 fast=1 lane=all              ← 与修前同数；docs-health 在本机仍 PASS（工具在）

$ bash .pi/plans/plugin-cooperation-p2-20261209/gate.sh --lane all --fast
SUMMARY pass=31 fail=0 skip=6 fast=1 lane=all   rc=0        ← 修前 pass=29 fail=2 skip=6 rc=1（A2-13 两条恒红）
```

**C. 顺带（A2-07 的宽口径判据不再被本 lane 触发）**

```
$ bash .pi/plans/hardcode-audit-20261209/gate.sh --lane all --fast
PASS A:gate-no-host-literal   计划门无 /home/<user> 字面量   ← 修前 FAIL（唯一命中 mailbox-attach-refs:4）
（同次运行 A:scan 为 FAIL block=6 —— w1 正在改 prepublish-scan 规则，与本 lane 无关）

$ cd /tmp && bash /home/xuqianhui/pi-plugins/.pi/plans/mailbox-attach-refs/gate.sh   → GATE: PASS rc=0（自推 PM 生效）
$ bash .pi/plans/attach-file-forward/gate.sh            → GATE: PASS rc=0（本机有 hub）
$ FAKE=$(mktemp -d); HOME=$FAKE bash .pi/plans/attach-file-forward/gate.sh → GATE: SKIP … rc=77
$ FAKE=$(mktemp -d); HOME=$FAKE PI_HUB_DIR=/home/xuqianhui/pi-hub-suite/pi-hub bash …/attach-file-forward/gate.sh → PASS（env 覆盖生效）
$ FAKE=$(mktemp -d); HOME=$FAKE bash .pi/plans/plugin-native-remediation-20261206/gate.sh --lane all
  == 汇总：PASS 5 / FAIL 0 / SKIP 9 ==   rc=77             ← 修前：若干 FAIL（读本机 skills/settings/lock 目录）
$ TMPDIR=/tmp/w2tmpdir bash .pi/plans/plugin-cooperation-fix-20261209/gate.sh --lane w2 --fast
  → 日志落在 /tmp/w2tmpdir/pcfix-<pid>-chk.out、…-grep.out（TMPDIR + $$ 生效）
```

---

## 七、阴性控制（改坏 ⇒ 红 ⇒ 还原 ⇒ 绿）

**K1 — `A:w6 docs-health`（round7）**：用 `PI_CODING_AGENT_DIR` 指向沙箱，`bin/docs-health` 分别伪造

```
改坏（工具输出 "1 FAIL"）: FAIL A:w6 docs-health 0 FAIL   docs-health: 1 FAIL / 0 WARN
还原（工具输出 "0 FAIL"）: PASS A:w6 docs-health 0 FAIL   docs-health: 0 FAIL / 0 WARN
缺工具（目录里没有）      : SKIP A:w6 docs-health 0 FAIL   无 …/bin/docs-health（本机外）
```

**K2 — `A:w1 pending 超时后重新武装`（p2，A2-13）**：把 `runtime.ts` 拷到 /tmp、删掉 `if (keepAlive) rt.armIdle(…)` 那一行后
用同一条命令复跑（不动仓库源码）：

```
改坏（副本删 armIdle 行）: grep -A6 'handoff-pending-lost' …/rt.ts | grep -q armIdle   → rc=1（红）
还原（真实文件）        : 同一命令 → rc=0（绿）
```

**K3 — `B:registry` 的两条支路（monorepo）**：

```
指向别处（把 bin/pi-plugins + registry.tsv 拷到 /tmp/…/repo 并放到 PATH 最前）:
  SKIP B:registry   pi-plugins CLI 指向别处（/tmp/…/repo/bin/pi-plugins → /tmp/…/repo，本 checkout …/pi-plugins）
还原（本 checkout 的 CLI）: PASS B:registry  registry/README 无漂移
真红不被洗白（并发 lane 造成生成物漂移时）: FAIL B:registry  drift README.md
```

**K4 — `hasgrep_code` 原语**（证明它不只看「有没有字样」）：

```
$ hasgrep_code comment-only 'FOO_BAR' /tmp/x/only-comment.ts  → FAIL 只有注释命中 /FOO_BAR/（代码里没有）
$ hasgrep_code in-code      'FOO_BAR' /tmp/x/in-code.ts       → PASS 1:const FOO_BAR = 1;
```

---

## 八、残留风险 / 需 L0 裁定

1. **并发污染（不是本 lane 的缺陷，但影响复跑读数）**：本文件 §六B 的绿读数取自 w3/w4 尚未落盘的窗口；之后同一批命令会红在
   `A:blob:{context-meter,pi-file-write-guard,pi-mailbox,web-search}`（各包 `package.json` 已改、`pkgjson-expected/` 未同步）、
   `B:registry`/`A:w6 generation`/`A:w4 生成物无漂移`（`drift README.md`）、`A:w6 快照仓 pkgjson 基线同步 web-search 的 files`
   —— 全部来自 `context-meter/ web-search/ pi-mailbox/ pi-file-write-guard/ *.md` 等其他 lane 的文件（`git status` 可见），
   与 w2 改的 18 个文件无交集。建议 L0 在 wave B 收口时统一刷 `pkgjson-expected/` 与生成物。

   归因复现（w2 改的文件与这些红判据的输入无交集）：

   ```
   $ git status --porcelain | grep -vE ' (\.pi/plans/.*/gate\.sh|\.pi/plans/.*\.mjs|bin/pi-plugins|scripts/gate-lib\.sh)$'
     M context-meter/package.json  M mcp-stdio-server/package.json  M pi-file-write-guard/package.json
     M pi-mailbox/package.json     M web-search/package.json        M README.md …        ← 全在 w2 边界外
   $ node -e 'const e=require("./.pi/plans/monorepo-20261206/pkgjson-expected/web-search.json"),p=require("./web-search/package.json");
             console.log(JSON.stringify(e.files));console.log(JSON.stringify(p.files))'
     ["index.ts",…,"CHANGELOG.md"]   vs   ["index.ts",…,"docs",…,"LICENSE"]      ← w3 在中间态
   ```

   附带经验：把 HEAD + 本 lane 补丁 apply 到 `git worktree` 再做一次「干净读数」**不成立** ——
   工作树没有 `node_modules`（`C2/C5/C6` contract 项 import `pi-plugin-kit` 失败）且 `build.py` 的 README 里写的是
   `${ROOT}/registry.tsv` 绝对路径（换目录必然“漂移”），所以那组红不是本 lane 的回归（已清理 worktree，未留痕迹）。
2. **`B:registry` 的 `FileNotFoundError` 支路未端到端打中**：主判据（CLI 指向别处）已用假 checkout 实测（K3）；FileNotFoundError
   是给「旧版 CLI / 非 `bin/` 形态安装」兜底的第二道，构造它需要伪造一个 `readlink -f` 相等但行为错的 CLI，本机做不到。
3. **门内自设的日志名未加 `$$`**：A2-12 只授权 gate-lib（`check-release-face.sh` 归 w1），所以
   `monorepo/plugin-audit-*/plugin-cooperation-*/native-remediation` 里自设的 `GATE_LOG=/tmp/<prefix>-x.log` 仍是固定名。
   同一门**并发跑两份**仍会互相覆盖（不同门之间前缀不同，不受影响）。同一处 `$$` 化要不要一起做，请 L0 裁。
4. **`plugin-native-remediation` 的 `retired=(../../pi-plugins/…)` 相对路径**（`:196`）保留原样：它相对的是设置 `packages` 条目口径，
   不是本机绝对路径；改成自推会改变判据含义。
5. **`hasgrep_code` 的注释识别**是行首启发式：`/* … */` 块里**不以 `*` 开头**的续行、以及行尾 `// 注释` 里的命中仍算代码。
   对现有 12 条判据够用（它们都是「整行注释」形态），但不要把它当解析器。
6. **A2-04（`check-release-face.sh` 的 FOREIGN 判据）与 A2-09/01-03 的本批门**不在本 lane 边界（w1/L0），未动。
