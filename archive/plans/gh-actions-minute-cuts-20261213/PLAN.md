# PLAN — 私有仓 Actions 分钟数削减（2026-12-13）

## 背景（数字全部可复算）
账单 API 实测（`gh api "/users/xiaquwan1001/settings/billing/usage?year=2026&month=12"`，scope 需 `user`）：

| 月份 | 私有仓分钟 | 公开仓分钟 | 计费额度 | 实付 |
|---|---|---|---|---|
| 2026-11 | **82** | 9468 | Pro 3000 min/月 | $0 |
| 2026-12（1–13 日） | **2844** | 5835 | 同上 | $0（未超额） |

- 2026-12 的 2844 min 里 **pi-plugins 2666 min（94%）**；limbus-auto 123；mpv-repro 35；其余合计 20。
- 额度 3000 − 已用 2844 = **剩 156 min**，按当前 219 min/天 ⇒ **1 天内超额**，之后 $0.006/min（Linux）。
- 超额的直接成因：私有仓按 job 计费且**进一取整到分钟**——14 个 `validate` job 每个 30–60 s，单独算 14 min；
  而 30 天 503 个提交里 **342 个没碰任何 workspace**（scripts/、docs/、.pi/ 占大头）。
- 交叉验证：我用 job 时序自己算的 pi-plugins 2026-12-01→13 = 2583 min，账单 2666 min，**偏差 3.2%**（边界 run 归属）。

## 目标
在**不改可见性**的前提下把私有仓分钟数压到额度内（目标 < 3000 min/月，即现值的 ~1/2 以下）。

## 批次
| 批 | 内容 | 判据 | 状态 |
|---|---|---|---|
| B1 | `push.tags-ignore`（tag 指向的 commit 已在 main push 跑过）+ `paths-ignore` 四个永不发布的路径 | gate A5 | **done**（`00d5634`） |
| B2 | 变更面选择器 `scripts/ci-changed.mjs` + `changed` job + `packages.if` 跳过未变更包 | gate A1–A4、A6 | **done** |
| B3 | limbus-auto 同款（`.pi/**` 等）| 未做：收益 123 min/月，优先级低于 B1/B2 | 待 |
| B4 | 转公开（公开仓 Actions 免费） | 需人工裁定隐私面 | **人工** |

## 判据（可执行）
`bash .pi/plans/gh-actions-minute-cuts-20261213/gate.sh [--fast]` → 三态退出。
- A1 选择器自测 12 例（含阴性控制：去掉 fail-open 后未知目录被静默忽略）
- A2/A2b/A2c fail-open 方向（根面 ⇒ 全量；未知 ⇒ 全量；单包 ⇒ 只那一包）
- A3 workflow 接线（changed.outputs / packages.needs / if 带空格补边）
- A4 阴性控制：把 `if` 摘掉后 A3 必红
- A5 触发器面（tags-ignore + **branches 必须同时写明**，否则分支 push 根本不触发）
- A6 matrix ↔ workspaces 双向差集（沿用第 7 轮口径；本批刻意**保留**静态 `pkg:` 清单，跳过走 job 级 `if`）
- A7 新增文件无本机路径（公开快照可导出）
- S1 回归：第 7 轮 `ci-infra` lane `--fast`

## 红线
跳过判据宁松勿紧：任何识别不出的改动 ⇒ 全量。假绿的 CI 比多花的钱糟得多。
宁可不动 matrix 结构（动态 matrix 会让第 7 轮的静态判据失效，需要重写历史门）——本批用 job 级 `if` 达成同样效果。
