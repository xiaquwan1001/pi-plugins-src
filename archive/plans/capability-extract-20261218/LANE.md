# LANE —— capability-extract-20261218

- 阶段：全部完成 — A/B/C/D + 首轮 reviewer FAIL（P0=2/P1=2/P2=8）已修 + 复查 reviewer PASS-WITH-NOTES（P0=0/P1=0）；已 commit `dc2f0d4` 并双推到 origin/ustc（PI_SNAPSHOT_SKIP=1 跳过旧门）。
- 允许面：见 `expected-paths.txt`（各 lane 子集；子代理只改自己 lane 的写面）。
- 收口判据：`bash .pi/plans/capability-extract-20261218/gate.sh` 退出 0；`g5` legacy 按 PLAN 收紧且 violations=0；各包测试与 typecheck/catalog/registration/contract 绿；旧门封存不作为放行条件。
- 子代理：A=`47129cf0`（完成）/ B=`f00aff47`（完成）/ C=`0a89c33c`（完成：pi-source-gate 17 用例，legacy 清空）/ D=`e81cdc70`（进行中）。
