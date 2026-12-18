# A2 审计报告 — 门禁 / 脚本 / CI 面（第 8 轮，硬编码查漏补缺）

- lane：A2（只读）
- 范围：`scripts/*`（check-release-face.sh / export-public-snapshot.sh / gate-lib.sh / prepublish-scan.mjs / npm-retire-deps-chain.sh）、`bin/pi-plugins`、`build.py`、`.github/workflows/ci.yml`、`.pi/plans/*/gate.sh`（实测 20 个，PLAN 说 19 —— 见 NOT-A-FINDING N-09）
- 口径：`.pi/plans/hardcode-audit-20261209/PLAN.md` 的 H1–H5；重点 H5（门禁在陌生机器上的 假红 / 假绿 / 挂死）
- 纪律：全程只读仓库；写操作只落在 `/tmp`（`mktemp -d`）与本文件

---

## 一、数字一页

| 维度 | 计数 | 备注 |
|---|---|---|
| 发现总数 | **14** | 表见第二节 |
| P1（假绿 / 判据被写死 / 门在撒谎） | **5** | A2-01, A2-02, A2-03, A2-07, A2-10 |
| P2（假红 / 可移植性缺陷 / 判据脆弱） | **6** | A2-04, A2-05, A2-06, A2-08, A2-09, A2-11 |
| P3（健壮性 / 陈旧判据 / 洁癖） | **3** | A2-12, A2-13, A2-14 |
| 按 H 类 | H5 = **8**（01,02,03,04,05,06,09,12）· H1 = **4**（07,10,11,14）· H2 = **2**（10 的 slug、11 的 `xuqianhui1001`）· H3 = **0** · H4 = **1**（07 的 `pi-hub-suite`） | H3 在本 lane 面内确实干净 |

**最该修的三条**

1. **A2-01 + A2-02：两条真·假绿。** 本批门自己的 `A:no-home-literal` / `A:no-lan-ip` 在目标目录不存在时静默 `continue`，无 skip 计数 ⇒ 陌生 checkout（或打包后只剩 dist）里「12 包无家目录字面量」永远 PASS，而一个文件都没扫。同理 `plugin-audit-round7` 的 `A:w6 docs-health` 用 `[ ! -x … ] && exit 0` 把「工具不存在」记成 **PASS** 而不是 SKIP —— 实测在空 HOME 下它确实打印 PASS。
2. **A2-07 + A2-10：本机路径被写死成判据的唯一默认。** `.pi/plans/mailbox-attach-refs/gate.sh:4` 与 `.pi/plans/attach-file-forward/gate.sh:4`、`.pi/plans/plugin-native-remediation-20261206/gate.sh:8` 三处硬默认；且本批门自己的检测正则只有 `/home/<u>/pi-plugins`，**漏掉** `pi-hub-suite` 与裸用户名默认值（实测宽正则 3 命中 vs 窄正则 1 命中）。`bin/pi-plugins:30` 更狠：`ROOT = ~/pi-plugins` 写死，导致 monorepo 门 `B:registry` 在任何「CLI 已装但 checkout 不在 `~/pi-plugins`」的机器上抛 `FileNotFoundError` → 假红，并顺着 `A:mono:fast` 传染给 CI 那条 lane 门。
3. **A2-03：阴性控制永远是 SKIP。** `scripts/prepublish-scan.mjs --self-test` 不存在（实测 rc=2「未知参数」），而门把**任何**非零都映射成 `skip "尚未提供 --self-test"` ⇒ 即使自测崩溃也只会显示 SKIP，`S:*` 在 PLAN 里那条验收当前是空的。

**哪条门是假绿**：`.pi/plans/plugin-audit-round7-20261209/gate.sh` 的 `A:w6 docs-health 0 FAIL（无该工具的环境诚实 SKIP）` —— id 里写着「诚实 SKIP」，实际走的是 `exit 0`，被 `chk` 记成 **PASS**（实测输出 `PASS A:w6 docs-health …`）。本批自己的 `A:no-home-literal` / `A:no-lan-ip` 是「条件性假绿」（目标目录缺失即空过）。

**挂死风险**：本 lane 未发现。所有外部命令都经 `run_boxed`（`timeout -k`）或 `chk` 内部自带 `timeout`；实测各门均在秒级返回，无挂死。

---

## 二、逐条表

| id | 严重度 | 类别 | 文件:行 | 现状 | 建议 | 影响面 |
|---|---|---|---|---|---|---|
| A2-01 | P1 | H5 假绿 | `.pi/plans/hardcode-audit-20261209/gate.sh:48-49`、`:61-63` | `literal_hits()` 里 `[ -d "$d" ] || continue`，12 个包目录全缺时返回空串 ⇒ `ok "A:no-home-literal"`；`lan_hits` 用 `git ls-files \| xargs grep`，非 git 目录下 `git ls-files` 失败、`xargs` 空输入 ⇒ 无输出 ⇒ `ok "A:no-lan-ip"`。**实测复刻脚本在空目录里两条都判 PASS** | `[ -d "$d" ] \|\| { skip "A:no-home-literal" "缺包目录 $d"; continue; }` 并加「扫描计数 ≥ N 才算 PASS」的读数（如 `scanned=$(…)`），目录数为 0 时判 `bad` | 本批门自身；公开快照/半 checkout 下会假装扫过 |
| A2-02 | P1 | H5 假绿（PASS 冒充 SKIP） | `.pi/plans/plugin-audit-round7-20261209/gate.sh:172-173` | `chk "A:w6 docs-health 0 FAIL（无该工具的环境诚实 SKIP）" "[ ! -x \"\$HOME/.pi/agent/bin/docs-health\" ] && exit 0; … \| grep -q '0 FAIL'"` —— 工具不存在时命令 rc=0，`chk` 记 **PASS**。实测空 HOME 下输出正是 `PASS A:w6 docs-health` | 拆成两条：`[ -x … ] \|\| skip …`（用 `skip`/`ok` 直接判，不要塞进 `chk`）；或在 `chk` 里加「rc=77 记 SKIP」的通道 | 第 7 轮门 + CI（CI 里把这条 step 当 `--lane all --fast` 的一部分跑） |
| A2-03 | P1 | H5 假绿（fail-open SKIP） | `.pi/plans/hardcode-audit-20261209/gate.sh:100-106`；`scripts/prepublish-scan.mjs`（无 `--self-test`） | 门调 `node scripts/prepublish-scan.mjs --self-test`；脚本不认这个参数（实测 `rc=2 未知参数: --self-test`）。门的 `else` 分支写 `skip "S:scanner-self-test" "尚未提供 --self-test（A4 缺口）"` ⇒ **任何**失败（含崩溃、规则回归）都显示为 SKIP | 分三态：rc=2/未知参数 ⇒ `bad`（能力缺失，本批必须落地）；rc≠0 且非 2 ⇒ `bad`；只有显式 `exit 77` 才 `skip` | 本批 S 段验收（PLAN「`S:*` 阴性控制」目前为 0 条） |
| A2-04 | P2 | H5 假红 | `scripts/check-release-face.sh:59-62` | `FOREIGN=0; [ -f "$HOME/.pi/agent/settings.json" ] \|｜ FOREIGN=1` —— 用「本机是否装了 pi」当「是否本机 checkout」的代理。**实测**：`HOME=<空>` ⇒ rc=0（12 pass / 4 skip）；`HOME=<空但含 {"packages":[]} settings.json>` ⇒ rc=1（`FAIL A:legacy:*` ×3）。即：任何装了 pi 但把仓库放在别处的新机器 = 假红 | 判据换成「registry 第 3 列的家目录路径是否指向本 checkout」：`FOREIGN=0` 仅当 `readlink -f "$HOME/pi-plugins"` 等于 `$ROOT`（或 `$ROOT/.git` 与 `git rev-parse --show-toplevel` 相等）；另给显式 `--foreign` / `PI_RELEASE_FACE_MACHINE=1` 逃生口 | `check-release-face.sh` 全部 legacy/systemd 向量；CI 里靠「无 settings.json」侥幸为绿 |
| A2-05 | P2 | H5 假红（传染） | `.pi/plans/monorepo-20261206/gate.sh:143-146` + `bin/pi-plugins:30` | `B:registry` 只在 `command -v pi-plugins` 缺失时 SKIP；CLI 存在但 `ROOT=$HOME/pi-plugins` 指向别处时 ⇒ `FAIL B:registry ~~~~^^^ FileNotFoundError: …/tmp.XXX/pi-plugins/registry.tsv`（实测 rc=1）。该 FAIL 又让 `plugin-audit-20261208 --lane gates --fast`（**CI 实际跑的那条**）的 `A:mono:fast` 判红（实测 rc=1） | `bin/pi-plugins`：`ROOT = dirname(dirname(realpath(__file__)))`（脚本在 `bin/` 下，仓根可自推）；门侧：CLI 报 `FileNotFoundError`/rc 特定值时判 `skip "B:registry" "pi-plugins CLI 指向别处 checkout"` | monorepo 门 + plugin-audit-20261208 门 + CI |
| A2-06 | P2 | H4/H5 假红 | `.pi/plans/plugin-audit-20261208/gate.sh:33,152-155` | `HUB="$HOME/pi-hub-suite/pi-hub"`，随后 `hasgrep … "$HUB/src/session-owner.mjs"` / `notgrep …` / `node -e "require('$HUB/package.json')"`。实测空 HOME：`--lane hub --fast` ⇒ rc=1，2 FAIL（含一段 Node ENOENT 栈） | `lane_hub` 开头统一 `[ -d "$HUB" ] \|\| { skip "A:hub:*" "无 $HUB（本机外）"; return; }`；`hasgrep/notgrep` 对不存在的路径应判 SKIP 而不是 FAIL | 该门 `--lane all`（CI 只跑 `gates` 所以暂时绿） |
| A2-07 | P1 | H1/H4/H5 硬默认值 | `.pi/plans/mailbox-attach-refs/gate.sh:4`；`.pi/plans/attach-file-forward/gate.sh:4`；`.pi/plans/plugin-native-remediation-20261206/gate.sh:8` | 三条门把本机绝对路径写成唯一默认：`PM="${PM:-/home/xuqianhui/pi-plugins/pi-mailbox}"`、`HUB="${HUB:-/home/xuqianhui/pi-hub-suite/pi-hub}"`、`HOME_DIR="${HOME:-/home/xuqianhui}"`（`${HOME:-}` 里 HOME 永远存在，`/home/xuqianhui` 是死代码+烟雾弹）。实测：本批门 `A:gate-no-host-literal` **当前 rc=1**，唯一命中就是 mailbox-attach-refs:4。且该检测正则只认 `/home/<u>/pi-plugins`，**漏掉**另两条 | 三条都改成「默认从自身位置推导」：`PM="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)/pi-mailbox"`；`HUB` 用 `PI_HUB_DIR` 且缺失即 `skip`；`HOME_DIR` 直接删掉默认值（`${HOME:?}`）。检测正则放宽到 `/home/[A-Za-z0-9._-]+` 并保留 fixture 白名单 | 三条历史门的可复现性；本批门当前红 |
| A2-08 | P2 | H5 判据脆弱（同 A:w1 型） | `.pi/plans/plugin-cooperation-fix-20261209/gate.sh:50` | `hasgrep "A:w2 env 可覆盖" 'PI_AGENT_HANDOFF_WAIT_MS' pi-agent-handoff/extensions/pi-agent-handoff.ts` —— 该文件里唯一命中是 **292 行的注释**（真正的 env 读取在 `src/wait.ts:16` 的 `WAIT_MS_ENV`）。即判据可由「写一句注释」满足。第 7 轮 w1 已登记同型；我扫了全部 20 个门里 93 条 `hasgrep/notgrep`，**当前只有这 1 条是纯注释命中**（其余命中都在真代码里，属"侥幸安全"） | 给 `gate-lib.sh` 加 `hasgrep_code`（`grep -rnE … \| grep -vE ':[[:space:]]*(\*|//|#)'` 后非空才算中），第 7 轮 w1 + 这条一起换过去 | 20 个门共 93 条 hasgrep 的判据强度 |
| A2-09 | P2 | H5 导出脆弱 | `scripts/export-public-snapshot.sh:43-66` | 「去掉内部计划 step」靠 3 个字面量：注释 `# 第 6 轮审计门的 A 段` + step 名 `审计整改门` / `monorepo 收敛门`。实测（`bash scripts/export-public-snapshot.sh /tmp/…/out`）：**当前仍匹配**，快照 ci.yml 79 行、0 处 `.pi/plans`，rc=0 —— 但它顺带删掉了**紧邻保留步骤**的两行注释（`# 发布面门离线段（第 7 轮 A4-F3）…` / `# 无 systemd 的 runner …不会假红`，diff 可见）。且没有任何判据断言"快照里不该有 `.pi/plans`" —— 重命名 step 后会静默漏进公开面 | ① 改成按 `run:` 内容删（`if re.match(r"\s*run: bash \.pi/plans/", ln)` 连同其前一行 `- name:` 和紧邻注释一起删）；② 导出末尾加后置断言 `! grep -rq '\.pi/plans' "$OUT"`（并计入 `bad`）；③ 顺手把 `scripts/` 里的 `/home/xuqianhui` 模式串抽成一处常量（现在 33/37/38/90/144 五处重复） | 公开快照 ci.yml（H1/H4 端到端唯一闸门是它） |
| A2-10 | P1 | H1+H2 硬编码 | `bin/pi-plugins:29-33`、`:391` | `HOME = expanduser("~")` 可接受；但 `ROOT = os.path.join(HOME, "pi-plugins")`、`REGISTRY = ROOT/registry.tsv`、`SETTINGS = HOME/.pi/agent/settings.json` ⇒ 仓库不在 `~/pi-plugins` 时 CLI 全部功能失效（`check` 抛未捕获 `FileNotFoundError`，见 A2-05 实测）。另 `:391` `d = os.path.join(HOME, ".pi/agent/sessions/--home-xuqianhui-pi-plugins--")` 直接把**用户名**写进代码（H2） | `ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))`（本文件就在 `bin/`）；registry/settings 相对 ROOT 与 AGENT_DIR 派生；`:391` 的 slug 由 `ROOT` 反推：`"--" + re.sub(r"[^A-Za-z0-9]", "-", ROOT.replace("/", "-"))`（并按 pi 的 slug 规则生成，不要在代码里出现用户名） | `pi-plugins check/refresh`、monorepo 门 `B:registry`、`pi-plugins` 在 CI 之外的任何机器 |
| A2-11 | P2 | H1 生成物 | `build.py:131-144`、`:590` → `README.md:21,74,93`、`sessions.md` 多处 | `path_patterns()` 里 `if b.startswith("/home/xuqianhui/")` 与 `pats.add("/home/xuqianhui1001/" + …)` 是**代码字面量**（旧家目录变体）；`:590` 把 `/home/xuqianhui1001/` 直接写进模板文案 ⇒ 落到 git 管理的 `README.md:93`。`README.md:21` 的 `/home/xuqianhui/pi-plugins/registry.tsv` 来自 `:506` 的 `f"- 注册表 SSOT：\`{ROOT}/registry.tsv\`"`（`ROOT` 是绝对路径）。**判断：是有意「本机 SSOT 快照」，不是漏通用化**（`build.py --check` 语义、export 脚本第 2/5 步 `rm README.md` 后重生成 `README.public`，两处注释都写明了），但生成物进了公开仓就成泄露 —— 目前靠 export 重生成兜住 | ① `LEGACY_HOME` 提为常量/env（`PI_LEGACY_HOMES`）并注明是历史数据；② `README.md` 头部加「本机生成物，公开面由 export 重生成」并由 `.no-backlinks` 之外的哨兵/门断言：`grep -q '/home/' README.md` ⇒ 提示；③ 建议口径写进 PLAN 的「本机 SSOT，只进私有仓」白名单 | 私有仓 README.md / sessions.md；export 已覆盖，但一旦有人手工 publish 就漏 |
| A2-12 | P3 | H5 并发/健壮 | `scripts/gate-lib.sh:20,37,45,54,63,68,78,87,98`；`check-release-face.sh:95,107,188,247,262` | 日志名固定 `/tmp/$GATE_LOG_PREFIX-*.out`，忽略 `TMPDIR`；同一门并发两次（或两条 lane 同前缀）互相覆盖 ⇒ 失败时贴出的是别人的日志。本批 4 lane 并行时前缀不同，暂时安全 | `GATE_LOG="${TMPDIR:-/tmp}/$GATE_LOG_PREFIX-$$-…"`（挂 `$$` 或 `mktemp`），并 `trap` 清理 | 所有门（含并行 wave B） |
| A2-13 | P3 | 陈旧判据（非本机） | `.pi/plans/plugin-cooperation-p2-20261209/gate.sh:26,28` 等 | 实测 `--lane all --fast` **rc=1, 2 FAIL**：`A:w1 pending 有超时 env 未命中 /PI_AUTO_HANDOFF_PENDING_MS/`（该 env 已不在 `settle.ts`，改由 `PI_AUTO_SETTLE_FALLBACK_MS`）、`A:w1 pending 超时后重新武装`（`awk '/handoff-pending-lost/,…/'` 段落已改形）。这类门不在 CI，`--lane all` 已不可信 | 要么删/归档这些一次性门，要么给每条门加「判据所指符号仍存在」的 meta 检查（`hasgrep` 未命中时提示"判据本身过期？"） | 历史门集合；会训练人无视红 |
| A2-14 | P3 | H1（取证脚本） | `.pi/plans/*/lanes/A1/repro/*.mjs`（5 个）、`.pi/plans/session-owner-follower-20261207/evidence/*.mjs`（2 个）、`.pi/plans/plugin-cooperation-fix-20261209/repro-bg-lost.mjs` | 8 个提交进 git 的一次性取证脚本用 `/home/xuqianhui/pi-plugins/...` 绝对 import（其中 2 个还 import 了 `~/.pi/agent/install/releases/1.8.0/...` 这种版本号+家目录双写死）。属「本机专用入口」，可接受，但在别的机器上重跑必炸 | 移到 `archive/`（或 `*.local.mjs` + `.gitignore`），或改成相对 import（`../../../../pi-auto/…`） | 计划目录洁癖 + prepublish/export 不受影响（已被排除） |

### 附：`grep -rInE '/home/[A-Za-z0-9._-]+'` 21 条逐条判定

命令（§三 R-1）共 21 行，判定如下：

| 行 | 位置 | 判定 |
|---|---|---|
| 1-5 | `scripts/export-public-snapshot.sh:33,37,38,90,144` | **门禁判据（必须含真值）**——它就是"脱敏模式串"本身，含真值才拦得住。可接受，但同一条模式在 33/90 与 37-38/144 各写了两份（漂移风险，见 A2-09③） |
| 6-9 | `build.py:133,143,144,590` | **生成器判据 + 文案**——H1，建议参数化（A2-11） |
| 10-17 | `.pi/plans/*/lanes/A1/repro/*.mjs`、`session-owner-follower/evidence/*.mjs`、`plugin-cooperation-fix/repro-bg-lost.mjs` | **本机专用取证入口（可接受）**（A2-14） |
| 18 | `.pi/plans/plugin-native-remediation-20261206/gate.sh:8` | **门禁判据（必须参数化）**（A2-07） |
| 19 | `.pi/plans/hardcode-audit-20261209/gate.sh:30` | 注释里列举 fixture 白名单 `/home/me`、`/home/<you>` —— **可接受**（不是本机数据） |
| 20 | `.pi/plans/attach-file-forward/gate.sh:4` | **门禁判据（必须参数化）**（A2-07） |
| 21 | `.pi/plans/mailbox-attach-refs/gate.sh:4` | **门禁判据（必须参数化）**（A2-07，已知项，本批门当前因它 rc=1） |

---

## 三、实测读数

全部命令的工作目录 = `/home/xuqianhui/pi-plugins`，外部命令都带 `timeout -k`。

**R-1 家目录字面量清单**
```
timeout -k 5 60 grep -rInE '/home/[A-Za-z0-9._-]+' scripts bin build.py .github .pi/plans \
  --include='*.sh' --include='*.mjs' --include='*.py' --include='*.yml'
rc=0, 21 行
```
注意：`bin/pi-plugins` 与 `build.py` 的 `/home/...` 命中已在上面逐条列出；`bin/pi-plugins` 自身**没有** `/home/` 字面量（它是 `$HOME` 派生 —— 但派生方式错，见 A2-10）。

**R-2 外来 HOME：发布面门**
```
FAKE=$(mktemp -d); HOME=$FAKE bash scripts/check-release-face.sh --offline
rc=0
SUMMARY pass=12 fail=0 skip=4 mode=offline
SKIP A:legacy:pi-agent-handoff / pi-file-write-guard / pi-auto  （无 ~/.pi/agent/settings.json）
SKIP A:systemd:pi-wechat-gateway
```
→ 干净（过/诚实 SKIP），**符合 PLAN 的 `A:foreign-home` 口径**。

**R-3 外来 HOME + 有 settings.json（假红复现）**
```
FAKE=$(mktemp -d); mkdir -p $FAKE/.pi/agent; echo '{"packages":["../../pi-plugins/pi-auto"]}' > $FAKE/.pi/agent/settings.json
HOME=$FAKE bash scripts/check-release-face.sh --offline
rc=1
FAIL A:legacy:pi-agent-handoff   缺原位软链 ~/pi-agent-handoff
FAIL A:legacy:pi-file-write-guard 缺原位软链 ~/pi-file-write-guard
FAIL A:legacy:pi-auto            缺原位软链 ~/.pi/boot-agents
PASS A:systemd:pi-wechat-gateway pi-wechat-gateway.service 已装
SUMMARY pass=13 fail=3 skip=0
```
→ A2-04 的直接证据。附带观察：`A:systemd` 在假 HOME 下仍 PASS，因为 `systemctl --user` 走 `XDG_RUNTIME_DIR`（机器级），语义上正确但说明该向量与 HOME 无关。

**R-4 本批门（fast）**
```
bash .pi/plans/hardcode-audit-20261209/gate.sh --lane all --fast
rc=1
PASS A:scan        block=0 advisory=51
PASS A:no-home-literal
PASS A:no-lan-ip
PASS A:foreign-home  外来 HOME 下离线门 12 pass / 0 fail
FAIL A:gate-no-host-literal  .pi/plans/mailbox-attach-refs/gate.sh:4:PM="${PM:-/home/xuqianhui/pi-plugins/pi-mailbox}"
SUMMARY pass=4 fail=1 skip=0 fast=1 lane=A
```
→ 门是**诚实红**（好），但它只覆盖 3 类向量里的 1 类（A2-07 的漏检）。

**R-5 本批门（全量）**
```
bash .pi/plans/hardcode-audit-20261209/gate.sh --lane all
rc=1
PASS A:snapshot   OK：快照干净（3.3M，259 文件）
SKIP S:scanner-self-test  尚未提供 --self-test（A4 缺口，wave B 落地）
SUMMARY pass=5 fail=1 skip=1 lane=all
```

**R-6 monorepo 门（外来 HOME）**
```
FAKE=$(mktemp -d); HOME=$FAKE bash .pi/plans/monorepo-20261206/gate.sh --fast
rc=1
SKIP A:files:*     缺备份快照 $FAKE/backups/monorepo-20261206      ← 诚实 SKIP
SKIP B:settings    没有 $FAKE/.pi/agent/settings.json              ← 诚实 SKIP
FAIL B:registry    FileNotFoundError: '…/tmp.2yrHomHDxG/pi-plugins/registry.tsv'   ← 假红（A2-05）
FAIL D:clean       未提交: ?? .pi/plans/hardcode-audit-20261209/    ← 工作树脏，与本 lane 无关
SUMMARY pass=7 fail=2 skip=4
```

**R-7 第 7 轮门（外来 HOME）**
```
FAKE=$(mktemp -d); HOME=$FAKE bash .pi/plans/plugin-audit-round7-20261209/gate.sh --lane all --fast
rc=0
SUMMARY pass=72 fail=0 skip=13 lane=all
PASS A:w6 docs-health 0 FAIL（无该工具的环境诚实 SKIP）   ← 假绿（A2-02）
PASS A:w6 generation 无漂移（本机外 checkout 诚实 SKIP）   ← 由 SKIP* 分支 exit 0，同样记 PASS
```

**R-8 CI 实际跑的那条 lane 门（外来 HOME）**
```
FAKE=$(mktemp -d); HOME=$FAKE bash .pi/plans/plugin-audit-20261208/gate.sh --lane gates --fast
rc=1
FAIL A:mono:fast rc=0   FAIL B:registry ~~~~^^^ FileNotFoundError: '…/tmp.DEzJqzROJq/pi-plugins/registry.tsv'
PASS A:c19 contract-check rc=0   SUMMARY pass=27 fail=0
SUMMARY pass=6 fail=1 skip=1
```
（CI 里因为没装 `pi-plugins` CLI 而 SKIP ⇒ CI 目前绿；一旦 runner 装了 CLI 就是红。）

**R-9 hub lane（外来 HOME）**
```
FAKE=$(mktemp -d); HOME=$FAKE bash .pi/plans/plugin-audit-20261208/gate.sh --lane hub --fast
rc=1
FAIL A:hub 用 pi-session-integrity/core   未命中 /pi-session-integrity/core/
FAIL A:hub 声明依赖                        Node.js v24.22.0（ENOENT 栈尾）
SUMMARY pass=2 fail=2 skip=1
```

**R-10 公开快照导出端到端**
```
OUT=$(mktemp -d)/out; bash scripts/export-public-snapshot.sh "$OUT"
rc=0
== 1/5 … == 5/5 全部完成
OK：快照干净（3.3M，259 文件）
```
快照 `ci.yml`：79 行（原 94 行），`grep -n 'pi/plans\|审计整改门\|monorepo 收敛门'` **零命中** ⇒ 去内部步骤的正则**仍然匹配**。
`diff` 显示被删块为原 33–47 行，其中**顺带删掉了**属于保留步骤的两行注释（`# 发布面门离线段（第 7 轮 A4-F3）…`、`# 无 systemd 的 runner …不会假红`）⇒ A2-09 的次生问题。

**R-11 扫描器与阴性控制**
```
node scripts/prepublish-scan.mjs            rc=0   SUMMARY block=0 advisory=51 strict=0 => ok
node scripts/prepublish-scan.mjs --self-test rc=2  未知参数: --self-test
```

**R-12 生成物**
```
python3 build.py --check                         rc=0  无漂移
FAKE=$(mktemp -d); HOME=$FAKE python3 build.py --check   rc=77
  SKIP 读不到 ~/.pi/agent/settings.json（本机外 checkout）⇒ README 接线段无从比对   ← 诚实三态
grep -n '/home/' README.md  → 21:/home/xuqianhui/pi-plugins/registry.tsv
                              74:/home/xuqianhui/work/pi-subagents-7db673d4…
                              93:…（含 `/home/xuqianhui1001/` 旧家目录变体）…
grep -c '/home/' sessions.md → 4+（生成物，属 A3 面，源头在 build.py）
```

**R-13 空过（假绿）复刻**
```
cd /tmp/a2vac（空目录，无 .git、无包目录）；复刻 gate 的两段逻辑：
A:no-home-literal -> PASS(vacuous)      # [ -d "$d" ] || continue ⇒ 一个文件都没扫
A:no-lan-ip       -> PASS(vacuous)      # git ls-files 失败 → xargs grep rc=123、无输出
```

**R-14 环境/版本对齐**
```
本地：node v24.22.0 / npm 11.19.1 / python 3.14.4 / git 2.53.0；根 package.json engines = ">=22.19.0"
CI  ：node-version "24"（每个 job 都 pin）  ⇒ 与本地大版本一致
actions/checkout@v7 / actions/setup-node@v7 ⇒ 两个 tag 都真实存在（见 NOT-A-FINDING N-01）
```

**R-15 陈旧判据（顺带）**
```
bash .pi/plans/plugin-cooperation-p2-20261209/gate.sh --lane all --fast
rc=1
FAIL A:w1 pending 有超时 env   未命中 /PI_AUTO_HANDOFF_PENDING_MS/
FAIL A:w1 pending 超时后重新武装
SUMMARY pass=29 fail=2 skip=6
```

**R-16 hasgrep 全量体检**
```
脚本化解析 20 个 gate.sh 的 93 条 hasgrep/notgrep，逐条跑「原始 grep」与「排除注释行后的 grep」：
COMMENT-ONLY: .pi/plans/plugin-cooperation-fix-20261209/gate.sh:50 A:w2 env 可覆盖
其余 92 条：命中均在非注释行（少量模式因引号嵌套被我脚本误判，已逐条人工复核，门的实际运行结果为 PASS）
```

---

## 四、NOT-A-FINDING（查过、判定不是问题）

| id | 项 | 结论 |
|---|---|---|
| N-01 | `ci.yml:22,23,81,82` 的 `actions/checkout@v7` / `actions/setup-node@v7` 版本 pin | **不是本机假设，且 pin 有效**：GitHub tags 页显示 checkout 有 `v7`/`v7.0.1`、setup-node 有 `v7`/`v7.0.0` |
| N-02 | CI 的 `node-version: "24"` 与本地 v24.22.0 | 一致（engines `>=22.19.0` 兼容）；`--no-package-lock` 有注释解释（本地 npm 11.x 会重写 lock 元数据），不是遗漏 |
| N-03 | `ci.yml:79` `TZ: Asia/Shanghai` | **有意**：日期/本地日相关用例需要固定时区；非本机数据 |
| N-04 | `scripts/prepublish-scan.mjs` 的路径与包清单 | 全部派生：`REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')`、`DEFAULT_DIRS` 现读根 `package.json.workspaces`。无本机字面量 |
| N-05 | `scripts/check-release-face.sh` 的 systemd 分支 | 三态正确：无 `systemctl` ⇒ SKIP、bus 类错误 ⇒ SKIP、其余 ⇒ FAIL；实测无 settings.json 时 SKIP、有总线时 PASS（机器级语义正确） |
| N-06 | `build.py --check` 在本机外 checkout 的表现 | 诚实 `rc=77` + 明确文案，不是假绿 |
| N-07 | 12 个包目录的家目录/LAN 字面量 | 实测 `PASS`（有真扫，非空过：同一门在 R-13 的空目录里也 PASS，说明要补 skip 计数，但当前目录是齐的） |
| N-08 | `npm-retire-deps-chain.sh` | 无本机路径；`NPM_TOKEN`/`OTP` 用 `: "${VAR:?}"` 强制、`npx --yes npm@latest unpublish` 有 `timeout -k 20 180`；`owned=[…]` 是 npm 包名清单（公开数据） |
| N-09 | PLAN 写「19 个 gate.sh」，实测 20 个 | 计数差 1（`.pi/plans/` 下现存 20 个 `gate.sh`）。不构成问题，仅记录与文档不一致 |
| N-10 | `GATE_SETTINGS` 默认 `$HOME/.pi/agent/settings.json` | 有 env 逃生口（`GATE_SETTINGS`），且各门在缺失时走 SKIP（monorepo `B:settings` 实测 SKIP） |
| N-11 | `export-public-snapshot.sh` 的 `rm -rf .pi archive bin build.py registry.tsv` | 实测快照 259 文件、扫描闸门 rc=0、无 `.pi/plans` 步骤、README 为重生成版 ⇒ H1/H4 端到端成立 |

---

## 五、交接给 L0 的一句话

本 lane 面（门禁/脚本/CI）**没有挂死风险**，但有 **2 条真·假绿**（A2-01 空过、A2-02 PASS 冒充 SKIP）和 **1 条 fail-open 的 S 段**（A2-03）；可移植性上最疼的是 `check-release-face.sh` 的 FOREIGN 代理判据（装了 pi 的新机器 = 3 条假红）与 `bin/pi-plugins` 的 `ROOT=$HOME/pi-plugins`（会顺着 monorepo `B:registry` 把 CI 那条 lane 门一起判红）。本批门**当前 rc=1**，唯一命中是已登记项 `mailbox-attach-refs/gate.sh:4`，但同一门对 `attach-file-forward:4` 与 `plugin-native-remediation:8` 是**瞎的**。
