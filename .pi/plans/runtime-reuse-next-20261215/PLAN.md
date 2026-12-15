# PLAN — 运行时复用下一批（2026-12-15）

上游：`../pi-runtime-reuse-20261215/{SEAL.md,PLAN.md,REPORT.md,lane-{A,B,C}/LANE.md}`。
本批只做 SEAL §4「下一步最小动作」与各 lane「未做/遗留」里的非人工项；用户门（npm 已发 0.8.0 完成；
上游 issue/PR 稿、hub 阶段 0 生产重启）仍留在用户侧，本批不动。

| lane | 归属 / 仓（绝对路径） | 文件域（互斥） | 交付 / 验收门 |
|---|---|---|---|
| **B2** | `work/pi-subagents`（fork 可推，本批只本地 commit 不 push） | 该仓 `index.ts`、`src/**`、`test/**`、`docs/**`；**禁**碰 `~/.pi/agent/**` 安装产物 | 懒加载瘦身：`probes/oneext` 口径单扩展边际比基线降 ≥15 MB（对应剔除份额 21.5→≤5 MB 目标）；typecheck + 单测不新增失败；`lane-B2/gate-b2.sh` 三态 |
| **B3** | 只写本目录 `lane-B3/**`；`work/pi-subagents` 与 `~/.pi/agent/git/...` 只读 | `lane-B3/**` | `ambientExtensions=on` 同 cwd 父/子并发副作用验证（mailbox/pi-auto/guard 指针）+ 5 s `session_start` 按扩展拆解；探针 + `LANE.md` 读数；`gate-b3.sh` |
| **C2** | `pi-plugins/pi-session-integrity`（只改该包） | `pi-session-integrity/**` | REVIEW 遗留两项：`clearClaim` 无 token 多候选歧义 + 实例值规范化折叠告警；新增测试 + 旧码阴性对照；全量测试绿；`gate-c2.sh` |
| **A2** | 只写本目录 `lane-A2/**` + `../pi-runtime-reuse-20261215/lane-A/PR.md`；`work/pi-upstream` 只读（可用其已构建 dist） | `lane-A2/**`、旧 lane-A/PR.md | 用真实 12 扩展集在打补丁的 `work/pi-upstream/packages/coding-agent/dist` 上复跑 4 cwd PSS 与 moduleLoads（未打补丁对照 = 安装版 1.10.0）；更新 PR 读数；`gate-a2.sh` |

依赖：四 lane 文件域互不重叠，可并行。资源：只跑 node 探针/单测，**不申请 slots**，不起安卓动作。
复核（规则 7）：B2/C2 产出后各派产出方之外的 `reviewer` 用同一 gate 独立重跑；父会话只核 4 个锚点。
