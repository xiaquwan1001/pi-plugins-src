# l7 — pi-auto 后台命令与原包体（REPORT §2.1 / §4.1）
## 改动
- `src/session/bg.ts` cancel：`job.pid > 1` 才 `process.kill(-pid)`（-1 取反 = kill(1)、0 = 打自己进程组）；`src/contract/bg.ts` `readJobs()` 丢弃 pid 非数字/≤1 的脏条目（`child.pid ?? -1` 的 -1 就是「起进程失败」占位）。
- `test/pi-auto.test.mjs` 新增 1 例：索引写 pid=-1/0/1 ⇒ `readJobs()` 空、cancel 零 `process.kill`（spy `[]`）；正常 pid ⇒ 恰好 `[[-pid,"SIGTERM"]]`（收尾真 kill 清进程组）。
- `package.json` `files` 去掉 `test`：41 文件/463.5 KB → 37 文件/345.1 KB，pack 不再含 `test/schedule.test.sh`；本仓 package.json 归本 lane 独占（l8 未碰）。
- 未动版本号/CHANGELOG（收口归 L0）；除脏 pid 守卫外源码行为零变更。
## 测试尾巴
```
ℹ tests 67 | ℹ pass 67 | ℹ fail 0
pi-auto: import ok, default = function
npm notice total files: 37（pack --dry-run 无 test/ 行）
```
## gate + commit
`timeout -k 5 600 bash .pi/plans/plugin-audit-20261206/gate.sh --lane l7` ⇒ 退出码 0，SUMMARY pass=4 fail=0 skip=0（bounds/target/target:pack/tests）。
`0d74123 fix(l7): auto_bg 不再对 pid ≤ 1 的脏条目发信号；npm 包去掉 test/`（ahead=1，工作区干净，4 文件）
## 未决项
- bg.ts 循环内 `job.pid > 1` 是第二层防御（`readJobs()` 已过滤，正常路径不可达），无独立用例能打到。
- `child.pid ?? -1` 保留：spawn 拿不到 pid 时该 job 被 `readJobs()` 过滤 ⇒ 完成唤醒丢失（既有边界，工单未要求改）。
- 真机 pi/TUI 未启动（本 lane 无用例需要真 pi，无 77 SKIP）。
