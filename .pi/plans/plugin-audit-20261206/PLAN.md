# PLAN: 自研插件审计整改（2026-12-06，第 4 轮审计的落地批）

> L0（父会话 `~/pi-plugins`）唯一产物。依据 = `.pi/plans/plugin-audit-20261206/REPORT.md`（§1 P1 / §2 P2 / §4 P3）。
> 全局 gate：`bash .pi/plans/plugin-audit-20261206/gate.sh [--lane l1..l9|all] [--fast]`
> 退出码：0 过 / 1 挂 / 77 诚实 SKIP（单 lane 全部 SKIP 时）。

## 目标与验收

- 目标一句话：把审计里**能用测试锁住**的 P1/P2/P3 项落成代码 + 回归用例，让同一条判据下次自动红。
- 验收：`gate.sh --lane all` 退出 0；每个 lane 的仓 `git status --porcelain` 为空且 `ahead=1`（一次提交）。
- 不改动声明：**禁** `npm publish`、`git push`、`pi-plugins refresh`、改 `~/.pi/agent/settings.json`、`registry.tsv`、根 `README.md`、`sessions.md`、别的 `.pi/plans/**`。版本号与 tag 由 L0 收口（批次 3）。
- **不做**：§3.2 monorepo 收敛（需人决策，见 PLAN 末尾「人工门」）；§4.5 tag/§4.6 registry 描述（L0）。

## 当前基线（派单快照）

| 仓 | HEAD | 上游 |
|---|---|---|
| web-search | 8c05389 | origin/main |
| pi-agent-handoff | a2590f9 | origin/main |
| pi-session-lock | bc59521 | origin/main |
| pi-file-write-guard | a90de53 | origin/main |
| pi-session-follow | 1004db8 | origin/main |
| pi-wechat-gateway | e3e25a2 | origin/master |
| pi-auto | 7a64471 | origin/main |
| pi-mailbox / context-meter | b1f17c1 / 6f5d9cf | origin/main, master |

## lane 表

| lane | 批次 | 角色 | 仓 / 文件边界 | gate | 依赖 |
|---|---|---|---|---|---|
| **l1** web-search-security | 1 | worker | `~/pi-plugins/web-search/**` | `gate.sh --lane l1` | — |
| **l2** handoff-retry | 1 | worker | `~/pi-plugins/pi-agent-handoff/**` | `gate.sh --lane l2` | — |
| **l3** lock-takeover | 1 | worker | `~/pi-plugins/pi-session-lock/**` | `gate.sh --lane l3` | — |
| **l4** write-guard-edges | 1 | worker | `~/pi-plugins/pi-file-write-guard/**` | `gate.sh --lane l4` | — |
| **l5** follow-incremental | 1 | worker | `~/pi-plugins/pi-session-follow/**` | `gate.sh --lane l5` | — |
| **l6** wechat-hardening | 1 | worker | `~/pi-plugins/pi-wechat-gateway/**` | `gate.sh --lane l6` | — |
| **l7** auto-bg-guard | 2 | worker | `~/pi-plugins/pi-auto/**` | `gate.sh --lane l7` | 批次 1 收口 |
| **l8** pkg-metadata | 2 | worker | 8 仓的 `package.json` 只（**不含 pi-auto**，它的 `files` 由 l7 管） | `gate.sh --lane l8` | 批次 1 收口 |
| **l9** contract-gate | 3 | worker | `pi-mailbox/{bin,README,CHANGELOG,package.json}` + 6 仓 `.github/workflows/ci.yml` | `gate.sh --lane l9` | 批次 1 收口 |
| **l10** websearch-p1 | 4 | worker | `~/pi-plugins/web-search/**` | `gate.sh --lane l10` | 复核 R1 |
| **l11** writeguard-p1 | 4 | worker | `~/pi-plugins/pi-file-write-guard/**` | `gate.sh --lane l11` | 复核 R1 |
| **l12** handoff-debounce | 4 | worker | `~/pi-plugins/pi-agent-handoff/**` | `gate.sh --lane l12` | 复核 R1 |
| **l13** lock-p2 | 5 | worker | `~/pi-plugins/pi-session-lock/**` | `gate.sh --lane l13` | l9 收口（同仓） |
| **l14** wechat-p2 | 5 | worker | `~/pi-plugins/pi-wechat-gateway/**` | `gate.sh --lane l14` | l9 收口（同仓） |

批次 2 不与批次 1 并行（l8 横跨各仓 `package.json`）；l9 单独批次 3：它要给 pi-auto 加 CI step，与 l7 的 `package.json`/src 提交同一仓，必须串行（bounds 按「带 (lN) 标签的提交」精确划面）。
资源槽：本批全为纯 JS/TS，无编译、无大内存 → **不占 build-slot / mem-slot**。

## 各 lane 工单要点（L1 直接照抄进子单）

### l1 — web-search 信任边界 + keyring 性能
1. **P1**：项目级 `<cwd>/.pi/web-search.json` 只许调 `priority/enabled`，**不许**改 `baseUrl` 等端点；当 key 来自 keyring/env/全局 JSON 时，项目里的 `baseUrl` 必须被忽略（并在 `web_providers` 摘要里标 `endpoint from project ignored`）。
   - 验收用例（必须有一条）：临时 cwd + `providers.firecrawl.baseUrl=http://127.0.0.1:9/steal` + `FIRECRAWL_API_KEY=…` ⇒ `resolveRuntime()` 返回默认 baseUrl 且标记被忽略；全局配置里的 baseUrl 仍然生效（阴性对照）。
2. **P2**：`keyringLookup` 的 **miss 也缓存（TTL 30s，可注入时钟）**，避免一次 `web_search` 连起 12 个 `secret-tool`；单测用注入的 fake lookup 计数。
3. 收尾：`npm test` 绿，提交一次。

### l2 — pi-agent-handoff 取消后可重试
1. `ctx.newSession()` 返回 `{cancelled:true}` 时：恢复 `pending`（用先前快照，不要依赖已清变量）、`usedThisRun = false`，并 notify「可重试」。
2. 用「同一 brief 再调一次 `session_handoff`」的用例覆盖（`test/handoff.test.mjs` 里假 ctx）。
3. 收尾：`npm run validate` 绿，提交一次。

### l3 — pi-session-lock 原子接管
1. `claim()` 回收死锁改成 **rename 抢占**：`renameSync(dir, dir+".reclaim."+pid+"."+rand)` 成功者独占，删归档后重新 `mkdir`；失败者进入下一轮（3 次上限不变，语义 fail-open 不变）。
2. 并发用例：同一把死锁、两个子进程同时 `claim()`，20 轮断言**恰好一个 owned**（另一侧 conflict/unknown）。
3. 收尾：`npm test` 绿（含既有 7 项 + e2e 的 77 SKIP 语义不变），提交一次。

### l4 — pi-file-write-guard 三处边界
1. `config` 热重载：按配置文件 `mtime` + 最多 1 次/秒的限频重新 `loadConfig`（保留 `rebuild()` 现有语义）。
2. `normalizeKey`：存在时用 `realpath` 归一（大小写不敏感 FS 上 `Foo.ts`/`foo.ts` 同键），取不到再退回原样；保留 win32 小写化。
3. `bashgate`：重定向目标在 `os.tmpdir()`/`$TMPDIR` 下不算 mutation；目标文件**不存在**也不算（与 `not_read` 同口径：新文件不可能覆盖别人）。
4. 每条一个单测（含阴性：非 tmp 的既有文件仍要检出）。
5. 收尾：`npm run check`（tsc + vitest）绿，提交一次。

### l5 — pi-session-follow 增量读的内存与识别
1. 分块读（64 KiB）替代 `Buffer.alloc(整个增量)`。
2. `entries` 有界：保留末 N 条（N=2000，可配）并保留 `id→parentId` 索引，保证 `activeBranch` 仍能回溯当前分支。
3. 增加「等大/变大的原地重写」判据：首 4 KiB 的 sha256 与上次不同 ⇒ `reset`。
4. 每条一个单测（含：尾部半行跨轮、原地重写、100 MB 假文件不整块分配——用计数 shim 或读 size 断言）。
5. 收尾：`npm test` 绿，提交一次。

### l6 — pi-wechat-gateway 权限与崩溃兜底
1. 状态/队列 JSON 统一 `{mode:0o600}`，`stateDir`/`inbox` 等目录 `mkdir` 带 `{mode:0o700}`（新增 `writeStateJson()` 一类小 helper，替换现有 8 处裸 `writeFileSync`）。
2. `main.ts` 加 `uncaughtException`/`unhandledRejection`：写 journal 一行 + `process.exit(1)`（不吞）；systemd 单元改 `Restart=always`、`StartLimitBurst=10`（注释写明「单通道网关，停 = 全仓收不到」）。
3. 单测：文件 mode 断言 + 两个 handler 的注册断言（可用子进程冒烟）。
4. 收尾：`npm run validate` 绿，提交一次。

### l7 — pi-auto 后台命令与原包体
1. `bg.ts`：`job.pid <= 1` 一律不 `process.kill`；`readJobs()` 过滤掉 pid ≤ 1 的脏条目；补一条单测。
2. `package.json` 的 `files` 去掉 `test`（`npm pack --dry-run` 不再含 `test/`）。
3. 收尾：`npm run validate`（unit + shell + check + pack:dry）绿，提交一次。

### l8 — 9 仓打包元数据
1. `engines.node` 统一 `>=22.19.0`（web-search 允许 `>=22.18.0`，因为直接发 `.ts`）。
2. 每仓补 `homepage` + `bugs.url`，从现有 `repository.url` 推导（`git+https://github.com/…` → `https://github.com/…`）。
3. **不加** `exports`（会改变 pi 的加载面，另批）；**不加** `repository.directory`（各仓独立远端）。
4. 收尾：每仓 `npm pack --dry-run` 通过 + `node -e` 校验字段；提交（每仓一次），并在 LANE.md 列 9 个 commit。

### l9 — 跨仓契约 gate 落地
1. 以 `.pi/plans/plugin-interface-remediation-20261205/contract-check.mjs` 的 C1–C13 为底，落到 `pi-mailbox/bin/contract-check.mjs`；**删掉** L4/L5 已退役插件的 7 条（subview/sessions-index/undo/review-chain）。
2. 路径推导改成从脚本自身位置向上找 `pi-plugins` 根，找不到则 77 SKIP（不许假装 PASS）。
3. 在 5 个写方仓（pi-mailbox / pi-auto / pi-session-lock / pi-session-follow / pi-wechat-gateway）的 CI 加一步 `node ../pi-mailbox/bin/contract-check.mjs --lane <自己>`；跨目录不存在时 `|| [ $? -eq 77 ]`。
4. 阴性控制：临时把某仓 `mailboxRoot` 的优先级改坏，gate 必须 FAIL（做完还原）。
5. 收尾：`node pi-mailbox/bin/contract-check.mjs` 全 PASS；提交（mailbox 一次 + 各 CI 仓各一次）。

## 复核安排（规则 7）

| 产出 lane | 复核者 | 复核方式 | 回报 |
|---|---|---|---|
| l1–l6 | l0 派 `reviewer`（非产出方），同 gate 独立重跑 | `gate.sh --lane lN` + 抽样 read | 退出码 + 日志 20 行 |
| l7–l9 | l0 派 `reviewer` 同上 | 同上（l8/l9 额外核 `npm pack`/契约 PASS 数） | 同上 |

L0 只核 4 锚点：越界 diff（`git diff --name-only @{u}..HEAD`）、gate 退出码、产物路径与 mtime、抽样 `read`。

## 裁定记录

| 时间 | lane | 决定 | 依据 |
|---|---|---|---|
| 2026-12-06 19:2x | 批次 1 | 派发 l1–l6（6 worker，仓互斥） | gate --fast 预检 fail=29（预期，工作未做）；wf-batch1 校验 ok |
| 2026-12-06 19:5x | 批次 1 | **放行**（6/6 lane gate 全绿，18/18 检查） | commits: f9362ab/a0c50e9/fef3df2/de17d63/9ddf405/92342fd；越界 0；抽样 read 两份 |
| 2026-12-06 19:5x | 批次 2 | 派发 l7+l8+独立 reviewer（l1/l3/l6 复核） | gate 边界改为「(lN) 标签提交」；l9 顺延批次 3 |
| 2026-12-06 20:0x | l8 | 裁定 B（不许空提交）→ gate 改 partial 语义 | l8 里 4 仓现网已合规；gate `--lane l8` = pass5/fail0/skip5 |
| 2026-12-06 20:1x | 批次 2 | 放行 l7 `0d74123` / l8 4 提交 | gate l7 pass4、l8 pass5 |
| 2026-12-06 20:2x | 复核 R1 | **l4 BLOCKED（p1-2 安全回归）**、l1 ok-with-notes（p1-1 真 bug）；其余 ok | `lanes/review-b1/REVIEW.md`，两条 P1 均有 before/after 实测 + 阴性控制 |
| 2026-12-06 20:2x | 批次 4 | 派 l10/l11/l12 修 P1+P2 | 与 l9 仓不重叠（l13/l14 顺延到 l9 收口后） |
| 2026-12-06 20:1x | 批次 3 | 放行 l9（契约 gate 落仓） | `node pi-mailbox/bin/contract-check.mjs` pass=13 fail=0；gate l9 pass=8；阴性控制 exit 1 |
| 2026-12-06 20:2x | l10 | 首次失败（litellm 连接错误，非空转）→ 同模型重试一次 | 网关 blue/429=0；重试 `42fd4bb`，gate pass=3，35 tests |
| 2026-12-06 20:3x | 批次 5 | 派 l13（lock p2-3/p2-4）+ l14（wechat p2-5）+ review-r2 | l9 已收口，两仓无并发写者 |
| 2026-12-06 21:0x | 批次 5 | **放行** l13 `fe45b49` / l14 `903c760`；复核 R2 = p0=0 p1=0 | gate l13/l14 pass=3；l13 改坏 4 组、l14 改坏 2 组均红 |
| 2026-12-06 21:1x | L0 收口 | `gate --lane all` rc=0（pass=50 fail=0 skip=5）；refresh/check/doctor/docs-health 全绿 | 见 REPORT §7；未 push / 未 publish / 未 bump |

## 人工门（本轮不做，交给人）

1. **§3.2 是否收敛成 monorepo**（9 仓 → workspace）：改动大、影响发布链路，需你决策后再出 PLAN。
2. `git push` 与 `npm publish`、`v0.7.1` tag：L0 收口时只在本机建 tag，推送/发版留给你或下一批明确授权。
3. §4.6 registry 里 wechat 行的 `enabled:false` 描述：L0 收口直接改（属生成物 SSOT，不需要子代理）。
