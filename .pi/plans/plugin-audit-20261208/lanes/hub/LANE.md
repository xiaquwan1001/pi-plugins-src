# LANE hub — D4 依赖显式化（主人指针协议不再抄副本）

## ① 边界
只改：`~/pi-hub-suite/pi-hub/{src/session-owner.mjs, package.json, test/owner-attach.mjs, CHANGELOG.md}`、`pi-auto/README.md`。
未 git add/commit/stash、未 bump version、未发布、未跑仓级全量测试。

## ② 改动清单
- `session-owner.mjs:30,46` `REQUIRED_CORE_API=3` + `resolveCore()`（`createRequire(import.meta.url)` 同步 require ESM，core 无顶层 await）；`:47` 版本不匹配即 `core=null` = fail-open 到 spawn。
- `:53` 新导出 `CORE_STATUS`（`ok`/`api-mismatch(N)`/解析错误码）；`:60,62` `OWNER_TTL_MS`/`STATE_DIRNAME` 改由 core 给（原 `45_000` 常量删除）。
- `:74,76` `sessionKey`/`canonicalSessionPath` **就是** core 的函数（reference-identical）；`:79,84` `ownersDir`/`ownerPath` 薄包装（只补 hub 的 `AGENT_DIR` 默认值）。
- `:94` `readOwnerViaCli()`：core 解析不到 → `pi-session-integrity owner <session> --json`（退出码 3 也算正常）。
- `:126` `readOwner()` 只留 hub 视角：读指针 + `core.procStartTime`/`core.ownerAlive` 判活，翻成 reason（no-pointer/bad-json/bad-pointer/self/pid-gone/starttime-mismatch/stale-heartbeat/alive/cli/no-core）。hub 里已无 `createHash("sha256")`、无 `/proc/<pid>/stat` 解析（旧 `.pidAlive` 副本删除）。
- `:186` `findSessionFileById()` 的 owners/ 扫描收进 core 可用性判断。
- `package.json:38` `"dependencies": {"pi-session-integrity": "^0.5.0"}`。
- `test/owner-attach.mjs:40,90` 夹具改用插件 `tryClaimOwner` 生成指针（只有坏样本才在记录上打补丁）；`:107,111` 新增 2 条依赖判据；`:538-541` 坏样本副本链入 hub `node_modules`。
- `pi-auto/README.md:7-8` 启动面 = `pi-hub boot`（外部项目 `~/pi-hub-suite`，`boot-sessions.json`；本包只驱动自己所在会话）。
- `pi-hub/CHANGELOG.md:7` 新增 `## Unreleased` 段（含「0.5.0 未发 npm」提醒）。

## ③ 验收读数
- `bash .pi/plans/plugin-audit-20261208/gate.sh --lane hub` → **rc=0**，`SUMMARY pass=5 fail=0 skip=0 fast=0 lane=hub`；S 段 `OWNER-ATTACH: OK (32 passed)`。
- 阴性控制（`cd ~/pi-hub-suite/pi-hub && node test/owner-attach.mjs`，均在还原后复跑绿）：
  - 基线 rc=0（32 passed）；NC-A 把 `sessionKey` 内联成 hub 的副本 → **rc=1**（`FAIL 依赖：…key 函数就是插件导出的那一个`，`Expected "actual" to be reference-equal to "expected"`）→ 还原 rc=0；
  - NC-B `REQUIRED_CORE_API=4` → **rc=1**（13 FAIL，`CORE_STATUS=api-mismatch(3, want 4)`；attach 用例同时红 = 真 fail-open 到 spawn）→ 还原 rc=0；
  - NC-C hub 判活写坏（`alive: true`→`alive: false`）→ **rc=1**（9 FAIL）→ 还原 rc=0。
  - 既有坏样本自证保留在套件内（副本里改坏判活 ⇒ probe 必须 NOT ATTACHED）。
- `node test/check-syntax.mjs` → `86/86 files ok`；`npm ls pi-session-integrity` → `0.5.0 -> ../../pi-plugins/pi-session-integrity`。

## ④ 解析方式理由 / 跨 lane / 风险
- 选 **`^0.5.0` + 运行时 `createRequire`（CLI 兜底）**，不用 `file:`：hub 是独立发布包（`publishConfig.access=public`），`file:/home/xuqianhui/…` 会随 tarball 进消费者机器、别处装不上。本机链接是 `npm install --no-save <pi-plugins 检出>`（`package.json` 不留绝对路径）。
- 风险 1：`pi-session-integrity@0.5.0` 尚未发到 npm（registry latest=0.3.0），本轮不发布 ⇒ 发布前别人 `npm i pi-hub-server` 会 ETARGET（已写进 CHANGELOG）。
- 风险 2：判活归 core 后，非 Linux（无 `/proc`）`ownerAlive` 恒 false ⇒ attach 退化成 spawn（单写者仍成立，只丢只读跟随）；原 `kill(pid,0)` 分支属判活副本，按 D4 删除。
- 跨 lane：无。`pi-session-integrity/core.mjs` 只读（`CORE_API_VERSION=3` 未变）；D5.3 拆分时 `sessionKey`/`canonicalSessionPath`/`ownerPath`/`procStartTime`/`ownerAlive`/`DEFAULT_TTL_MS`/`STATE_DIRNAME` 必须留名 —— 后三个是本 lane 新增的消费面，split-si 的 gate 名单需补。
- 未越界：`--lane hub` 之外的红/绿一律未触碰。
