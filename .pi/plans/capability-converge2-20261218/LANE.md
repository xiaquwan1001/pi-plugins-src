# LANE —— capability-converge2-20261218

- 阶段：全部完成（A/B1/B2 并行 → C 串行 → reviewer PASS-WITH-NOTES → P2 修补 → 待 commit/发版）；本轮未 npm publish
- 决策：D1 L0 唯一库 = pi-plugin-kit（L1/契约出口允许依赖 kit）；D2 mailboxRoot 归 pi-session-registry#registryRoot；hub HTTP 层不动，只记 `HUB-HTTP.md`
- 允许面：见 `expected-paths.txt` 与 PLAN lane 表（子代理只改自己 lane 写面；root lock/catalog/registry/docs/gate 归 lane C）
- 收口判据：`bash .pi/plans/capability-converge2-20261218/gate.sh` 退出 0；`gateplan check .pi/plans/capability-converge2-20261218` 无 FAIL；`g5` 新 capability legacy=0；各包测试 + `verify.sh` 绿；reviewer 独立复核 PASS。
- 子代理：A=workflow `e95d0fec`（完成：taskboard 103 / wechat 94 / web-search 49 / ecosystem 21，gate rc=0）/ B1=workflow `ea3456e3`（完成：kit 62 / registry 25 / mailbox 141 + contract-check 33/0，gate rc=0；C3 判据与 registry.tsv kit 行已按父会话裁定更新）/ B2=workflow `d50e98e0`（完成：hub-client 17 / source-gate 17 / auto 194，gate rc=0）/ C=workflow `b3be1ee1`（完成：g5 capabilities=12 violations=0、catalog/registration/contract/verify 全绿；父会话补 `pi-wechat-gateway/src/main.ts` 的箭头 readJson→kit 并加 G5 箭头 pattern，wechat 94/94、g5 0 violations）

- reviewer：workflow `abc7b423`（完成：**PASS-WITH-NOTES** P0=0/P1=0/P2=7；父会话已修 P2-1 非法入参回归 + 补 kit 用例 62→63、P2-2/3/4/5/6/7 注释与文档/台账口径，并跑 `pi-plugins refresh`）

## 现状

- 基线：`1112981`（树干净）；gate 里 A/B1/B2/C 腿当前为待实现状态（预期红），E 腿应绿。
- lane C 读数（2026-12-18）：`gate.sh --lane C` rc=0（C1/C2 PASS）；g5 capabilities=12 violations=0（path-json-io legacy=[]；旧实现 1112981 注入临时 root 阴性控制 rc=1/11 violations，当前仓 rc=0）；catalog PASS 20 workspace；registration PASS rows=99 packages=20；contract pass=33 fail=0；release-face --tests pass=20 fail=0（kit 用例 62，其余不变）；verify.sh SUMMARY pass=12 fail=0；gateplan check FAIL=0 WARN=0。
- lane C lock 读数：`npm install --package-lock-only --ignore-scripts` 后 lock 去掉 web-search/mailbox/registry/hub-client/source-gate/auto/ecosystem 的旧嵌套 kit；0.6.5 消费方 scoped `npm ls` rc=0 全部解析到 workspace kit@0.6.5（全局 npm ls 仍因保留旧 pin 的包报 invalid/ELSPROBLEMS，属预期待发版）。
