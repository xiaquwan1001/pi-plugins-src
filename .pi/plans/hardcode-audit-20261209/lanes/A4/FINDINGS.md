# A4 — 打包发布面审计（只读；pack 与坏样本只落 /tmp）

审计对象：`/home/xuqianhui/pi-plugins` HEAD（12 个 workspace）。口径 = PLAN.md H1–H5。
方法：逐包真实 `npm pack --dry-run --json`（清单落 `/tmp/a4/pack/<pkg>.json`）＋对**清单里每个文本文件**独立重扫
（`/tmp/a4/scan.py`，27 条自定义正则，不依赖 prepublish-scan 的规则）＋在隔离根 `/tmp/a4/{nc,nc2,nc3,pc,snap}`
里跑同一份 `prepublish-scan.mjs` 做阴性/阳性对照。全程未改仓库任何文件。

## 一页数字

| 指标 | 数值 |
|---|---|
| workspace 包数 / tarball 文件总数 | 12 / **160**（5·4·14·29·13·20·5·8·16·6·26·14） |
| `prepublish-scan --strict`（现状基线） | **block = 0，advisory = 51**（`strict=1 => FAIL`；非 strict `ok`） |
| 51 条 advisory 是否全为「agentDir 通用根」 | **是，51/51 命中 `agent-dir`**，无本机私有子路径混入（上一轮结论成立） |
| 我自己重扫 160 个文件的本机数据命中 | 122 行，其中**真问题 3 条**：`~/.cache/pi-hub` ×4 行、LICENSE 署名 `xuqianhui` ×1、`Qinghuan Xia` ×1；其余为公开仓库 URL / 合规署名 / 产品目录 / 通用占位符 |
| **判据缺口（prepublish-scan）** | **13 条**，每条都有可复现坏样本，当前**全部绿** |
| 判据缺口（export-public-snapshot.sh 闸门） | **6 条**，注入坏值实测仍 `OK：快照干净` |
| 阳性对照（规则确实会红） | 16/16 全红（见 §4） |
| `export-public-snapshot.sh /tmp/...` 真跑 | 闸门 `OK：快照干净（3.3M，259 文件）`，我复扫 259 文件无真泄露 |
| 元数据面 | repository 12/12 = `xiaquwan1001/pi-plugins-src` ✓；`publishConfig` 12/12 无 ✓；`funding` 12/12 无 ✓；`engines.node` 12/12 = `>=22.19.0`（与根一致）✓；peer 下限**四档漂移** ✗；LICENSE 署名**三写法** ✗；真实邮箱 3 个在 tarball 里 **0 命中** ✓ |

## 二、FINDINGS 表

严重度：high = 会让公开面出本机数据或 npm 页面明显坏；medium = 发布面不自洽/漂移；low = 一致性/卫生。

| id | 严重度 | 类别 | 文件:行 | 现状 | 建议 |
|---|---|---|---|---|---|
| A4-01 | high | 规则缺口（判据） | `scripts/prepublish-scan.mjs:52`（`ADVISORY_RULES`）/ `:118` | `~/.pi/agent/plans/<内部计划>/PLAN.md`、`~/.pi/agent/session-history/*.jsonl` 只落到 **advisory**；而 PLAN 验收门是「`A:scan` block=0」，所以**真实内部计划路径进 tarball 也不红**（坏样本 `/tmp/a4/nc3/nc-agentplans/bad.txt`，实测 block=0） | advisory 由「任意 `~/.pi/agent/<anything>`」改为**白名单子目录**（mailbox/extensions/bin/install/models.json/mcp.json/agent-handoff.json/web-search.*/settings.json）；不在白名单的 `~/.pi/agent/<x>` 升 block |
| A4-02 | high | H4 本机私活耦合 | `pi-mailbox/contract.md:123`、`pi-mailbox/src/attachments.ts:7,44` | 公开 tarball 里默认值写着 `~/.cache/pi-hub/uploads`（`PI_HUB_UPLOAD_DIR` 的 fallback） | 契约里保留 env 名与「<upload dir>」占位符；代码里的 fallback 改为参数化或写 `<hub upload dir>`。至少让 scanner 把 `~/.cache/<私有名>` 判 block（A4-08） |
| A4-03 | medium | 打包内容缺失 | `mcp-stdio-server/`（无 LICENSE 文件） | tarball 4 个文件：CHANGELOG/README/index.mjs/package.json，**无 LICENSE**，但 package.json 写 `license: MIT` | 补 `mcp-stdio-server/LICENSE`（与其它 11 包同文），并把它加进 `files` |
| A4-04 | medium | 打包内容缺失 | `context-meter/package.json` `files`、`web-search/package.json` `files` | 两包 README 第 5 行是 `![...](docs/demo.png)`，但 `files` 不含 `docs` ⇒ **npm 页面图裂**（真实清单里无 docs/demo.png） | `files` 补 `docs`（pi-wechat-gateway 已是这样做的） |
| A4-05 | **high** | H2 个人标识 / 法务署名 | `pi-file-write-guard/LICENSE:3`、`web-search/LICENSE:3` | LICENSE 署名**三种写法**：`Qianhui Xu`×9、`xuqianhui`×1（= 本机 unix 账户名 = 本机 hostname）、`Qinghuan Xia`×1（web-search，与它自己的 `author: "Qianhui Xu"` 不一致）。11 份 LICENSE 被 export 闸门 `*/LICENSE:*` 整文件白名单 ⇒ **永不被任何判据检查** | 11 份统一为 `Qianhui Xu`；export 闸门把 LICENSE 白名单收窄到「`Copyright (c) 2026 Qianhui Xu` 这一行形态」，其余内容照查 |
| A4-06 | medium | 元数据漂移 | 12 份 `package.json` `peerDependencies` | 同一个宿主包 `@earendil-works/pi-coding-agent` 四档：`>=1.8.0`×3（agent-handoff/context-meter/reload-queue）、`>=1.0.0`×4（session-integrity/mailbox/auto/undo）、`*`×2（file-write-guard/web-search）、**无 peer**×3（plugin-kit/mcp-stdio-server/wechat-gateway）。`pi-file-write-guard` peer 写 `*` 但 devDep 是 `^1.5.2` | 逐包按实际用到的 API 定下限并写进 CHANGELOG；`*` 至少抬到实测最低可用版 |
| A4-07 | low | 元数据不一致 | `pi-file-write-guard/package.json`（无 `author`）、`pi-mailbox`/`web-search` 的 `files` 未列 `LICENSE` | 9/12 有 `author: "Qianhui Xu"`；LICENSE 靠 npm 自动带入（实测确实带上了，只是写法与其它 10 包不一致） | 补 `author`；`files` 显式列 `LICENSE`（自洽，且防止未来 npm 行为变化） |
| A4-08 | low | 死规则 | `scripts/prepublish-scan.mjs:60-62` `BLOCK_PATH_RULES.path-test` | `^test/` 规则在 12 包上**永不触发**（`test/` 从不进 files），且挡不住 `src/foo.test.mjs` 被 `files:["src"]` 带出去 | 扩成 `(^|/)test/|\.(test|spec)\.[cm]?[jt]s$`；或在 `test/` 命中时提示「files 白名单失效」 |
| A4-09 | low | 文档面 H4 | 26 处 `pi-hub` 出现在公开 tarball（`pi-auto/README.md:7,8,59`、`pi-session-integrity/README.md:25,195`、`pi-mailbox/{CHANGELOG,contract.md,src/attachments.ts}` 等） | 都是「边界说明/契约」语境，但把外部私活项目名写进了 npm 页面 | 需 L0 裁定：外部项目名是否算 H4。若不改，建议在 PLAN 里登记为「契约性公开项」白名单 |

## 三、规则缺口表（本 lane 核心交付）

### 3.1 `scripts/prepublish-scan.mjs`

坏样本根：`/tmp/a4/nc`、`/tmp/a4/nc2`、`/tmp/a4/nc3`（各含自己的 `package.json` + 一份复制的
`scripts/prepublish-scan.mjs`，`REPO_ROOT` 指向样本根，故扫的是**真 tarball 清单**）。
复现：`node /tmp/a4/nc/scripts/prepublish-scan.mjs`（不带 `--strict`，即门禁口径）。

| id | 缺口 | 坏样本（最小） | 当前判定 | 建议正则 / 判据 | 误报面 |
|---|---|---|---|---|---|
| G-01 | agentDir 私有子路径只到 advisory | `/tmp/a4/nc3/nc-agentplans/bad.txt` = `see ~/.pi/agent/plans/hardcode-audit-20261209/PLAN.md` | **绿**（`block=0 advisory=1`；`--strict` 才 FAIL） | 把 `ADVISORY_RULES.agent-dir` 改成白名单：`~\/\.pi\/agent\/(?!mailbox|extensions|bin|install|models\.json|mcp\.json|agent-handoff\.json|web-search\.(json|env)|settings\.json)` → block | 新包新增合法子目录会被误报 ⇒ 白名单须随包登记（可放在 package.json `pi.agentPaths`） |
| G-02 | 同一洞的第二形态：会话历史 | `/tmp/a4/nc3/nc-agenthist/bad.txt` = `history at ~/.pi/agent/session-history/3f2a.jsonl` | **绿**（advisory） | 同 G-01；另加 `session-history|sessions|missions|memory|reports|state|plans` 一律 block | 低 |
| G-03 | 家目录字符串拼接逃逸 | `/tmp/a4/nc/nc-homesplit/bad.txt` = `const HOME_DIR = "/home/" + "xuqianhui" + "/pi-plugins"` | **绿** | 增 `"\/home\/"\s*\+`（及 `'\/home\/'\s*\+`）；配合 `["'`]\.pi["'`]\s*,\s*["'`]agent` | 极低（正常代码不会这么写） |
| G-04 | `os.homedir()` 拆分凭据路径 | `/tmp/a4/nc/nc-joinhome/bad.txt` = `path.join(os.homedir(), ".pi", "agent", "wechat-assistant", "token.json")` | **绿**（`creds-path` 只认字面 `~/.pi/agent/...`） | `["'`]\.pi["'`]\s*,\s*["'`]agent["'`]\s*,\s*["'`](wechat-assistant|credentials|[A-Za-z0-9._-]*token)`；或直接把「`agent` 之后的字面段」按 G-01 白名单判 | 低 |
| G-05 | wxid 完全无规则 | `/tmp/a4/nc/nc-wxid/bad.txt` = `wxid_ak39fj2k1mzp22` | **绿** | `\bwxid_[A-Za-z0-9_-]{6,}`（block） | 极低；wechat 包文档里裸词 `wxid` 不命中（必须有 `_` + ≥6 位） |
| G-06 | LAN / 私网 IP 无规则 | `/tmp/a4/nc/nc-lanip/bad.txt` = `const HOST = "192.168.1.23"` | **绿** | `\b(?:192\.168|10|172\.(?:1[6-9]|2[0-9]|3[01]))(?:\.\d{1,3}){3}\b`（**必须四段**） | 见 3.3：我最初的三段宽松版在 `package-lock.json` 上误报 81 次（`10.3.0`）；四段约束后可归零 |
| G-07 | 主机名（= 本机账户名，= 本机 unix 用户）无规则 | `/tmp/a4/nc/nc-hostname/bad.txt` = `const HOSTNAME = "xuqianhui"` | **绿** | 先修 A4-05，再加 `\b(?:xuqianhui|Qinghuan)\b`（block）＋ `os\.hostname\(\)\s*===?\s*["'`]` | 加死后 `pi-file-write-guard/LICENSE:3` 会红 ⇒ 必须与 A4-05 同批修；export 闸门对 `*/LICENSE:*` 的整文件白名单也需同步收窄 |
| G-08 | 真实 session id / uuid 无规则 | `/tmp/a4/nc/nc-sessionid/bad.txt` = `… ses_01JQ8ZK4X7 d41d8cd9-8f00-4b20-9a3e-1b2c3d4e5f60` | **绿** | `\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`（block） | **发布面内零误报**：12 包 tarball 里 0 处 uuid（uuid 只在 `test/`，不进包）；快照里 10 处全在 test fixture |
| G-09 | `~/.cache/<私有名>` 无规则 | `/tmp/a4/nc/nc-hubcache/bad.txt` = `uploads ~/.cache/pi-hub/uploads/a.png` | **绿**（真例已在 pi-mailbox tarball，见 A4-02） | `~\/\.cache\/(?!<)[A-Za-z0-9._-]+`（block，占位符 `<x>` 放行） | 低：`~/.cache/x/generated/a.ts`（`pi-file-write-guard/src/glob.ts:6`）也是 `x` 这类通用占位 ⇒ 需允许单字母/`<...>` 占位，否则一上来就红 |
| G-10 | `*-suite` 只认 `~/` 前缀 | `/tmp/a4/nc/nc-abssuite/bad.txt` = `RSYNC=/opt/pi-hub-suite/pi-hub …` | **绿**（`x-suite` 要求 `~/`） | 放宽 `(?:~|\$HOME|\$\{HOME\}|[A-Za-z]:\\|(?<![A-Za-z0-9._-])/)\S*-suite\b` | 中：`-suite` 是常见英文后缀（`test-suite`、`tool-suite`）⇒ 建议限定 `(?:pi|proj|app|my)[A-Za-z0-9._-]*-suite` 或维护名单 |
| G-11 | `~/work` 变体全漏 | `/tmp/a4/nc/nc-workvariant/bad.txt` = `cd $HOME/work/pi-plugins && ls ~/worktrees/proj ~/work-proj` | **绿**（`work-path` 只匹配字面 `~/work/`） | `(?:~|\$HOME|\$\{HOME\})\/(?:work|worktrees?|work-[A-Za-z0-9._-]+)(?:\/|\b)` | 低 |
| G-12 | 本机 registry 无规则 | `/tmp/a4/nc/nc-registry/bad.txt` = `{"publishConfig":{"registry":"http://192.168.1.5:4873"}}` | **绿** | 解析 package.json：`publishConfig.registry` 存在且 host ∉ {`registry.npmjs.org`,`registry.yarnpkg.com`} ⇒ block（行级正则挡不住 JSON 结构，建议走结构判据） | 无（现状 12/12 无 `publishConfig`，属预防性判据） |
| G-13 | 二进制 / >2MB 文件整段跳过 | `/tmp/a4/nc2`（`demo.png` 内含 `/home/xuqianhui/pi-plugins`；`big.md` 2.1MB 同串） | **绿**（`block=0 => ok`） | 对 `readText()` 返回 null 的文件改为**至少报 advisory「未扫描」**，并对 `image/*` 做 `strings`/EXIF 扫描 | 低；但 `pi-wechat-gateway` 真发 `docs/demo.png`（26 文件清单里有），有现实风险 |

补：(G-14，不入表) 中文真名无规则——`/tmp/a4/pc/pc-cnnameonly/bad.txt` = `作者：李雷` 判定绿。名字无法用形态判据，
只能维护小名单（`乾辉|徐乾`），且 LICENSE 里 `Qianhui Xu` 必须白名单 ⇒ 建议登记为「不做」，只做 §五 的 grep。

### 3.2 `scripts/export-public-snapshot.sh` 的闸门 grep（第 5 步）

坏样本根：`/tmp/a4/snap/pkg/bad.txt`（11 行注入）＋ `pkg/known-bad.txt`（4 行对照）。实测：**对照 4/4 红，注入 11 行 0 红**
（`bad=4` 全部来自 known-bad）。

| id | 缺口 | 注入值（当前判绿） | 建议 |
|---|---|---|---|
| S-01 | 模式串太少：只有 `/home/xuqianhui`、`xuqianhui1001`、`pi-hub-suite`、`127.0.0.1:7890`、`ghp_/gho_/npm_`、`PRIVATE KEY`、`AKIA` | `wxid_ak39fj2k1mzp22`、`192.168.1.23`、`hostname xuqianhui`、`ses_01JQ8ZK4X7`、`~/.cache/pi-hub/uploads`、`~/work/proj`、`~/myproj-suite`、`xiaqinghuan@mail.ustc.edu.cn`、`13812345678`、`http://127.0.0.1:8080`、`Bearer eyJ…` | 闸门改成**复用 prepublish-scan 的规则表**（单一来源），而不是第二套 grep；至少并入 G-05/06/07/08/09/11 与 `@\S*ustc\.edu\.cn`、手机号、任意 `127\.0\.0\.1:\d+`、`Bearer \S{10,}` |
| S-02 | `*/LICENSE:*` 整文件白名单 | `pi-file-write-guard/LICENSE:3` 里的 `xuqianhui`（真实存在，见 A4-05） | 白名单收窄到「`Copyright (c) 2026 Qianhui Xu` 这一行形态」，其余 LICENSE 内容照查 |
| S-03 | `grep -rI` 跳过二进制 | png 内嵌 `/home/...`（同 G-13） | 对 `*.png` 跑 `strings | grep` 同一组模式 |
| S-04 | 只拦一个代理口 `7890` | `127.0.0.1:8080`、`4873`（verdaccio）、`1080` | 改为 `127\.0\.0\.1:[0-9]{2,5}` 全量（把「通用 localhost 默认端口」另立白名单，如 `:3000` 文档示例需显式登记） |
| S-05 | 第 3 步「先替换」这层也漏 | sed 只通用化 `/home/xuqianhui/pi-plugins/`、`~/pi-plugins/`、`pi-hub-suite`；**不含** `~/work/*`、`~/.cache/*`、其它 `*-suite`、`$HOME/...` | 替换表与扫描规则同源生成（一张表 → 既 sed 也 grep） |
| S-06 | 自指白名单 `./scripts/export-public-snapshot.sh:*` 整文件跳过 | 该文件当前含 `/home/xuqianhui`、`pi-hub-suite`、`xuqianhui1001` 模式串（合法） | 记录为可接受（自指），但一旦该脚本新增别的本机路径，闸门永远看不到 ⇒ 建议把模式串抽到单独 `scripts/private-patterns.txt` 并让闸门不白名单文件、只白名单「该 txt 自身」 |

### 3.3 误报面实测（写规则前必须先看的数）

用我的宽松版正则扫公开快照（259 文件）：`lan-ip` 三段式误报 **81 次，全部来自 `package-lock.json` 的版本号**
（`10.0.0`/`10.7.3`/`10.3.0`…）。⇒ **LAN IP 判据必须四段全匹配**，且建议上限 `node_modules`/`package-lock.json` 只在
「非版本字段」上下文里判。同理 `uuid` 在快照里 10 次全在 `test/`（不进 tarball）⇒ 在发布面是零误报规则。

## 四、阳性对照（证明「不是规则写宽了才全绿」）

`/tmp/a4/pc`（16 个最小包，同法隔离根）：`home-abs`、`users-abs`、`repo-abs`、`work-path`、`x-suite`、`plans`、
`sessions-md`、`email`、`token-gh`、`token-npm`、`token-sk`、`token-aws`、`private-key`、`phone`、`creds-path`、
`agent-dir`（advisory）——**16/16 都按预期出红或出 advisory**。所以上表的「绿」是真的判据缺口，不是样本没跑到。

## 五、实际发布面重扫（不依赖 prepublish-scan）

对 12 包真实清单 160 个文件逐行重扫 27 条自定义规则 → 122 行命中，分类：

- 公开仓库 URL `github.com/xiaquwan1001/pi-plugins-src`：56 行（`package.json:repository/homepage/bugs` + 各 README badge + CHANGELOG）。**H2 白名单，非泄露**。
- LICENSE 署名：10 行 —— `Qianhui Xu`×9（H2 白名单）、`xuqianhui`×1（`pi-file-write-guard`）、`Qinghuan Xia`×1（`web-search`）。后两行 = **A4-05，真问题**；且这说明 LICENSE 被白名单化后，署名漂移没有任何判据在管。
- `pi-hub` 外部项目名：26 行（A4-09，待裁定）。
- `$HOME` / `~` 通用说明：9 行（NOT-A-FINDING）。
- `~/.cache/pi-hub/uploads`：**4 行（A4-02，真问题）**；`~/.cache/x/generated/a.ts`：1 行（通用占位）。
- `--pid 12345`：3 行（示例值）。
- `7890` 字面量：2 行，均在「检测器」语境（`pi-mailbox/bin/contract-check.mjs:919` 拿 `7890` 当待查模式串；`pi-wechat-gateway/CHANGELOG.md:71` 说「已去掉 7890」）。NOT-A-FINDING，但要记录：**tarball 里存在代理端口字面量**。
- `pi-auto/CHANGELOG.md:73` 的 `/work/proj`、`/work_proj`：slug 冲突举例，通用路径。NOT-A-FINDING。
- 手机号 / 邮箱 / token / 私钥 / 绝对家目录 / 主机名 / wxid / LAN IP / session id：**0 命中**。
  这三个真实邮箱被单独点名核过（`xiaqinghuan@mail.ustc.edu.cn`、`xuqianhui1001@outlook.com`、
  `xuqianhui@mail.ustc.edu.cn`，来源 = `git log --format='%ae'` 与本仓 `.pi/plans/.../REPORT.md:19` 记录）：
  在 160 个 tarball 文件里**出现 0 次**。

## 六、上一轮结论复核

`node scripts/prepublish-scan.mjs --strict`（现状）→ `SUMMARY block=0 advisory=51 strict=1 => FAIL`。
逐条看 51 条：**100% 是 `agent-dir`**，且被匹配到的子路径全是包自己的产品目录：
`~/.pi/agent/mailbox[/presence|/logs|/inbox]`(9)、`settings.json`(6)、裸 `~/.pi/agent`(6)、`web-search.env`(4)、
`models.json`(3)、`web-search.json`(2)、`extensions/write-guard.json`(2)、`bin/mailbox-send`(2)、`mcp.json`(1)、
`agent-handoff.json`(1)、`.env`(1)、`extensions/subagent/config.json`(1)、`install/releases/1.8.0/…`(1)。
⇒ **上一轮「advisory 全是 agentDir 通用根」的结论仍成立，没有本机私有子路径混进 advisory**。
但注意：成立的前提是「没人往 tarball 里写私有子路径」，而 G-01/G-02 证明**写进去也不会红**（只会 advisory），
所以这条结论目前是「恰好干净」，不是「判据保证干净」。

## 七、NOT-A-FINDING

1. `xiaquwan1001/pi-plugins-src` 出现在 repository/homepage/bugs/README badge —— H2 白名单（刻意公开的发布面入口）。
2. `LICENSE` 里的 `Copyright (c) 2026 Qianhui Xu`（9 份）—— H2 白名单（`xuqianhui` / `Qinghuan Xia` 两处除外，见 A4-05）。
3. `~/.pi/agent/...` 的产品目录（mailbox、web-search.env、models.json、mcp.json、agent-handoff.json、write-guard.json、settings.json）—— 产品布局，不是本机私货，advisory 定性正确。
4. `~/.cache/x/generated/a.ts`（`pi-file-write-guard/src/glob.ts:6`）—— 单字母通用占位。
5. `test/`、`.pi/`、`.env*`、`node_modules` 均**未进任何 tarball**（160 文件清单逐个核过，0 处 `.tsbuildinfo`/log/绝对路径文件/本机配置样例）。
6. `pi-wechat-gateway/systemd/pi-wechat-gateway.service` 是纯模板（`@NODE@`/`@PKG_ROOT@`/`@BIN@`/`%h`），**无本机路径、无代理端口**（CHANGELOG 说曾带 `7890`，现已清）。
7. `--pid 12345`（`pi-mailbox/README.md:100`、`bin/mailbox-send:13,54`）—— 文档示例值，且 `12345` 不是活进程。
8. 12 包全都有 `files` 字段（无「按 npm 默认规则带一堆」的情况）；`.npmignore` **0 个**（`files` 是唯一权威）⇒ 无「.npmignore 与 files 打架」风险。
9. `bin` 入口 6 个全部存在、`0755`、有 shebang（`pi-mailbox/bin/mailbox-send` 无扩展名但 `#!/usr/bin/env node`，npm 会保留执行位）。
10. 根 `package.json` 无 `LICENSE`（`private: true`，不发布）—— 无影响。
11. `publishConfig` / `funding` 字段：12/12 不存在 ⇒ **无本机 registry、无个人收款信息**。
12. `engines.node`：12/12 = `>=22.19.0`，与根一致，未漂移。
13. `npm pack` 12/12 `rc=0`，stderr 全空（`/tmp/a4/pack/*.err` 均 0 字节）。

## 八、最该修的 3 条（给 w 落地）

1. **A4-01 / G-01+G-02**：`prepublish-scan` 的 agentDir advisory 改为白名单，白名单外升 block。当前门是「block=0」，
   而真实内部计划路径（`~/.pi/agent/plans/<plan>/PLAN.md`）只出 advisory ⇒ **门是假绿的**。这是本 lane 最高优先级。
2. **A4-05 + G-07**：把 11 份 LICENSE 署名统一成 `Qianhui Xu`（现为三写法：`xuqianhui`、`Qinghuan Xia`），
   同时把 `\bxuqianhui\b` / `\bQinghuan\b` 加成 block、并把 export 闸门的 `*/LICENSE:*` 白名单收窄。
   本机账户名 = hostname = `xuqianhui`，现在既在公开面里、又没有任何判据看着它（LICENSE 被整文件跳过）。
3. **A4-02 + G-09**：`~/.cache/pi-hub/uploads` 从公开 tarball 的默认值里拿掉（改用占位符/参数化），并把
   `~/.cache/<私有名>` 判 block。这是**当前 tarball 里唯一真实存在的本机私活路径**。

规则缺口 top3（按「漏了什么类型的本机数据」）：G-01/02（agentDir 私有子路径 ⇒ 内部计划/会话历史）＞ G-05/06/07/08
（wxid、LAN IP、主机名、session id 这一整类 H2/H3 形态**一条规则都没有**）＞ G-03/04（拼接/`os.homedir()` 拆分
可以整体绕过所有路径级规则）。

## 九、残余不确定

- `pi-hub` 作为外部项目名是否算 H4 违规，需 L0 裁定（A4-09）；我不想替 L0 定这条口径。
- peer 下限「应该」是多少，需要按每包实际用到的宿主 API 逐条核（本 lane 只证明四档不一致，不证明哪档对）。
- 中文真名无法形态化（G-14），只能靠名单，属长期维护项。
- 我没有跑 `npm publish --dry-run` 的真实 tarball 解包验证（只用了 `npm pack --dry-run --json` 清单 + 磁盘读文件）；
  清单里 `path` 与磁盘文件一一对应（160/160 都读到了，无 MISSING）。
