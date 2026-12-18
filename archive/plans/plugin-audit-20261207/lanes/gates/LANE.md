# LANE gates — 门禁/仓库面/跨包最小收口（wave3）

## ① 边界
只改根 `package.json`/`package-lock.json`/`.github/**`/`README.md`/`registry.tsv`/`sessions.md`、
`.pi/plans/monorepo-20261206/gate.sh`、9 个包的 `CHANGELOG.md`，外加为让门绿所需的最小门/基线修复。
未 git add/commit/stash（`git diff --cached` 为空）；唯一一次 `npm install` 是 `--package-lock-only`；
未 bump version、未发布、未碰其他 lane 的源码。产品语义零改动。

## ② 改动（file:line）
1. **monorepo 门基线**（`.pi/plans/monorepo-20261206/gate.sh`）
   - `:22-23` `SNAP` 可用 `MONOREPO_SNAPSHOT` 覆盖（供「无快照」形态演练，CI 不依赖它）。
   - `:30-47` 新增 `deliberately_removed()` 按包白名单（注释写原因/去向）：
     handoff `bin/pi-agent-handoff-patch`+`test/patch.test.mjs`（去 Python 补丁）；
     write-guard `vitest.config.ts`（vitest→node:test）；mailbox `src/contract.ts`（→`src/contract.mjs`）；
     lock `lib/fork.mjs`+`test/fork.test.mjs`（→`pi-session-follow/fork.js`/`test/fork.test.mjs`）；
     web `test/ts-resolve.mjs`（specifier 改 `.ts` 后去钩子）；pi-auto 1.0/2.0 已提交删除的 33 个服务侧/脚本/旧 src 文件。
   - `:82-83` 两侧都剔除白名单；`:94-95` `LC_ALL=C comm`（原来 sort/comm 字节序不一致会打出 "input is not in sorted order" 并误报丢失）。
   - `:48-61` 新增 `pkgjson_drift_ok()`：9 包逐一写明**本批故意**的 package.json 漂移（仓库地址改 monorepo、补 `exports`、
     handoff 去补丁 bin、guard 删 vitest、lock/follow 依赖与 fork 出口、auto 2.0 去服务化、mailbox `.mjs` 出口）；
     未登记漂移仍 FAIL。
   - `:180-190` `D:clean` 在「批未提交」时降级 SKIP（给出待提交路径数），提交后复跑必须回到 PASS——不假装干净。
2. **CI**（`.github/workflows/ci.yml:28-29`）contract job 增加 `bash .pi/plans/monorepo-20261206/gate.sh --fast`。
3. **lock 同步**：`npm install --package-lock-only --ignore-scripts --no-audit --no-fund` →
   `package-lock.json` 44+/1124-：vitest 及其 72 个 `node_modules/*` 条目（rollup 平台包等）删除；
   `pi-session-follow`/`pi-session-lock` 的 `pi-mailbox: ^0.6.1` 依赖边出现；`web-search.jiti=^2.4.2` 仍在（resolved 2.7.0）；
   `pi-file-write-guard` devDeps 只剩 pi-coding-agent/@types/node/typescript。再跑一次幂等（G6 PASS）。
4. **清理**：删 `pi-file-write-guard/node_modules`、`/tmp/wsleak`；`pi-mailbox/bin/__pycache__` 已不存在（快照里也没有）。
5. **CHANGELOG（9 包各有且仅有一个 `## Unreleased`）**：新补齐 wechat（单元模板化/linger/退出码 0-2-3-4-78/exports）、
   web（`.ts` specifier/keyring 异步/退出码/exports）；并在 handoff/lock/pi-auto 三条 Unreleased 顶部补
   **`sendUserMessage` 必带 `deliverAs`** 的实踩修复（streaming 时缺 `streamingBehavior` → `Agent is already processing...`；
   pi-auto 表现为 timer/bg 唤醒被静默吞掉）。其余包条目由前序 lane 写入，复核无缺口（mailbox `.mjs`/Node bin、context 文案、
   guard vitest→node:test、lock fork 归位）。
6. **registry/README**：`pi-plugins refresh` 重生成 `README.md`；`registry.tsv` 手改描述漂移 —— wechat 安装/linger、
   lock 的 fork 归属（`pi-session-follow/fork.js`）、follow 依赖方向与 `./fork` 出口、mailbox contract `.mjs` 出口、
   web jiti 说明、handoff 去补丁、mailbox 版本 0.6.0→0.6.1（上一轮漏登记）、pi-session-fork 删除记录的重放去向。

## ③ 验收读数（仓库根）
- `bash .pi/plans/plugin-audit-20261207/gate.sh --lane gates` → **rc=0 `pass=17 fail=0`**（G1..G7 全 PASS）。
- `bash .pi/plans/plugin-audit-20261207/gate.sh --lane all` → `pass=84 fail=3`，唯一红项是 **types lane**（T1 根 typecheck /
  T2 CI typecheck / T3 每包 tsconfig，本批未做）。
- `bash .pi/plans/monorepo-20261206/gate.sh`（full）→ **rc=0 `pass=38 fail=0 skip=1`**（SKIP = 批未提交的 D:clean）。
- 无快照演练：`MONOREPO_SNAPSHOT=/nonexistent ... --fast` → rc=0，`A:files` 诚实 SKIP（`pass=10 fail=0 skip=3`）。
- `node pi-mailbox/bin/contract-check.mjs` → `pass=17 fail=0`；`pi-plugins refresh && pi-plugins check` → 无漂移；
  `docs-health --brief` → `0 FAIL / 0 WARN / 0 NOTE · 183 文档`。
- 提交后形态预演（HEAD 文件集 − 工作区删除 vs 快照清单 − 白名单）：9 包 lost 均为空。

## ④ 未做与风险
- **types lane 是唯一剩余红项**（T1/T2/T3），按 PLAN 在 wave4 处理；本 lane 未建 tsconfig、未加根 typecheck。
- `D:clean` 的「批未提交 ⇒ SKIP」是门语义变更：提交后必须复跑回 PASS（PLAN 验收第 4 条）；这是为不改
  「不许 commit」纪律又不伪造干净状态做的取舍。
- 白名单是**显式**的：这批 commit 之后门才真正比较；若 L0 发现还有别的故意删除/漂移没登记，按同格式补一行并写理由。
- 未修（超边界）：`archive/README.md:69,73` 仍写 fork 在 `pi-session-lock/lib/fork.mjs`（archive 只读留档，不属本 lane 边界）；
  `sessions.md` 由 refresh 重写（会话快照自然变化，非逻辑改动）。
- 未在本机跑 `pi-wechat-gateway install`（会动真实 systemd 单元）；CI 里的 monorepo 门只在无快照形态验证过 SKIP 语义。
