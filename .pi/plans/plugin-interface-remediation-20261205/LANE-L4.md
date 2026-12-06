# LANE L4：sub-view-gate（pi-sub-view gate 收进仓 + D4 响亮失败）

- lane lead：worker（独立 session）
- 文件边界：`pi-sub-view/**`（本 lane 独占该仓；未触碰 `.pi/plans/pi-sub-view/**` 与其它仓）
- 依据：`PLAN.md` D4 + `AUDIT §1.6`；gate：`bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L4`
- 版本/发布：不升版本号（0.5.0 不动）、不发 npm、不 commit；CHANGELOG 记 Unreleased。

## 结论

L4 三条交付全部落地，`gate.sh --lane L4` 从红（C14/C15/C16 不存在）到 **exit 0**：

```
PASS bounds(L4) 所有改动在各仓白名单内
PASS contract(L4) 4 条 · log=/tmp/gate-contract-L4.log
PASS tests(L4) log=/tmp/gate-tests-L4.log
SUMMARY pass=3 fail=0 skip=0
```

1. **gate 收进仓**：`.pi/plans/pi-sub-view/gate.sh`（675 行）复制为 `pi-sub-view/tests/gate.sh`（+x，sha256
   `871bae7d…5f8b67b`），`ROOT` 由 `<repo>/../..`（`~/pi-plugins`）改为**仓根**（`tests/` 的上一级），
   `VIEW`/`SUB`/`PKG`/只读面全部指向本仓；除路径与 A7（P1 复核后重写为「静态副本 + 反向控制」）外检查项逐条保留（未删项、未降级）。
2. **接线**：`package.json` 加 `"gate": "bash tests/gate.sh"`，`files` 加 `tests/`（**选“进包”，不选 `.npmignore`
   排除**，理由见下）。
3. **D4**：`lib/runs.mjs` / `lib/steer.mjs` 把「读不到上游布局」拆成两种响亮结果：
   `StatusContractError{kind}`：
   - `reclaimed`：async 目录 / `status.json` 不存在 ⇒「run 已回收，只剩会话文件」+ 出路（`--file <session.jsonl>` / `--finished`）；
   - `layout`：文件在但不可解析/缺关键字段/`steering.recent` 形状变了 ⇒ 报错并列出期望字段清单
     （`runs.mjs: STATUS_CONTRACT_FIELDS`、`steer.mjs: RECEIPT_CONTRACT_FIELDS`）。
   `readReceipt` 仅保留一种 `undefined`：账本可读、这笔请求尚未入账（轮询合法态）；`waitReceipts` 在 run 被回收时
   立刻拒绝而不是空等 60s。`listAsyncRuns` 对「有 status.json 但布局变了」的目录在 stderr 大声报一行（不静默吞掉），
   对「没有 status.json 的目录（创建/清理中）」保持静默跳过。
4. **README / CHANGELOG**：验收段改为 `npm run gate` / `bash tests/gate.sh`（删掉 `.pi/plans` 绝对路径），
   新增诚实 SKIP 说明；“已知边界”补 D4 两种错误语义；CHANGELOG 新增 `## Unreleased`。

## 改动文件（仅 `pi-sub-view/**`）

| 文件 | 变更 |
|---|---|
| `tests/gate.sh`（新增，+x） | 原 675 行 gate；ROOT→仓根、VIEW→`$ROOT/view.mjs`；A7 改为「静态副本 + 反向控制」（见下） |
| `package.json` | `scripts.gate`；`files` += `tests/` + `test/` |
| `lib/runs.mjs` | `STATUS_CONTRACT_FIELDS`、`StatusContractError`、`readRunStatus`、`assertRunStatusShape`；`resolveAsyncRun`/`listAsyncRuns` 按 D4 报错 |
| `lib/steer.mjs` | `RECEIPT_CONTRACT_FIELDS`；`readReceipt` 缺 status/recent/关键字段 ⇒ 抛错；`waitReceipts` 传播 |
| `test/status-contract.test.mjs`（新增） | 11 条 D4 用例（reclaimed/layout/pending/正常回执/字段缺失/不空等） |
| `view.mjs` | askSteer 的 `waitReceipts().catch()` 不再静默：打印「回执不可读：…」 |
| `README.md` | 安装段 files 说明（15 文件 ~46KB，含 `tests/`+`test/`）、验收段仓内命令、诚实 SKIP、已知边界（含“列表 vs 单点”错误口径） |
| `CHANGELOG.md` | `## Unreleased`：gate 收进仓、D4、测试、README |

## 关键裁定（记入 §4 用）

- **`files` 加 `tests/` + `test/`（gate 与单测都进包），不用 `.npmignore` 排除**：AUDIT §1.6 的痛点是「publish 后无法复跑」，
  把 gate 排除在包外只解决“克隆”，解决不了“安装”。且只带 `tests/` 而不带 `test/` 会出现“包装得半套”
  （`npm i -g` 后 `npm test` 缺文件），故按 L0 裁定 ② 一并加 `test/`：零运行时依赖，单测全是纯函数，带上不影响安装成本。
  实测 `npm pack --dry-run`：**15 个文件**，tarball **46882 B**（unpacked 144631 B），其中 `tests/gate.sh` +
  `test/{inspector-plugin,status-contract,terminal}.test.mjs` 都在；`npm pack` → 解包 → `bash tests/gate.sh` 全绿。
- **A7 改为在静态副本上证明无写入（P1 复核修正）**：原判据在“最新真实 `run-*` 会话”上原地比 sha/mtime，
  本机活跃子代理被 runner 并发 append ⇒ 假红；上一版为躲假红改成“候选轮换 + 3 个都活跃就 `SKIP`”，
  但那样**待检不变量被打穿时也只 SKIP**（view 真写了 + runner 同时 append ⇒ 同样落进“被外部写入”分支），
  这条检查在最该报警的场景里沉默。现判据：把会话**复制**到 `$TMP/a7/` 再渲染，副本不会被 runner 并发 append，
  sha/mtime 一变就只能是 view 自己写的 ⇒ 变即 `FAIL`（“view 写入了会话文件”），**删除全部 SKIP 分支与候选轮换**，
  A7 无条件产生 PASS/FAIL。见下「A7 现状」。

## 诚实 SKIP 清单（逐条为什么是 SKIP 而不是 PASS）

| 项 | 何时 SKIP | 为什么诚实 |
|---|---|---|
| ~~A7~~ | **已不再 SKIP**（改为静态副本判据，无条件 PASS/FAIL） | 旧理由“合成会话不能替代真实会话证据”已废：副本上变化只可能来自 view，合成与真实种子走的是**同一条** `--file` 渲染路径，判别力不依赖数据来源 |
| B1 list-roster | 无历史子会话（`--list 3` 空/失败） | 只验证“列得出且带 KB 列”，没有可列的 run 就没有断言对象 |
| B2 steer-contract | 本机未装上游 `pi-subagents`（`$HOME/.pi/agent/npm/node_modules/pi-subagents/src/runs/background/control-channel.js` 缺失） | 该项的**全部价值**是用“上游自己的消费者”读回请求体；没有上游代码就无法复核协议兼容性，用自写解析冒充等于自证 |
| B6 finished-list | 当前没有已结束会话可列 | 同上，断言对象缺失 |

其余 A1–A6、A8–A11、C1、B3–B5、D1–D6 都是合成数据/纯函数，任何机器都必须真跑出 PASS。

## 复跑证据

1. 本机仓内（全绿，0 SKIP，本机有历史会话 + 装了上游）：
   - `npm --prefix pi-sub-view test` → `# pass 33 # fail 0`
   - `npm --prefix pi-sub-view run gate` → `gate: 0 FAIL / 0 SKIP（全绿）`，exit 0
   - `bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L4` → `SUMMARY pass=3 fail=0 skip=0`，exit 0
2. **干净克隆复跑**（`git clone pi-sub-view /tmp/pisv-clone` + 工作树同步（本 lane 未 commit，故把未提交改动带入克隆，
    `.git` 保留）→ `npm test` 33 条绿 → `npm run gate`：`0 FAIL / 0 SKIP（全绿）`，A/B/C/D 全段跑通。
3. **离开本机数据**（同上克隆，`HOME=/tmp/fakehome` 模拟无 `~/.pi/agent` 历史）：`bash tests/gate.sh` →
   A1–A6、A7、A8–A11、C1、B3–B5、D1–D6 全 PASS；仅 B1/B2/B6 共 3 条诚实 SKIP（A7 已改为无条件 PASS/FAIL）；`0 FAIL / 3 SKIP`，exit 0。
   ⇒ gate 只依赖本仓 + node/python3/npm，不再依赖 `~/pi-plugins` 布局。
4. **发布形态**（`npm pack` → `tar xzf` → `bash tests/gate.sh`）：`0 FAIL / 0 SKIP`，exit 0
   ⇒ `tests/gate.sh` 确实在 tarball 里且可复跑（“publish 后可复查”成立）。

## L0 裁定（2026-12-05 复核后）

| # | 议题 | 裁定 | 落地 |
|---|---|---|---|
| ① | `test/` 是否进包 | **加**（gate 已进包而单测没进 = 包装得半套；零依赖纯函数，成本可忽略） | `package.json:files` += `test/`；`npm pack --dry-run` = 15 文件 / 46882 B（unpacked 144631 B），`tests/` 与 `test/` 都在 |
| ② | `listAsyncRuns` 遇 layout 只警告并跳过 | **接受**（列表不许被一个坏 run 弄挂），但**必须写明**「列表跳过 + 单点硬失败」的口径差 | README「已知边界」新增“列表 vs 单点”一条；CHANGELOG 同步一行 |
| ③ | A7 判据 | 先“静默样本筛选”被复核判定为 **P1**：真写 + 并发 append 也会 SKIP（最该报警时沉默）⇒ 改为**静态副本 + 反向控制**，删 SKIP | 见下「A7 现状」（含 stub 实跑红/绿） |
| — | `view.mjs` 的 `.catch(() => {})` → 显示原因 | 接受（L0 已核） | askSteer 打印「回执不可读：…」 |

## A7 现状（静态副本 + 反向控制）

- **旧判据为什么不可靠**（两代都记下来，避免再走回头路）：
  1. 初版：取 `sessions/**/run-*/session.jsonl` 里 mtime 最新的**真实会话原地**比 sha/mtime。本机常有正在跑的子代理
     （含本 lane 自己的 worker 会话）被 runner 并发 `appendFileSync` —— 合法外部写入被记成 viewer 写入 ⇒ **假红**
     （实测：整改 gate 首跑 A7 FAIL、紧接着重跑 PASS，同机同代码，纯竞态）。
  2. 上一版：改为「静默 ≥60s + 0.4s 内两次 ns-mtime 相同」筛候选，渲染期间被写就换下一个，3 个都活跃则 `SKIP`。
     **复核判定 P1**：`SKIP` 只该用于“缺前提”，而这里 SKIP 也覆盖了“无法区分是谁写的”——若 view 真写了会话、
     runner 又同时在 append，同样落进该分支 ⇒ **待检不变量被打穿时反而只 SKIP（exit 0）**，最该报警时沉默。
- **现判据（本次）**：
  1. 种子用 gate 自己合成的 `$TMP/session.jsonl`（A3/A8/A9 已证明它足以驱动 `--file` 渲染路径），
     `cp` 到 `$TMP/a7/synth.jsonl`；本机若还有真实子会话，再 `cp` 一份到 `$TMP/a7/real.jsonl` 作第二例。
     每个用例都从**自己的干净副本**开始。
  2. 渲染副本 → 比 `sha256` + `stat -c %y`（ns 精度 mtime）→ **变了就 `FAIL`**：`view 写入了会话文件（渲染前后 sha 或 mtime 变化）`。
  3. 副本不会被 runner 并发 append，所以变化只可能来自 view 自己 ⇒ **判别力完整**，且不依赖本机历史数据；
     **不设 SKIP 分支**，A7 无条件产出 PASS/FAIL（本机没有真实子会话时只少第二例，打一行 `note`，不影响计数）。
  4. **反向控制（gate 自测，本次核心）**：`A7_VIEW_CMD` 可覆盖（`%s` 替换成待渲染文件）。段末把命令临时换成
     `printf 'x' >> %s`，断言 A7 逻辑**判写入（FAIL）**；再恢复真 view 断言**判未变（PASS）**——
     保证“A7 能报红”本身是被机检的，而不是靠人读代码相信。
- **实跑输出**：
  - 正例（真 view，副本）：`PASS A7 no-write-synth 副本 sha+mtime 未变` / `PASS A7 no-write-real 副本 sha+mtime 未变`
  - 反向控制：`PASS A7 self-test-stub 注入 printf 'x' >> %s ⇒ 判写入（判据有效）` /
    `PASS A7 self-test-real 恢复真 view ⇒ 判未变`
  - 阴性对照（把 `A7_VIEW_CMD` 默认值改成写操作后整段跑）：
    `FAIL A7 no-write-synth …` + `FAIL A7 no-write-real …` + `gate: 3 FAIL / 0 SKIP`、**exit 1**
    ⇒ 真写入必然红，不会再被吞成 SKIP。

## 待裁定分歧（已全部裁定，保留原记录）

1. **`test/` 要不要也进包**：当前只 `tests/`（gate）进包，`npm test` 在**已发布包内**会因缺 `test/*.test.mjs`
   报错（源码仓/克隆里正常）。取舍是“包体最小 + 验收面可复跑” vs “包内 test/gate 都自足”。
   若 L0 认为包内 `npm test` 也要能跑，只需 `files` 里再加一行 `test/`（无代码改动，包体 +~10 KB）。
2. **`listAsyncRuns` 的 stderr 警告口径**：本 lane 对「status.json 在但布局变了」打一行 stderr 警告后跳过该 run
   （`--list` 仍 exit 0）；更严格的做法是整条列表命令失败。按 D4「大声但不许炸整个只读列表」取了前者，请 L0 确认。
3. **A7 已由复核定案（P1）**：与原始 675 行 gate 相比，A7 不再原地比真实会话，而是「复制到 `$TMP/a7/` 再渲染 + 反向控制」；
   这是判据重写（不是路径搬运），仍不删检查项、不降级。原“候选轮换 + 3 个都活跃就 SKIP”的做法已删除——它会在
   「view 真写了 + runner 并发 append」时沉默，等于放过待检不变量。

## 复现命令

```bash
npm --prefix pi-sub-view test
npm --prefix pi-sub-view run gate
bash .pi/plans/plugin-interface-remediation-20261205/gate.sh --lane L4
# 干净克隆 + 离开本机数据
git clone pi-sub-view /tmp/pisv-clone && rsync -a --exclude .git pi-sub-view/ /tmp/pisv-clone/
(cd /tmp/pisv-clone && npm test && HOME=/tmp/fakehome bash tests/gate.sh)
# 发布形态
rm -rf /tmp/pisv-pkg && mkdir /tmp/pisv-pkg
(cd ~/pi-plugins/pi-sub-view && npm pack --pack-destination /tmp/pisv-pkg >/dev/null)
(cd /tmp/pisv-pkg && tar xzf pi-sub-view-0.5.0.tgz && cd package && bash tests/gate.sh)
```
