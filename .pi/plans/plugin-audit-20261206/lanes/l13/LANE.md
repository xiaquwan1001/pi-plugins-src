# l13 — pi-session-lock：认领原子发布 + 放回前查目标位（p2-3 / p2-4）

**p2-3（`core.mjs` `claim()` 新增 `publishLock()`）**：旧写法 `mkdir(dir)` + `writeFileSync(dir/owner.json)` 两步，并发 claimer 会读到「目录在、owner 缺失」→ 返回 `unknown`，而扩展对 `unknown` 是 fail-open ⇒ 微秒级双写。现在 `mkdir(<dir>.tmp.<pid>.<rand>)` → 写 `owner.json` → `rename(tmp, dir)`：目标位要么不存在（rename 成功），要么是一把**完整**锁（`EEXIST`/`ENOTEMPTY`）⇒ 输家拿 `conflict`。目标已存在时先 `existsSync`（Linux 上 rename 到空目录会成功=替换，不能靠它挡残留）；`.tmp.*` 不以 `.lock` 结尾（`peek`/`prune` 不认），`finally` 里必清。兜底：`owner.json` 缺失且目录 mtime >60s 的历史残骸走 `takeOverDeadLock(dir,{ownerlessStaleMs})`（归档复核也跟着按 dead），新鲜的仍 `unknown`（可能是别人进行中的认领）。`OWNERLESS_STALE_MS` 与 `pruneLocks` 共用。

**p2-4（`takeOverDeadLock()` 放回分支）**：rename 前 `fs.existsSync(dir)`，目标位已回来（哪怕只是空目录）⇒ 放弃还原、返回 `stolen`（`claim` 报 `unknown`，fail-open），活锁归档留在原地当惰性垃圾（`reason` 带归档路径，不删任何活锁）。

**用例**：`test/core.test.mjs` 新增 4 条（新鲜 owner 缺失→不许 owned、>60s→可回收 owned、`.tmp.*` 不被 `peek`/`prune` 误认、放回遇目标已存在→`unknown`+空目录未被顶掉+活锁仍在归档）；`test/publish-race.test.mjs` + `publish-race-child.mjs`（已入 `run.mjs`）：5 轮 × 两子进程 barrier + 打在写 `owner.json` 上的 150/300ms 延迟，断言恰好一个 `owned`、**输家是 `conflict` 而非 `unknown`**、盘上 owner 是赢家、无 `.tmp.` 残留。既有 20 轮 reclaim-race 未改弱（仍 20/20）。

**改坏就红（/tmp 副本上逐条实测、还原后全绿）**：A 去掉 `publishLock` 的 `existsSync` 前置 → 「新鲜 owner 缺失」FAIL；B 去掉 claim 的过期兜底 → 「>60s 可回收」FAIL；C 换回两步发布 → publish-race 5/5 FAIL（输家全 `unknown:owner.json missing or malformed`）；D 去掉放回分支的 `existsSync` → 「放回 stolen」FAIL。

**gate**：`bash gate.sh --lane l13` → **exit 0**，`SUMMARY pass=3 fail=0 skip=0`（bounds commits=1 files=7 / target / tests）。`npm test` → `9 ok, 0 skipped(77), 0 failed`。注意：gate 内部 `npm test` 实测约 124 s（e2e 会 spawn 真实 `pi --mode rpc`），任务里给的 `timeout -k 5 60` 会在测试中途被 SIGTERM（124），改用 `timeout -k 5 300` 才跑完。

**commit** `fe45b49`（工作区干净、ahead=1、7 个文件全在本仓；`CORE_API_VERSION=1` 与导出面未动）

**未决**：① 若第三方在「`existsSync` 与 rename」之间重建空锁目录，rename 仍会替换它（Node 无 `RENAME_NOREPLACE`）——本仓的发布路径不再产生空目录，故只对旧版/外部 mkdir 残留理论存在；② `.tmp.*`/`.reclaim.*` 残留只有发布方自清，没有独立清扫入口（`prune` 按设计只认 `.lock`）；③ `README`/`CHANGELOG` 只往 `Unreleased` 追加，版本号收口归 L0。
