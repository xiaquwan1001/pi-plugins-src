# l3 — pi-session-lock：claim 死锁回收改 rename 抢占

**改动**（`core.mjs` 新增 `takeOverDeadLock()`，`claim()` 死锁分支改调它）：旧写法「判 dead → `rmSync(dir,recursive)` → 重试 mkdir」在两个进程同时回收时，后手会删掉先手刚 `mkdir+writeFileSync(owner.json)` 的活锁 ⇒ 双方都返回 `owned`。新：`renameSync(dir, <dir>.reclaim.<pid>.<rand>)` 同一把死锁只有一方能赢，赢家删归档后由下一轮 mkdir 认领；输家不删任何东西、直接进下一轮（3 次上限与 fail-open 不变）。另加 ABA 防护：rename 后复核**归档里**的 owner，不是 dead 就原样 rename 回原位再让位（放不回才 `unknown`，不认领）。`CLAIMED`/`release` 语义、导出面、`CORE_API_VERSION=1` 均未变。为什么：REPORT §1.3（`core.mjs:241-258`）。

**用例** `test/reclaim-race.test.mjs`（+ 子进程 `test/reclaim-race-child.mjs`，已加入 `test/run.mjs`）：20 轮 × 两个子进程经 barrier 同时 claim 同一把已死锁，每轮断言恰好一个 `owned`、另一侧 `conflict`/`unknown`、盘上 `owner.json` 仍是赢家、无 `.reclaim.` 残留；阴性对照①同一把活锁两侧都只能 `conflict` 且 owner.json 不被改写；阴性对照②ABA（一次性 `fs.renameSync` 钩子把活锁塞进「判死后、rename 前」窗口）⇒ 必须 `conflict` 且活锁原样回位。**改坏就红已验证**：把 `core.mjs` 换回 HEAD 版 → 4/20 轮两侧都 `owned`、ABA 两条 FAIL、退出码 1；修复版 20/20 PASS。e2e 的 77 SKIP 语义未动。

**gate** `timeout -k 5 600 npm test` → 退出 0：
```
TWO-PROCESS: OK
pi-session-lock test: 8 ok, 0 skipped(77), 0 failed
```
**commit** `fef3df2`（工作区干净、ahead=1、改动全在本仓 6 个文件内）

**未决**：① 归档目录只在「rmSync 失败/放不回去」时残留 `.reclaim.*`（`peek`/`prune` 都不认它），本次未加清扫；② 若真有第三方在「放回失败」的那个微秒窗口内重建锁目录，仍只报 `unknown`（fail-open，不认领，已写进注释）；③ REPORT §4.7「`Unreleased` 并入 0.7.1」属 L0 收口，本 lane 只往 `Unreleased` 追加了一条。
