# upstream-handoff — 上游接管提案 + npm 包发布卫生审计

日期 2026-12-08 · L0 父会话 · 全部 lane **只读**，禁改仓库源码、禁对外发 issue/PR

## 背景已定决策

- npm 账号 `xuqianhui` 共发过 19 个包；`pi-fabric-agent-echo`、`pi-fabric-hardening` **已被用户在网页删除**（registry 已 404，实测）；`pi-nightly` **已全部 unpublish**（`time.unpublished=2026-12-08T09:40:40Z`）；`pi-reload-queue` 从未发布。**当前在售 16 个**（`registry: maintainer:xuqianhui` total=16，实测）。
- 原则：不再维护的包走 deprecate（可逆、包名不释放、已装用户不 404），不再 unpublish。
- 主线方向：pi-hub-server / pi-auto-unattended / pi-mailbox / pi-web-search-local / pi-wechat-gateway / pi-file-write-guard / pi-context-readout。
- 本次目标两条：(1) 把 fabric-resume 与 wechat-assistant-plus 的能力**提案给上游**，看上游是否愿意收；(2) 每个在售 npm 包**中英双语介绍 + 干净发布**审计出清单，供用户决定改哪几个。

## Lane 表

| lane | 边界（只读） | 产物 | gate | 依赖 | 资源槽 |
|---|---|---|---|---|---|
| A | `shenjiecode/pi-wechat-assistant` 上游画像 + 提案 issue 正文 | `LANE-A.md` | gate.sh A | 无 | 无（纯网络/只读） |
| B | `fabric-runtime/pi-fabric` 上游画像 + 提案 issue 正文 | `LANE-B.md` | gate.sh B | 无 | 无 |
| C1 | 16 个在售包的双语介绍现状清单 | `LANE-C1.md` | gate.sh C1 | 无 | 无 |
| C2 | 同为 16 包的发布卫生（硬编码本机内容）清单 | `LANE-C2.md` | gate.sh C2 | 无 | 无 |

## 输入材料（绝对路径）

- plus 补丁层源码（仅 npm 有）：`/tmp/wap/package/`（7 项能力见其 README）
- fabric-resume 源码：`/home/xuqianhui/backups/pi-plugins-prune-20261204-204334/pi-extras/packages/fabric-resume/`
- model-speed 源码：`/home/xuqianhui/backups/pi-plugins-prune-20261204-204334/pi-extras/packages/model-speed/`
- pi-hub-server 源码：`/home/xuqianhui/pi-hub-suite/pi-hub`（本地 0.17.0 > npm 0.12.0）
- 其余包：`/home/xuqianhui/pi-plugins/<目录>`，目录→包名映射见 LANE 派单正文
- 仅存在于 npm 的包（无本地源码）：`pi-nightly`、`pi-wechat-assistant-plus`

## 硬约束（所有 lane）

1. **不许** `npm publish` / `npm deprecate` / `npm unpublish` / `gh issue create` / `gh pr create` / `git push` —— 提案与文案只在本地成稿，由用户拍板后执行。
2. 不改任何包内文件；只写 `LANE-*.md`。
3. 每个结论必须带可复查证据（文件:行、命令、URL、issue 号）；无证据的写 `未验证`。
4. 报告 ≤ 120 行。

## 验收

`bash .pi/plans/upstream-handoff/gate.sh` 退出码 0。
