# 终复核 2（P0 修补复验）— split-layers-next-20261219

- 复核人：独立 reviewer 子代理（不在产出方内）
- 仓库：`/home/xuqianhui/pi-plugins`，HEAD `46533e3`，工作树含未提交 L1/L2/L3 + P0 补丁
- 复核对象：`pi-session-integrity/src/core-loader.mjs` 的 `ensureKitRuntime()` 补丁（针对 `final-review.md` 唯一 P0-1）
- 结论：**PASS**（无 P0、无 P1；2 条 P2 记录性说明；**建议进入收口**）

---

## 1. 写面与改动最小性（亲自核对）

`git status --porcelain -uall` = 14 个已改 + 3 个旧 evidence + 19 个新文件（taskboard core/state/tx/tasks/board、kit src 9 模块、web-search providers 9 文件），与本轮 task 描述的既有写面一致；**本轮补丁只落在 1 个文件**：`pi-session-integrity/src/core-loader.mjs`（无其它越界写入；无 `node_modules/`、无 lockfile、无 `.pi` 新产物以外的写入）。

`git diff pi-session-integrity/src/core-loader.mjs`（+8/-2，全部在 `ensureKitRuntime()` 及其注释）：

```diff
     for (const name of ["index.mjs", "package.json"]) fs.copyFileSync(path.join(kitDir, name), path.join(dest, name));
+    fs.cpSync(path.join(kitDir, "src"), path.join(dest, "src"), { recursive: true });
```
+ 注释由「kit 的两个文件」改为「kit 整张图（index.mjs + package.json + src/ 递归）」，并写明漏 `src/` 的后果（barrel 解析不到 `./src/*.mjs`）。

判定：**最小改动**（1 条语句 + 注释），位置正确（在 copy 循环之后、`try` 块内，失败仍走既有「让 import 自己报错」口径），未触碰 `coreGraph()` / `runtimeCorePath()` / `loadCore()` / `importRuntimeModule()`。

## 2. 亲自复跑（全部自跑，未采信自报）

| 命令 | 实测结果 | 期望 | 结论 |
|---|---|---|---|
| `npm --prefix pi-session-integrity test` | `tests 72 / pass 72 / fail 0 / skipped 0` | 72/72 pass 0 fail | ✅ |
| `bash tools/verify.sh --tests` | `SUMMARY pass=14 skip=0 fail=0 mode=full` | 14/0/0 full | ✅ |
| `bash tools/verify.sh` | `SUMMARY pass=12 skip=0 fail=0 mode=fast` | 12/0/0 fast | ✅ |
| `node tests/contracts/contract-check.mjs \| tail -1` | `SUMMARY pass=34 fail=0` | 34/0 | ✅ |
| `node tools/boundary-gates.mjs g5` | `G5 capabilities=21 violations=0` | 21/0 | ✅ |

`pi-session-integrity` 中此前红的 3 例（reload-cache / runtime 装载相关）已恢复绿；`reload-cache.test.mjs` 的端到端用例（临时包树 + `node_modules/pi-plugin-kit` symlink → 扩展 `.ts` 经 jiti 载入 → 改 `core.mjs` 后 reload 报版本闸）是真实覆盖 `ensureKitRuntime()` 的用例，现完整通过（`core.mjs 改了以后，重新加载扩展必须读到新文件` ✔）。

## 3. 是否仍有 runtime 副本遗漏（穷尽检查）

- 全仓复制 kit 的代码路径只有两处：`pi-session-integrity/src/core-loader.mjs:47`（本次修复）与 `pi-session-integrity/test/reload-cache.test.mjs:120`（测试夹具，已 `cpSync` 整张 `src`）。无 shell/脚本 vendoring（`grep -rln "cpSync|copyFileSync" --include=*.sh` 0 命中）。
- `resolveStateDir()`：只用 kit 的 `agentDir()`，在**源码树**里通过本包 `node_modules` 解析（`:20` 顶层静态 import），不经过 runtime 副本 ⇒ 无需再搬 kit。
- `importRuntimeModule()`：从 `runtimeDir/src/<rel>` 载入 `guard.mjs`/`commands.mjs`；它们 `import ... from "pi-plugin-kit"`，解析从 `runtimeDir/src/` 向上走到 `runtimeDir/node_modules/pi-plugin-kit`（本次 `cpSync` 建的就是这个目录，`package.json` 的 `exports` 仅暴露 `.` 与 `./package.json`，barrel 内部用**相对** `./src/*.mjs`，不受 exports 限制）⇒ 链路闭合，无需额外搬 `src`。
- 其它消费方（`pi-taskboard`/`web-search`/`pi-auto*`/`pi-mailbox`/`pi-session-registry`/`pi-plugins-ecosystem` 等）全部按 npm 包正常 `import "pi-plugin-kit"`，走 workspace/`node_modules`，不复制文件 ⇒ 无「只复制 index.mjs」的旧假设残留（`grep -rn "pi-plugin-kit"` 全量核对）。
- 向后兼容：若解析到旧版自包含 kit（无 `src/`），`cpSync` 抛 ENOENT 被 `try/catch` 吞掉，`index.mjs` 自身可用；新版（有 `src/`）走新分支。降级口径正确。

## 4. Findings

- **Correct**：`pi-session-integrity/src/core-loader.mjs:47` 精确、最小，语义与 `coreGraph()` 的「搬整张图」注释口径一致；`try/catch` 口径未放宽；无新增 import/依赖（`node:fs` 已引入，`cpSync` 自 Node 16.7+，包 `engines` ≥22.19.0）。
- **Finding（P2）**：`ensureKitRuntime()` 用 `cpSync` 覆盖式写入，不清理 `runtime/node_modules/pi-plugin-kit/src/` 中已被上游删除的文件（kit 的 `src/` 变动不改 `core-<hash>` 哈希，同一副本目录会被原地刷新）。影响：仅当 kit 删除某个 `src/*.mjs` 时副本里留旧文件，而 barrel（同步刷新）不会再 re-export 它，实际不可达。**无需本轮修**；如要收紧，后续可在 `cpSync` 前 `fs.rmSync(dest/src, { recursive: true, force: true })` 或把 kit 内容并入哈希。
- **Finding（P2）**：`ensureKitRuntime()` 在每次 `loadCore()`（含 `/reload`）都做一次 `src/` 递归拷贝（9 个小文件），属可忽略开销；仅在运行时目录为只读文件系统时静默失败（既有口径）。仅记录。

无 P0、无 P1。

## 5. 最终 verdict 与收口建议

**verdict = PASS**（P0-1 已真正消除；复跑全绿；无新回归；无其它 runtime 副本遗漏）。

**建议进入收口**：可执行版本 bump / CHANGELOG / 回填 / commit / 双推 / 发版。收口前需注意的两点（非阻塞）：
1. `pi-plugin-kit` 从自包含变异为 barrel 是**打包面变化**（新增 `src/` 子路径、`files` 已含 `src`），发版时 CHANGELOG 要写明；`package.json` 的 `exports` 只有 `.` 与 `./package.json`，勿在收口时误加 `./src/*` 的公开导出面。
2. 版本号建议落 `pi-plugin-kit` 0.6.10（或按仓库既有 bump 口径）与 `pi-session-integrity` 补丁位（改了 `src/core-loader.mjs`）；按 `release-face` 门禁（`verify.sh --tests` 的 `release-face --tests`、`G3` 均绿）同步 registry。
