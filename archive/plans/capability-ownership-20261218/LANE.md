# LANE —— capability-ownership-20261218

- 阶段：A/B 两 lane 完成；reviewer PASS-WITH-NOTES（P0=0/P1=1/P2=5，P1 与可修 P2 已在本轮修复并重跑门）；已本地收口。
- 依据：`PLAN.md`「能力归属口径」+ 2026-12-18 实测（sendUserMessage 6 处 / renameSync 12 文件 / audit 包装 6 份 / hub 端点 4 份）。
- 允许面：见 `expected-paths.txt`。
- 收口判据：`bash .pi/plans/capability-ownership-20261218/gate.sh` 退出 0（pass=8 fail=0）；`bash tools/verify.sh` pass=12 fail=0；reviewer PASS-WITH-NOTES。
- 子代理：A 750b54d9（worker）/ B 853615b4（worker）/ reviewer 2f6c8a38。
- 产物：`docs/capabilities.md`、`tools/boundary-gates.mjs`（G5）、`tools/verify.sh`、`pi-plugin-kit/{index.mjs,test/primitives.test.mjs,README.md,CHANGELOG.md}`、4 处 audit 包装迁移、`registry.tsv`（kit 用例 53）、`REPORT.md`。
- 残余：见 `REPORT.md`「不做/后续」。
