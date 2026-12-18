# LANE —— session-registry-20261218

- 阶段：lane A 完成（新包 0.1.0 + 接线 + docs/gates）；lane B 完成（消费方迁移 + contract-check）；S 收口完成：全门绿（pass=7 fail=0）、G5 legacy 收紧、settings.packages 已加新包、README/sessions 已 refresh；reviewer PASS-WITH-NOTES（P0=0/P1=0/P2=5，5 条 P2 已修并重跑 gate 绿）；已准备 commit。
- 允许面：见 `expected-paths.txt`（含 supervisor 裁定追加的 `scripts/ci-matrix.json`）。
- 收口判据：`bash .pi/plans/session-registry-20261218/gate.sh` 退出 0（PASS 7）；`bash tools/verify.sh` 全绿；`node pi-mailbox/bin/contract-check.mjs` 33/0；reviewer PASS。
- 子代理：A=`d8cfea04`（完成，25 tests）/ B=`8879c935`（完成，mailbox 141 / peer 61 / wechat 93）/ reviewer=`5d21bb20`（PASS-WITH-NOTES，P2 已闭环）。
