# REPORT —— capability-ownership-20261218（2026-12-18）

## 结果
- lane A：`docs/capabilities.md`（L0–L3 + 能力归属表 + G5 口径）；`tools/boundary-gates.mjs` 新增 **G5 能力单一实现棘轮**（11 个能力 id：message-inject / audit-log / log-rotate / pid-alive / duration-parse / schedule-handles / atomic-rename / hub-endpoint / presence-scan / source-gate / settle-dispatch；owners+legacy 白名单，`--root` 支持 + 阴/阳性对照）；`tools/verify.sh` 接入 G5（仓内软链 → cross-project-gate `projects/pi-plugins/tools/verify.sh`）。
- lane B：`pi-plugin-kit` 新增导出 `parseAfter` / `every` / `cancel` / `unref` / `guard(fn, onError?)` / `appendAuditLine(file, fields, opts?)` + `test/primitives.test.mjs`（用例 44→53，registry 第 71 行同步）；pi-auto `src/kit/{duration,schedule,paths}.ts` 改薄转出/委托；pi-agent-handoff / pi-peer-agent / pi-reload-queue 的审计包装改走 `appendAuditLine`（签名与 JSONL 字段不变）。
- 收口门：`bash gate.sh` → pass=8 fail=0 skip=0（rc=0）；`bash tools/verify.sh` → pass=12 fail=0（rc=0）。

## reviewer 结论与处置（2f6c8a38，PASS-WITH-NOTES：P0=0 P1=1 P2=5）
- P1 `audit-log` 模式漏 mailbox/wechat 两份同形实现 → **已修**：pattern 加通用形状 `fs.appendFileSync(...JSON.stringify({ts:...`，`pi-mailbox/src/log.mjs`、`pi-wechat-gateway/src/gateway.ts` 登进 legacy 并在 docs 列出；G5 仍绿（violations=0）。
- P2 `pi-auto` `audit()` 丢 try 缺口 → **已修**：函数体包回 `try/catch`。
- P2 阴性控制占位 owner 疑义 → **已修**：`message-inject` owners 清空（存量全在 legacy，新文件即红），a2 阳性对照改用 `settle-dispatch`（owner `pi-plugin-kit/index.mjs`）。
- P2 kit CHANGELOG 未同步 → **已修**：加「未发布 — 2026-12-18」段（不 bump 版本）。
- P2 legs/a3 空转 `node -e` → **已修**：删掉，ids 走 grep。
- P2 handoff 审计新引入轮转（2MiB，旧实现不轮转）→ **接受为有意收敛**（审计轮转口径统一走 kit `rotateLogUnique`），此处记录为已知行为差异；未改 handoff README（不在本轮写面）。
- P2 `tools/verify.sh` 软链落在 cross-project-gate → 收口时两仓路径分别 commit（仅提交 `projects/pi-plugins/tools/verify.sh`）。

## 不做/后续
- L1 toolkit 实现（pi-session-inject / pi-session-registry / pi-hub-client / pi-source-gate）、`renameSync` 全量迁移、taskboard 时长与原子写统一、mailbox 契约出口例外评估、auto↔handoff 合并、发版（版本 bump / npm publish）。
- 待裁定：pi-session-registry 的 presence 写方归属（mailbox 还是 registry 自带扩展）。
