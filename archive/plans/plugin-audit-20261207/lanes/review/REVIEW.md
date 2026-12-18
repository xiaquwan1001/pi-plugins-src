# REVIEW — plugin-audit-20261207（只读复核，fresh context）

verdict: **blocked**（1 个 P1：门自检被静默放宽；产品代码本身未发现 P0/P1）

## 实测读数（我跑的，全部在当前脏树上）
- `gate.sh --lane all` → `SUMMARY pass=87 fail=0 skip=0` rc=0（S9 deliverAs 全 lane PASS）
- `node pi-mailbox/bin/contract-check.mjs` → `pass=17 fail=0` rc=0；`bash .pi/plans/monorepo-20261206/gate.sh` → `pass=38 fail=0 skip=1` rc=0（唯一 skip 见 P1）；`npm run typecheck` → rc=0
- `git diff --cached` 为空；无 version bump、无 `as any`/`@ts-ignore`、无 `shell:true`、无新 systemd 单元、未声明依赖零（follow/lock 的 `pi-mailbox:^0.6.1` 已在 lock 里，G6 PASS）

## Correct（抽查证据）
- wechat §1.1：`src/main.ts:225 renderUnit` 纯函数 + `:234 missingExecStartTargets` + 写后自检，`systemd/*.service` 只剩 `@NODE@/@PKG_ROOT@/@BIN@`+`EnvironmentFile`；`test/unit-render.test.mjs` 含「包根无 bin 必红」阴性控制；linger 在 `main.ts:254` 与 `README.md:26`。
- handoff §1.2：`bin/pi-agent-handoff-patch`/`test/patch.test.mjs` 已删，包内零 `python` 字样；`extensions/pi-subagents-support.ts` 无任何 fs 写/env 写（grep `writeFile|appendFile|renameSync|process.env.X=` 为空），契约 C11 断言探测前后文件集/内容不变。
- mailbox §2.2/2.4/2.9/3.2：`src/contract.mjs` 纯 JS（`src/contract.ts` 已不存在），`log.mjs:45-71 rotateLog` 真 `<file>.<pid>` 原子轮转 + 7 天清理；`test/npm-install.test.mjs` 无 skip/无 only，真跑 `npm pack→install→.bin/mailbox-send --list` 并断言 stderr 无 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`；follow `lib/mailbox.js:19`、lock `core.mjs:34` 真 import `pi-mailbox/contract`；wechat 独立实现由 C1 对拍。
- lockfollow：fork 测试 7 例 1:1 迁移（与 HEAD 版仅 header 一行不同），`lib/integrations/paseo.mjs` 独立、`core.mjs` 仅 re-export（CORE_API_VERSION 未变）；lock `test/run.mjs` 只删 fork 一项，无任何 timeout 缩短。
- small/types：guard 用例 68→71（8 文件 `it(` 计数逐一不减，删的 vitest 配置与 2 处参数属性不涉断言）；`pi-auto` 孤儿清理与 audit 轮转都有机检 + 阴性对照（`test/pi-auto.test.mjs:659,665-679`）；`PI_CONTEXT_READOUT_ADVICE` 四态用例；根 tsconfig `strict`+`allowImportingTsExtensions`，CI `ci.yml:58-60` 有 typecheck、`:27-29` 有 monorepo 门、`:24-26` 有契约门；sendUserMessage 全带 deliverAs（含 `pi-auto/test/pi-auto.test.mjs:114` 的「缺 deliverAs 就抛」回归）。
- 边界：除 P2-3 外，119 个路径全部落在 lane 表（根文件仅 gates/types 动，`build.py:42` 是 types 报备过的一行）。

## Finding
- **P1（门被静默放宽）** `.pi/plans/monorepo-20261206/gate.sh:184-187`：`D:clean` 的降级条件 `ls .pi/plans/*/lanes/*/LANE.md` 匹配的是**全仓历史 lane**（现有 19 个 tracked，来自 `plugin-audit-20261206`），所以本批提交后任何脏树仍走 SKIP——「提交后复跑应为 PASS」永远不会发生，等于把「工作区干净」这条检查永久废掉（PLAN 验收第 4 条只能靠人看）。修法（一行）：不要按 LANE.md 存在与否降级，改成显式开关，如 `[ "${GATE_DIRTY_OK:-0}" = 1 ] && skip … || bad …`，并由 `plugin-audit-20261207/gate.sh` 在 pre-commit 场景设置该 env；提交后不加 env 复跑必须 FAIL 才能证明干净。
- **P2** §2.3 的漂移机检不存在：`pi-wechat-gateway/src/mcp.ts:32` 明写「由 `pi-mailbox/bin/contract-check.mjs` 对拍 pi-mcp」，但 contract-check 里 `PROTOCOL`/`2025-11-25` 命中数为 0（17 个 C 无此项）；`web-search/mcp-server.mjs:23` 仍是第三份独立副本。当前值恰好与 `@earendil-works/pi-mcp` 一致（latest 2025-11-25 + 3），所以只是审计项未闭环 + 注释失真。修法：contract-check 加 C18（按 handoff 同式绕过 `ERR_PACKAGE_PATH_NOT_EXPORTED` 定位 manifest 后读 `dist/protocol/types.js` 常量逐字比），或删掉该注释并降级为文档说明。
- **P2** §2.1 只做了一半：`.js`→`.ts` specifier 全改（S1 绿、`test/ts-resolve.mjs` 已删），但 jiti 未删（`web-search/package.json:27`），REPORT 的验收「`npm ls jiti` 为空」不成立；gate 的 `S4-jiti仍是声明依赖` 反而把它锁成必须项。理由（MCP bin 在 node_modules 里不能 strip .ts）成立，但应写进 CHANGELOG/README 明示偏离，并让 S4 的注释承认这是「保留」而非「修复」。
- **P2（边界/提交口径）** 工作树混入无关批次产物：`.pi/plans/handoff-auto-mailbox-seam-20261206/REPORT.md`（M）与其 `lanes/p1-LANE.md`、`p2-LANE.md`（??）不在本 plan 任何 lane 边界内；`pi-agent-handoff/extensions/pi-agent-handoff.ts:164 sameSessionHandoffAt` 是上一 plan 的 P2-1 特性（首句预算 30min），随本批 handoff 文件一起未提交（测试 52 已含它）。按包 commit 时会连带提交未复核特性/无关 plan 文档。修法：L0 分两次 commit（handoff 的 §1.2 与 P2-1 拆开，或明确接受合批并补一条 gate 锚点）；那两个 `*.md` 留在 untracked 或单列 docs commit。
- **P2** `pkgjson_drift_ok` 把 9/9 包都列入白名单（gate.sh:48-61 且 `:106-107` 先判白名单），`A:blob` 由此对全部包永久放行；`A:files` 的 pi-auto 正则含 `scripts/[^/]+`、`src/session/[^/]+` 通配。属「白名单」而非「基线刷新」。修法：本批 commit 后重拍快照并把 9 条白名单清空（白名单只应活在一批之内）。
- **P2（文档小漂）** 各 LANE.md 读数与实跑不符：wechat pack 25→26、handoff tests 46→52、pi-auto 42→43、mailbox pack 18；`repository.url` 两种形态并存（`git+https://….git` 与 `https://….`）。§2.8 要求「统一 https://github.com/xiaquwan1001/pi-plugins」，npm 能归一化，非功能问题。

## 结论
产品代码/测试面可提交（4 个 P1 中 1.1/1.2/1.4 已闭环、1.3 只差 P1 那条门语义），`sendUserMessage`、契约 .mjs、fork 归位、vitest→node:test、typecheck 都经我独立复跑证实。**当前不可提交**：先把 P1 那行 `D:clean` 改成显式开关并复跑（提交后无 env 必须 PASS），顺手并按 P2 处理 §2.3 注释/机检与跨批次文件拆分；P1 修完即可转 pass。

---

## L0 复核附录（2026-12-07 提交后，针对本 REVIEW 的 P1/P2）

提交：`fb36e6e..d950f49`（8 个 commit，按包拆分；`pi-meta-consolidation-20261207/` 属另一会话，未提交）。

| 本 REVIEW 条目 | 处置 | 提交后读数（证据） |
|---|---|---|
| **P1** `D:clean` 见到历史 LANE.md 就自动 SKIP | 改为显式 `MONOREPO_ALLOW_DIRTY=1`；审计门只在脏树时自己加该 env | 干净 worktree（HEAD）跑 `bash .pi/plans/monorepo-20261206/gate.sh`（无 env）→ **D:clean PASS**，整门 39 PASS / 0 FAIL / 0 SKIP |
| P2 §2.3 协议版本对拍不存在 | contract-check 新增 **C18**：import 已装 `pi-mcp` 的 `SUPPORTED_PROTOCOL_VERSIONS` 与 wechat/web-search 常量逐字比 | `SUMMARY pass=18 fail=0`（C18 PASS，两处一致） |
| P2 jiti 残留未写清 | `web-search/README.md:185,315` + `CHANGELOG.md:7-9` 已写明「MCP/bin 在 node_modules 需 jiti」；审计门 S4 标题改为「jiti 保留为发布面依赖」 | `S4-jiti保留为发布面依赖 PASS` |
| P2 `pkgjson_drift_ok` 全包永久放行 | 删除白名单函数；`A:blob` 改与仓内基线 `.pi/plans/monorepo-20261206/pkgjson-expected/<pkg>.json` 比；`A:files` 的 pi-auto 白名单收紧为 45 个精确路径 | 干净 worktree 门 `A:blob:*` 9/9 PASS；以后 package.json 漂移会红 |
| P2 跨批次文件混入 | `.pi/plans/handoff-auto-mailbox-seam-20261206/**` 单独 `docs(plans)` 提交；handoff 的 `sameSessionHandoffAt` 在其包 commit message 里注明来自上批 | `git log --oneline -8` |
| P2 各 LANE.md 读数与实跑不符 / repository 两种形态 | 各 LANE.md 保留为当时读数（不改写历史）；9 包 `repository.url` 统一 `git+https://…/pi-plugins.git` + `directory`，基线已同步 | `git diff` 复核；`gate --lane all` 87 PASS |

补充修：`D:git` 由 `[ -d .git ]` 改为 `git rev-parse --git-dir`（worktree 也是 git 仓）。
提交前全量门：`gate.sh --lane all` → `pass=87 fail=0`；提交后复跑同命令 → `rc=0`（同读数）。

### 并发会话导致的假红（同仓第二个 writer）

`2026-12-07` 提交后我在**共享工作树**复跑 `gate.sh --lane all`，G1/G7 变红，原因不是本批：
另一个会话正在跑 `pi-meta-consolidation-20261207`，它在仓根新建了未跟踪的 `scripts/`（`build.py` 眼里的
「未登记条目」⇒ README 漂移）并改了 `.pi/plans/monorepo-20261206/gate.sh`、`sessions.md`（未提交）。
把这些外部 WIP 排除后，在**干净 worktree（HEAD=cb1b7c2 之前一笔）**上复跑：

- `bash .pi/plans/monorepo-20261206/gate.sh --fast`（无 env，`PATH` 指向该 worktree 的 `pi-plugins`）→
  **30 PASS / 0 FAIL / 1 SKIP**（skip = --fast 跳过 pack；`B:registry`、`C:contract 18/0`、`D:clean` 全 PASS）。
- 提交前全量门 `gate.sh --lane all` → **87 PASS / 0 FAIL**（产品代码自那以后未变）。

结论：本批可提交已提交并 push；共享树上的 G1/G7 红是第二个会话的 WIP，等它自己收口。
