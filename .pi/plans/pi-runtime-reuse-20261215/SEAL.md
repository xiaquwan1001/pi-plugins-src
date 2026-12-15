# SEAL — 现场封存（2026-12-14，运行时复用调研 + 三 lane 拆分执行中）

给掉电/换会话后的接手者：先读本文件，再读 `PLAN.md` / `REPORT.md`。

## 1. 已落盘并推送（无需重做）

| 仓 | 远端 | 状态 |
|---|---|---|
| `/home/xuqianhui/pi-plugins` | GitHub + USTC 均 `d783326` | clean（以下是它里面的内容） |
| `/home/xuqianhui/work/pi-upstream` | **未推**（本地 commit `3c8a2cc`，基于 `2126569`；另有密封 ref `refs/seal/20261214-wip`） | 改动在 `packages/coding-agent/src/core/extensions/loader.ts`、`src/core/resource-loader.ts`、`test/extensions-cache-cwd.test.ts` |
| `/home/xuqianhui/work/pi-subagents` | 干净、未改 | lane B 只做量体 |
| `/home/xuqianhui/pi-hub-suite/pi-hub` | 干净、未改 | 只出提案 `lane-C/hub-stage0.md` |

pi-plugins 里的东西：
- `.pi/plans/pi-runtime-reuse-20261215/REPORT.md`（调研结论；§2 已订正扩展份额：**剔除实验 sudo≈1.4MB、pi-subagents≈21.5MB**）
- 同目录 `R2-hub-contract.md`（hub 契约审计）、`PLAN.md`（三 lane 边界/门/依赖）、`probes/`（15 个可复跑探针）
- `lane-A/`（pi 上游补丁 + LANE.md + gate-a.sh（PASS，5/5） + PR.md + ACCESS.md + patch）
- `lane-B/`（LANE.md 量体读数 + probe-ambient-child.mjs；B1 开关实现**未做**）
- `lane-C/`（LANE.md + gate-c.sh（PASS 7/7） + hub-stage0.md）
- 代码：`pi-session-integrity` 升 **0.8.0**（`(pid, instance)` 身份；commit `475fe52`；测试 70/70；`CORE_API_VERSION` 仍 3；**未发 npm**）

## 2. 在飞

- **reviewer（lane C 独立复核）**：workflow `69076f06-c23d-48dd-b6b1-62b1280e5bd3`，mission `817841e5`。
  回来后把 verdict 记到 `lane-C/REVIEW.md` 并回填 `lane-C/LANE.md`。
- 前一轮三 worker：A 完成（已并入 + 父会话补了 reload 窄清）；B、C 因网关 `APIConnectionError`/超时失败，
  C 由父会话本人做完，B 由父会话量体补完。

## 3. 待裁（卡在用户，不要自己动）

1. **npm 发布**：pi-session-integrity 本地 0.8.0，npm latest 仍 0.5.7（0.6/0.7/0.8 三条语义会一起上公网）。
2. **上游 issue**：`earendil-works/pi` 对未获 `lgtm` 的 PR 自动关闭 ⇒ 先开 issue 附 patch（`lane-A/PR.md` 有草稿）。
   仓 fork 可推（`xiaquwan1001/pi` 尚无 fork），但**未 fork、未推**。
3. **hub 阶段 0**（`lane-C/hub-stage0.md`）：`IDLE_MS` 600000→180000 必须**同时**给 SSE 路径加 `session.touch()`
   （现网 SSE 不 touch，否则会把「在看但没打字」的会话回收）；改完要 `systemctl --user restart pi-hub`（生产动作）。

## 4. 下一步最小动作（若接着干）

- lane B 的 B1 实现（`work/pi-subagents` 加 opt-in 开关，默认行为逐字不变）+ B2 的 pi-subagents 懒加载试验。
- 等上游 pi 补丁进（或本地 vendored patch）后，把 `probes/resprobe2.mjs` 的 4-cwd 读数复跑到 ≤150 MB。
- 再评估阶段 2（分片宿主 6–8 人日）。

## 5. 可复跑的锚点

```bash
bash ~/pi-plugins/.pi/plans/pi-runtime-reuse-20261215/lane-C/gate-c.sh   # 期望 rc=0 pass=7
bash ~/pi-plugins/.pi/plans/pi-runtime-reuse-20261215/lane-A/gate-a.sh   # 期望 rc=0 GATE A: PASS
~/tools/agent-mem-probe
```
