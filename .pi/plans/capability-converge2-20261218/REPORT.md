# REPORT —— capability-converge2-20261218（2026-12-18）

## 结果
- 目标：按用户口径「一份功能归属一个库」收口剩余非 hub 重复实现；hub HTTP/lease 只记录（`HUB-HTTP.md`）。
- 裁定：D1 L0 唯一库 = `pi-plugin-kit`（L1 / 契约出口允许依赖零依赖 kit）；D2 `mailboxRoot` 唯一 owner = `pi-session-registry/src/registry.mjs#registryRoot`。
- **lane A**：taskboard `expandHome` 转出 kit；wechat `status.ts` / `main.ts` `readJson` 走 kit；web-search 内联原子写走 kit `writeFileAtomic`（0600/清理/抛错语义保持）；ecosystem `settings.agentDir` 委托 kit + 新依赖 kit 0.6.5。测试 103/94/49/21 全绿。
- **lane B1**：kit 0.6.4→**0.6.5**（`writeJsonAtomic` 新选项 `compact`/`fsyncDir` 默认行为不变；用例 59→63，含非法入参返回 false 样本）；registry 去 5 处副本（`pidAlive`/`procStart`/`expandHome`/`writeJsonAtomic`，`registryRoot` 唯一 owner）；mailbox `paths/log/contract` 去副本（`mailboxRoot` 薄包装转出 registryRoot 保留 deprecation 警告、`rotateLog`/`logLine`/`atomicWriteJson` 委托 kit）；`contract-check` C3 随 owner 更新保持强度；测试 kit 63/registry 25/mailbox 141，contract 33/0。
- **lane B2**：hub-client `readJson`、source-gate `homeDir/agentDir/expandHome`、auto `contract.mjs` 5 个 helper → kit；三包 pin kit 0.6.5；测试 17/17/194 全绿。
- **lane C**：lock/catalog/registry 同步；G5 新增 `path-json-io`（legacy=[]），legacy 收紧到仅 `hub-endpoint` 的 `pi-auto/src/units/lease/index.ts` 安全阀；`audit-log`/`log-rotate`/`pid-alive`/`atomic-rename` legacy 清空；docs/ownership 同步。
- **收口修补**：`pi-wechat-gateway/src/main.ts` 箭头 readJson 迁 kit + G5 箭头 pattern；修 reviewer P2-1（`writeJsonAtomic` `path.dirname` 移回 try，非法入参恢复返回 false）+ kit 用例 62→63；P2 文档/注释/台账口径修正（retained 5 处内联存量登记在 `docs/capabilities.md §5`）。

## 验证数字（最终复跑）
- `bash .pi/plans/capability-converge2-20261218/gate.sh` → **pass=7 fail=0 skip=0**（E1/E2/A1/B1/B2/C1/C2）
- `node tools/boundary-gates.mjs g5` → **capabilities=12 violations=0**；`g2/g4` 0 violations
- `bash tools/verify.sh` → **pass=12 fail=0**；`contract-check` → **pass=33 fail=0**；`release-face --tests` → **pass=20 fail=0**（kit 63）
- reviewer 独立复核：**PASS-WITH-NOTES（P0=0 / P1=0 / P2=7）**；见 `REVIEW.md`；P2 已按上述处置。
- 边界：hub HTTP/lease 5 文件 `git diff 1112981 --` 为空（`legs/e2-hub-untouched.sh` PASS）。

## 未做 / 后续
- **发版批（未做）**：kit 0.6.5 本地未发布；全局 `npm ls pi-plugin-kit --all` 因保留旧 pin 报 invalid。发版时 bump/publish kit 0.6.5，统一消费方 pin 0.6.5，并按需 bump/publish 各改动包 + 回填 registry/README/settings。
- **hub HTTP 层合并**：按用户口径延后，规划见 `HUB-HTTP.md`（触发条件：hub `/v1/*` 协议冻结或用户点名）。
- **§5 内联存量（5 处）**：taskboard pointer.mjs:194、mailbox attachments.ts:57、ecosystem settings.mjs:75、hub-status extensions configDir、web-search readJsonFile；下一批逐个评估迁 kit 或登记例外。
