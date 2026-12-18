# LANE —— plugin-boundaries-20261218（B1–B3）

## 状态

- 阶段：B1/B2/B3 已完成并本地 commit（未 push）；gate 收尾 PASS（退出码 0）。
- 依据：`PLAN.md` §3.1/§3.2/§3.2-附/§5；`docs/ownership.md` §5；父会话规则 33 推荐裁定 + 本轮追加授权（仅本地 commit；修 taskboard 时间炸弹）。

## 边界与改动文件

允许面：`pi-peer-agent/**`、`pi-mailbox/bin/contract-check.mjs`、`docs/ownership.md`、`.pi/plans/plugin-boundaries-20261218/**`；
父会话追加授权：`pi-taskboard/test/features.test.mjs`（仅时间炸弹夹具日期）。

实际改动：
- `pi-peer-agent/src/state.mjs`（pickReusablePeer / reuseDeliveryId / deliverViaMailboxSend）
- `pi-peer-agent/src/spawn-api.mjs`（复用判据传 cwd realpath + 排除集）
- `pi-peer-agent/test/reuse.test.mjs`（阳/阴用例 + 投递 argv/幂等键断言）
- `pi-mailbox/bin/contract-check.mjs`（C33 hub resolver 对拍 + 常量对拍 + 注释登记）
- `docs/ownership.md`（path:line 对齐 + §5 去内部计划路径/写明裁定落地）
- `pi-taskboard/test/features.test.mjs`（timeliness 夹具改明确未来 2030 日期）
- `.pi/plans/plugin-boundaries-20261218/REPORT.md`、`LANE.md`（本目录）

## 命令与读数

| 命令 | 结果 |
|---|---|
| `cd pi-peer-agent && npm test` | PASS 59/59 |
| `node pi-mailbox/bin/contract-check.mjs` | PASS pass=33 fail=0 |
| `bash tools/verify.sh` | PASS 11/11（prepublish-scan block=0 advisory=136） |
| `cd pi-taskboard && npm test` | PASS 66/66 |
| `rm -rf /tmp/r16-snap && bash scripts/export-public-snapshot.sh /tmp/r16-snap` | PASS：`block=0 advisory=71 => ok` / `OK：快照干净（5.3M，401 文件）` |
| `bash ~/pi-hub/.pi/plans/dispatch-r16/gate.sh --lane plug-bound` | PASS：退出码 0，`SUMMARY pass=6 fail=0 skip=0 lane=plug-bound` |

## 产物

- `/home/xuqianhui/pi-plugins/.pi/plans/plugin-boundaries-20261218/REPORT.md`
- `/home/xuqianhui/pi-plugins/.pi/plans/plugin-boundaries-20261218/LANE.md`
- gate 退出码：0；产物 sha256 见 `~/pi-hub/.pi/plans/dispatch-r16/LANE-plug-bound.md`。
