# B 批草案索引（researcher 产出，只读调查）

四个 researcher 并行，各自写 `lanes/<lane>/DRAFT.md`，父会话只收 ≤20 行结论 + 文件路径。

| lane | 问题 | 草案文件 |
|---|---|---|
| L1 | 信箱寻址/收件人身份 | `lanes/L1-mailbox-addressing/DRAFT.md` |
| L2 | pi-auto 交接语义彻底摘除 | `lanes/L2-handoff-single-owner/DRAFT.md` |
| L3 | 等待件按会话而非 pid | `lanes/L3-session-scoped-state/DRAFT.md` |
| L4 | 跨插件职责矩阵/重复面 | `lanes/L4-responsibility-matrix/DRAFT.md` |

草案必须包含：现状事实（file:line）、可选方案与取舍、**推荐接口签名**、迁移/兼容/回滚、判据（含阴性控制）。
不许改代码（只写 DRAFT.md）。
