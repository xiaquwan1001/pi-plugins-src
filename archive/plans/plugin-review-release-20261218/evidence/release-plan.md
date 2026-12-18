# 发版前读数（2026-12-18）

- 修复批 commit：3492efa（9 包内容变化：8 包 README + pi-reload-queue 源码/测试/README；另 scripts/docs 为仓级文件不随 npm 发）。
- 版本映射见 PLAN.md §1；kit 0.6.2 仅 README 变化，消费方保持 pin 0.6.1。
- 预期门：verify --tests 全绿、check-catalog PASS、release-face --offline PASS、publish 后 --content 全过。
