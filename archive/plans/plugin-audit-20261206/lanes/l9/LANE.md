# l9 — 跨仓契约 gate 落地（批次 3）

## 改动
- 新增 `pi-mailbox/bin/contract-check.mjs`：以 2026-12-05 的 C1–C13 为底，删掉 4 个退役插件（sub-view / sessions-index / undo / review-chain）的 7 条，留 13 条：5 份 `mailboxRoot()` 行为同式、`contract.md` 与读方 `CONTRACT_VERSION` 一致、读方无多处硬编码根、`core.mjs CORE_API_VERSION`、`autoRoot()` 行为、bash↔TS 三路径逐字一致、`plan.json` v>2 拒写、plan v2 保留未知顶层键、wechat vendor 精确版本+探针、handoff auto 前置判据、handoff validate 接 `--check`、write-guard 缺 truncation 按截断。
- 路径推导：从脚本自身位置向上找同时含 `registry.tsv` 与 `pi-agent-handoff/` 的目录；找不到打印 SKIP + `exit 77`（单仓 clone / CI 不假 PASS）。
- 5 仓 CI 各加一步：pi-mailbox `node bin/contract-check.mjs || [ $? -eq 77 ]`；其余 4 仓 `../pi-mailbox/bin/…`，文件不存在时打印 SKIP（CI 单仓 checkout 恒 SKIP，本机才真跑）。
- pi-mailbox README 加「跨仓契约怎么跑」、CHANGELOG Unreleased 记一条。

## commit
- pi-mailbox `4622e30` feat(l9): 跨仓契约 gate 落仓 bin/contract-check.mjs（13 条，退役插件检查清零）
- pi-auto `006adcc` / pi-session-lock `d8f820b` / pi-session-follow `d5cf564` / pi-wechat-gateway `6d594b3` ci(l9): CI 加跨仓契约 gate 一步

## 测试尾巴
- `gate.sh --lane l9` → SUMMARY pass=8 fail=0 skip=0，rc=0；`node pi-mailbox/bin/contract-check.mjs` → pass=13 fail=0 rc=0。
- 阴性控制：临时把 pi-session-lock `mailboxRoot()` 的 `PI_WECHAT_MAILBOX` 提到首位 ⇒ `FAIL C1 …` rc=1（log /tmp/l9-negative-control.log）；还原后 pass=13 fail=0、工作区干净。
- 5 仓测试：mailbox 26/26、lock 8 ok、follow FOLLOW+OVERLAY OK、wechat validate ok、auto validate ok（rc 全 0）。

## 未决项
- CI 里契约 gate 恒为 SKIP（单仓 checkout 无兄弟目录）——真检查只在本机 `~/pi-plugins` 跑；要 CI 真跑需多仓 checkout 或 monorepo（PLAN 人工门 §3.2）。
