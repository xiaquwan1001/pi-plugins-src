# w1 — 发布面工具链（规则单一真源 + 阴性自测 + 快照/发布面门）

范围（只改这些）：`scripts/prepublish-scan.mjs`、新建 `scripts/private-patterns.mjs`（+ `private-patterns.local.example.mjs`、
未跟踪的 `private-patterns.local.mjs`）、`scripts/export-public-snapshot.sh`、`scripts/check-release-face.sh`；
按 steering #1 例外加了一行 `.gitignore`（忽略 local 规则字面量文件）。**未改** 12 个包、`bin/pi-plugins`、
`scripts/gate-lib.sh`、`.pi/plans/*/gate.sh`；未 commit。

## 一、结论（数字）

| 验收项 | 结果 |
|---|---|
| `node scripts/prepublish-scan.mjs` | **block=0**，advisory=60（`agent-dir`=53 + `external-project`=7），163 文件/12 包，exit 0 |
| `node scripts/prepublish-scan.mjs --self-test` | `SELFTEST cases=47 fail=0 rules=32 local=1`，exit 0 |
| 阴性控制 ①（改坏通用规则 `wxid`） | `cases=47 fail=1` exit 1（`FAIL wxid`），还原后 fail=0 |
| 阴性控制 ②（改坏本机规则 `local-identity`） | `cases=47 fail=1` exit 1，还原后 fail=0 |
| 公开快照导出（临时 git 仓 = 工作树，260 文件） | **rc=0**，`scan-dir files=260 block=0 advisory=11`，`OK：快照干净（3.3M，260 文件）` |
| 快照全树 `grep '\.pi/plans'` | 仅 1 处：`pi-auto/src/policy/handoff-brief.ts` 的产品常量（L0 已批准的单点放行，见 §五） |
| 快照全树 `grep xuqianhui` | **0 命中**；12 份 LICENSE 第 3 行全为 `Copyright (c) 2026 Qianhui Xu`；README 无 `/home/`、无 `xuqianhui` |
| `HOME=<假> `（**有** `settings.json`）`check-release-face.sh --offline` | **rc=0（12 pass / 0 fail / 4 skip）**——A2-04 假红已消失 |
| 真实 HOME `check-release-face.sh --offline` | rc=0（16 pass / 0 fail / 0 skip） |
| `npm run typecheck` | rc=0 |
| 未 stage 文件 | 0（`git diff --cached` 空） |

> 说明：`export-public-snapshot.sh` 导的是 **HEAD**，而本 lane 的改动尚未 commit（L0 统一提交），所以直接在真仓跑
> 会用旧 HEAD 的旧脚本被新规则红。上表的 rc=0 是在**临时 git 仓**（工作树快照 = commit 后的形态）里跑同一个
> 脚本得到的；提交后 `A:snapshot` 走的就是这条路径。

## 二、规则单一真源

`scripts/private-patterns.mjs` 导出：`CONTENT_RULES`（23 条，`re` 或 `test(line)`，带 `sample` + `allow`）、
`ADVISORY_RULES`（2）、`PATH_RULES`（4）、`JSON_RULES`（1，结构性）、`GENERALIZE`（11 条通用化替换）、
`loadRules()`（叠加未跟踪的本机字面量层）、`lineHits()` / `jsonHits()` / `generalizeText()`。

- `prepublish-scan.mjs` 三种模式全部从它取规则：默认（`npm pack --dry-run --json` 清单）、`--scan-dir`（整树）、
  `--self-test`。
- `export-public-snapshot.sh` 第 3 步的通用化表与末尾闸门**同源**：`--generalize-dir` / `--generalize-file` +
  `prepublish-scan.mjs --scan-dir`。**删掉了 export 脚本里原有的独立 grep 模式串**（S-01/S-06）。
- 本机私有字面量（真实账户名、旧署名、私有项目仓库名、旧家目录变体）不进 git：放在未跟踪的
  `scripts/private-patterns.local.mjs`（形状见 `private-patterns.local.example.mjs`，`.gitignore` 第 16 行），
  本地存在就 `loadRules()` 自动叠加。规则模块本身 grep 真实账户名/邮箱/旧家目录/代理口 = 0 命中（A3-01）。

### 2.1 A4 13 条缺口 → 落地

| id | 规则 / 判据 | 判定 | 备注 |
|---|---|---|---|
| G-01/G-02 | `agent-dir-private`：`~/.pi/agent/<seg>`，`seg ∉ AGENT_DIR_ALLOW` ⇒ block | 新 | 白名单外的 `plans/session-history/sessions/memory/state/…` 一律红；`<占位符>` 与通用布局只 advisory |
| G-03 | `home-split`：`"/home/" + …` / `"/home", …` | 新 | 拼接家目录逃逸 |
| G-04 | `creds-split`：`".pi", "agent", <dir>`（`os.homedir()/home()/path.join` 拆分） | 新 | `dir` 按 G-01 白名单判；wechat 迁移组合白名单见 §五 |
| G-05 | `wxid`：`\bwxid_[A-Za-z0-9_-]{6,}` | 新 | |
| G-06 | `lan-ip`：私网 IP **必须四段**（`192.168.x.x` / `172.16-31.x.x` / `10.x.x.x`） | 新 | 三段宽松版在 `package-lock.json` 误报 81 次；四段版在 12 包 + 快照（含 lock）**0 误报** |
| G-07 | `hostname-compare`（通用：`os.hostname() === "…"`）+ `local-identity`（本机账户名/旧署名，local 层） | 新 | `Qianhui Xu` 不在任何规则命中范围 ⇒ 天然白名单；显式 allow 也写了 |
| G-08 | `uuid`：真实 UUID/session id | 新 | 12 包 tarball **0 命中**；快照里 10 处全在 test，3 种教科书假值白名单，其余照红 |
| G-09 | `cache-private`：`~/.cache/<名≥2 字符>`；`~/.cache/pi-hub/uploads` 契约白名单 | 新 | 占位符（`<x>`、单字母 `x`、`...`）不命中；见 §五 |
| G-10 | `x-suite`：`~/$HOME/绝对路径 + *-suite`（不再只认 `~/`） | 改判 | 要求路径分隔符前缀，避免 `test-suite` 裸词误报 |
| G-11 | `work-path`：`~/work`、`~/worktrees`、`~/work-<repo>` 及 `$HOME`/`${HOME}` 变体 | 改判 | |
| G-12 | `publish-registry`：`publishConfig.registry` 的 host ∉ npmjs/yarnpkg ⇒ block | 新（JSON 结构判据） | 现状 12/12 无该字段 ⇒ 绿；已用坏样本验证 |
| G-13 | `readText()===null` 不再静默跳过：图片走 `strings -a` 过同一组规则；其余/超大 ⇒ `[advisory] binary-unscanned` | 改判 | 实测：带 NUL 的 `demo.png` 内嵌 `/home/carol/...` ⇒ **block**；2.2MB 文件 ⇒ advisory |
| A4-08 | `path-test` 扩到 `(^|/)test/|\.(test|spec)\.[cm]?[jt]s$` | 改判 | `files:["src"]` 也能带出 `src/x.test.mjs` |
| S-04 | `localhost-port`：`127.0.0.1:<2-5 位>`；`127.0.0.1:9`（discard）白名单 | 新 | 不再只拦 7890 |
| A3-03 | `external-project`：裸 `pi-hub` ⇒ **advisory** | 新（advisory） | note 写「契约性公开项 H4，L0 裁定」；路径形态由 `x-suite` 拦 |
| — | `creds-path`（旧的 `~/.pi/agent/wechat-assistant|*credentials` 专用规则） | 删除 | 已被 G-01 白名单判据覆盖，无覆盖损失 |

规则计数：内容 23 + advisory 2 + 路径 4 + JSON 1 = **30 条通用**；本地叠加层 +2（`local-identity`、`local-project`）= **32**。
相对基线：**新增 11 条**（9 block + 1 advisory + 1 JSON）、**改判 4 条**（work-path、x-suite、path-test、readText 二进制）、
**删除 1 条**（creds-path）、**白名单 8 组**（agentDir 13 项、fixture 家目录、假 UUID 3、假手机号、`@im.*`、`:9`、
`~/.cache/pi-hub/uploads`、creds-split wechat 精确组合）。

### 2.2 `--self-test`（阴性控制入口，不再 SKIP）

```
$ node scripts/prepublish-scan.mjs --self-test
SELFTEST cases=47 fail=0 rules=32 local=1      # exit 0
```
47 = 32 条规则（30 通用 + 2 本机）的 `sample` + 11 条干净样本 + 4 条额外用例（白名单正/反例，`SELF_TEST_EXTRA`）。
退出码：0 全过 / 1 有失败（逐条打印 `FAIL <id> (sample=…)`）/ 2 用法错。
规则若只删掉（不从表里移除）不会静默变绿：每条规则都必须**用自己的 sample 打中自己**，改坏正则即 fail（见上表阴性控制）。

## 三、export 快照脚本

1. 第 2 步 rm 名单补 `scripts/export-public-snapshot.sh`、`scripts/npm-retire-deps-chain.sh`（+ 原有 `bin/build.py/registry.tsv/…`）——
   快照只留通用工具（`prepublish-scan.mjs`、`private-patterns*.mjs`、`check-release-face.sh`、`gate-lib.sh`）。
2. 第 3 步通用化 = 规则模块替换表：`/home/<user>/pi-plugins/`、`~/pi-plugins/`、`../../pi-plugins/`（A3-07）、
   `--home-<user>-pi-plugins--`、`~/<x>-suite[/pi-hub]`、`~/work*`、`~/.cache/*`、`~/.pi/agent`、任意 `/home/<user>/`、`/Users/<user>/`。
3. 第 4 步按 `run: bash .pi/plans/` 删内部计划 step，**连同相邻 `- name:` 与紧邻注释**（不再误删保留步骤的注释，A2-09）。
4. 第 5 步从通用化后的 registry 副本重生成 README（生成器里不再有本机字面量）。
5. 末尾闸门：`prepublish-scan --scan-dir`（同一规则表，含图片 `strings`）+ 显式断言
   `无 .pi/plans 引用` / `无 registry.tsv|sessions.md|build.py|.pi/plans` / `README 是重生成版且无 /home/` /
   `每份 LICENSE 第 3 行 = ^Copyright \(c\) 20XX Qianhui Xu$`。
6. LICENSE 不再整文件白名单：`lineHits(…, {licenseLine:true})` 只放行上面那一行形态，其余内容照查。

## 四、`check-release-face.sh`（A2-04）

`FOREIGN` 不再拿「有没有 `~/.pi/agent/settings.json`」当代理，改为：
`FOREIGN=0` ⇔ `git -C $ROOT rev-parse --show-toplevel` 与 `$ROOT` 物理路径一致，**且** registry 第 3 列每条物理路径
（展开 `~`）与 `$ROOT/<basename>` 指向同一目录；否则所有 legacy/systemd 向量诚实 SKIP。
逃生口：`--machine` 或 `PI_RELEASE_FACE_MACHINE=1`（显式声明「按本机外 checkout 判」）。
验收：`HOME=<假且有 settings.json>` ⇒ `SUMMARY pass=12 fail=0 skip=4`，rc=0（旧逻辑会红 3 条 legacy）。

## 五、需 L0 知悉的裁定/偏离（都已按指示落地）

1. **creds-split 白名单（L0 回执）**：只放 `"wechat-assistant"` 紧跟 `credentials.json`/`token.json`，以及只拼到该目录
   （`join(home,".pi","agent","wechat-assistant")`，迁移测试用）。坏样本换成 `"secret-project", "token.json"`
   仍红（`SELF_TEST_EXTRA` 里另有「wechat-换文件名 ⇒ 仍红」「仅目录 ⇒ 不红」两条正反例）。
   4 行源码（`pi-wechat-gateway/src/{config,gateway,main}.ts`、`test/ops.test.mjs`）**未改**，现均判绿。
2. **`AGENT_DIR_ALLOW` 加了 `uploads`**（task 原清单没有）：PLAN 2026-12-09 已裁定附件双根含 `<agentDir>/uploads`，
   否则 pi-mailbox 契约用例 `join(home,".pi","agent","uploads")` 被误红；不加则与 L0 裁定冲突。
3. **裸 `pi-hub` 只做 advisory**（steer 允许的降档）：L0「A4-09 契约性公开项/明确不做」+ 12 包 26 处契约语境。
4. **`.pi/plans` 断言单点放行**：`pi-auto/src/policy/handoff-brief.ts` 里 `BRIEF_POINTER_CANDIDATES=[… ".pi/plans"]`
   是产品识别常量（按 L0 回执只放宽 file+line/上下文），其余全树 `.pi/plans` 仍红；规则源本身不含该字面量。
5. `~/.cache/pi-hub/uploads` 作为契约根白名单（PLAN 双根裁定），只放这一条路径，其它 `~/.cache/<名>` 全红。
6. 规则模块的 `local` 层是**未跟踪**文件：G-07 的真实字面量判据只在有该文件的机器上生效（A3-01 的硬约束）；
   新机器/CI 只有通用 `hostname-compare`。若要求 CI 也拦真实账户名，需要 L0 另定「真值放哪」（env/secret/私有注入）。

## 六、误报面（新规则实测）

- 12 包 tarball（163 文件）：**block=0**。advisory 60 = `agent-dir` 53（全部是 `~/.pi/agent/{mailbox,settings.json,web-search.*,models.json,mcp.json,agent-handoff.json,extensions/*,bin/*,install/*,uploads}` 等通用布局）
  + `external-project` 7（`pi-auto` 6 行、`pi-mailbox` 1 行，全是 `pi-hub` 契约语境）。
- 公开快照（260 文件，含 `package-lock.json` 与 6 张 png）：**block=0**；advisory 11 = `external-project` 10 + `agent-dir` 1
  （`scripts/gate-lib.sh` 的 `$HOME/.pi/agent/settings.json` 默认值）。`lan-ip`/`uuid`/`phone`/`email` 在 lock 与 png 上 **0 命中**。
- 阳性样本（临时目录）：`/home/carol/…`（文本与 png 内嵌）、`192.168.1.5:4873`（JSON 结构）、`wxid_…`、
  `~/.pi/agent/plans/…`、`~/.cache/private-app/…` 全部按预期红；2.2MB 文件出 `binary-unscanned` advisory。

## 七、残余风险

1. `A:snapshot` 在 L0 commit 前仍会红（export 取 HEAD）；commit 后应 rc=0（已用临时 git 仓复现）。
2. `S:scanner-self-test` 的 gate 侧仍是「非零 ⇒ SKIP」（`.pi/plans/hardcode-audit-20261209/gate.sh`，属 w2/L0 面）；
   本脚本已按 0/1/2 三态返回并打印 `cases=N`，gate 改判即可。
3. `strings` 缺失的机器：图片只会出 advisory「未扫描」而不会 FAIL（有意：不把工具缺失当隐私结论）。
4. 快照仍会带上 `scripts/private-patterns.local.example.mjs`（纯假名/通用形态）与 `scripts/private-patterns.mjs`（通用形态 + 契约项 `pi-hub`/`~/.cache/pi-hub/uploads`），二者经 L0 契约裁定；无真实账户名/邮箱/家目录。
