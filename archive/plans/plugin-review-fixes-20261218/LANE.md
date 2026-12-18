# LANE —— plugin-review-fixes-20261218

- 阶段：A/B/C/D 四条 lane 完成并本地收口；reviewer PASS-WITH-NOTES（P0=0/P1=0/P2=2）；已本地 commit（未 push/publish）。
- 依据：`PLAN.md` §1 处理决定 + `evidence/audit-baseline.md` + `REPORT.md`。
- 允许面：见 `expected-paths.txt`。
- 收口判据：`bash .pi/plans/plugin-review-fixes-20261218/gate.sh` 退出 0（SUMMARY pass=11 fail=0 skip=0）；`bash tools/verify.sh` 11/11 PASS；reviewer 复核 PASS-WITH-NOTES。
- 子代理：A `d19b6d37` / B `943d826d` / C `f609d101` / D `89da00a2`（4 lane 并行）；reviewer `6b330611`。
- 产物：`REPORT.md`、`C-write-guard.md`、`evidence/audit-baseline.md`、`gate.sh`、`legs/a1..s1`。
- 残余：见 `REPORT.md` §4（版本 bump+publish 待办、reload-queue 遥测上线后复读、reviewer 两条 P2 提示、P3 盲区、write-guard 可选后续）。
