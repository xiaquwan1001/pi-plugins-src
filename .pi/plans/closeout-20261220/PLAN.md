# closeout-20261220 —— 决策收口 / wake 实现 / 版本漂移 / 回调 / 自动状态框架 / D1 演练

**状态**：done（2026-12-20 收口，见 SUMMARY.md）
**基线**：`~/pi-plugins` HEAD `514230c`（工作树干净，双远端同步）
**上游依据**：`.pi/plans/wake-mechanism-r1/evidence/reviewer-report.md`（D1/P1-1/P2-1..5）、`/home/xuqianhui/pi-hub/.pi/plans/keepalive-impl-r1/`、任务板 `t-20261219-eb8d38`。

## 用户裁定（本轮执行口径）

- **D1**：未知 id 双保险选**复用现有框架、减少定义膨胀**：`POST /v1/sessions` additive `resumeOnly:true`（不新增 `/v1/sessions/:id/wake` 端点）；同步协定文档与 Q3 边界说明。
- **P1-1**：按 reviewer 推荐（a）：把 A §9 Phase 1 三项硬化（hub 行 cwd 真源 + `cwd_mismatch`、`no-drain-progress`、pump/cli 暴露并 await `wake` 汇总）并入 B §4.2 P1 验收/阴控；并按逻辑简单化口径写死 `truncated` 处理。
- **P2**：按逻辑简单化处理（补 `spawn-hour-cap` 到拒绝词表；补 resume 场景 boot-brief 沉默一句；时间敏感读数标采样时刻/不当绝对结论；清理 gate 脚本重复参数）。
- **hub 重启**：等协同机制彻底完成以后，由 hub 侧执行 update 脚本（update 会自动拉起中断的会话）；本轮只写通知，不重启 hub。
- **D1 演练**：用户已批准受控演练（隔离临时目录；是否动生产真机由父会话按结果另报）。
- **版本漂移**：修复（`pi-auto-core` 0.4.0 本地未发布 + 消费方依赖 ^0.4.0 已改但 npm 仍为旧依赖），本轮做版本/测试/登记与可发布准备（发布/安装由父会话按发布规则收口）。
- **任务板待办**：`t-20261219-eb8d38`（pi-taskboard 回调通知）可做。
- **全局自动状态**：规划草案并设计框架（只读调研/设计，落计划目录）。

## lane 表（文件互斥；报告写 `.pi/plans/closeout-20261220/LANE-m*.md`）

| lane | 角色 | 写面（只许改这些） | 任务 | gate |
|---|---|---|---|---|
| **m1** | worker | `.pi/plans/wake-mechanism-r1/**`（文档/lane 脚本/gate 小修）、`.pi/plans/closeout-20261220/LANE-m1.md`、`/home/xuqianhui/pi-hub/.pi/plans/keepalive-impl-r1/NOTICE-wake-restart.md`（仅新通知文件） | 把 D1/P1/P2 裁定写进 `PLUGIN-WAKE-DESIGN.md`/`HUB-WAKE-AGREEMENT.md` 并保持 gate 绿；写 hub 重启通知（机制彻底完成后由 hub 侧跑 update 脚本） | `bash .pi/plans/closeout-20261220/gate.sh --lane m1` + `bash .pi/plans/wake-mechanism-r1/gate.sh` |
| **m2** | worker | `pi-taskboard/src/wake-offline.mjs`、`pi-taskboard/src/pump.mjs`、`pi-taskboard/src/cli.mjs`、`pi-taskboard/test/wake-offline.test.mjs`、`pi-taskboard/test/pump*.test.mjs`（如有）、`pi-taskboard/CHANGELOG.md`、`.pi/plans/closeout-20261220/LANE-m2.md` | 实现 wake Phase 1 硬化：cwd 真源取 hub 行 + `cwd_mismatch`；`no-drain-progress` 防循环；pump/cli 暴露并 await `wake` 汇总；`truncated` 简单化兜底（不误 POST；按文档口径单条/翻页）；补正/阴控测试 | `bash .pi/plans/closeout-20261220/gate.sh --lane m2` |
| **m3** | worker | `pi-auto-core/package.json`、`pi-auto-{bg,boot,timer,lease}/package.json`、`pi-auto/package.json`、`pi-agent-handoff/package.json`、`pi-mailbox/package.json`、`pi-taskboard/package.json`（仅版本/依赖，不动源码）、根 `package-lock.json`、`registry.tsv`、相关 `CHANGELOG.md`、`.pi/plans/closeout-20261220/LANE-m3.md` | 修复版本漂移：确认 core 0.4.0 可发布；消费方版本按 semver patch/minor 抬升以匹配 ^0.4.0（避免与已发布旧依赖冲突）；跑各包测试/contract/g5/typecheck；登记 registry（发布前不伪称已发，可标「待发布」；父会话随后发布安装） | `bash .pi/plans/closeout-20261220/gate.sh --lane m3` |
| **m4** | worker | `pi-taskboard/src/core/callback*.mjs`（新）、`pi-taskboard/src/core/{tx,notify,tasks-write,lifecycle}.mjs`（仅接线）、`pi-taskboard/extensions/pi-taskboard.ts`（如需配置面）、`pi-taskboard/docs/**`、`pi-taskboard/test/callback*.test.mjs`、`pi-taskboard/README.md`、`pi-taskboard/CHANGELOG.md`、`.pi/plans/closeout-20261220/LANE-m4.md` | 完成 `t-20261219-eb8d38`：回调契约文档 + 配置入口；create/claim/done（及必要 progress/fail/block）事件回调；失败隔离不阻断主流程 + 审计；超时/重试幂等；单测成功/失败/重试/阴控；不改 package.json/registry/锁定文件 | `bash .pi/plans/closeout-20261220/gate.sh --lane m4` |
| **m5** | researcher | `.pi/plans/auto-state-framework-20261220/**`、`.pi/plans/closeout-20261220/LANE-m5.md` | 只读盘点全局自动状态 `~/.pi/agent/state/auto/**`（session/timers/bg/waiting/next/takeover/heartbeat/boot 等）现状与问题，输出 `PLAN.md` + `FRAMEWORK.md` 草案（分层/真源/生命周期/GC/迁移/观测/验收）；不写生产状态、不改代码 | `bash .pi/plans/closeout-20261220/gate.sh --lane m5` |
| **m6** | researcher | `.pi/plans/d1-drill-20261220/**`、`.pi/plans/closeout-20261220/LANE-m6.md`，临时目录仅 `/tmp/**` | 执行用户已批准的 D1 受控跨仓演练：隔离临时 HOME + 本地 hub 单进程 + plugin 侧流程（优先用现有 hub/plugin 源码与 gate/夹具），覆盖 reap→pending→resume 同 id→drain 一次；只做隔离演练，不改生产 hub/不写生产 state/不重启 systemd；报告 `rc`、证据、残余风险 | `bash .pi/plans/closeout-20261220/gate.sh --lane m6` |

## 硬约束

- 每 lane 只改自己写面；不改其他 lane 文件；不改本 PLAN/gate 结构（write surface 内的 leg 修复仅由 m1 做，且不得放水）。
- 不 commit/tag/push；不重启 hub / 不动 systemd / 不写生产 `~/.pi/agent/state`（D1 隔离临时目录除外）；不伪造读数。
- 报告必须含正控 + 阴控记录、命令读数与 `gate 退出码：0`；未完成项写清残留。

## 验收

1. 各 lane `bash .pi/plans/closeout-20261220/gate.sh --lane <mN>` rc=0。
2. `bash .pi/plans/wake-mechanism-r1/gate.sh` FAIL=0；`gateplan check .pi/plans/closeout-20261220` FAIL=0。
3. 父会话汇总后按发布规则收口（commit/tag/双推/发版/安装/任务板状态）。
