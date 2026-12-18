# PLAN —— capability-converge2-20261218（剩余能力去副本：路径/IO、日志、原子写、契约出口）

**最后核实**：2026-12-18｜**状态**：active
**BASE** = `1112981`｜**扁平**：1 层（A / B1 / B2 并行文件互斥 → C 串行收口元数据/机检/文档）

## 依据与已定口径

- 用户口径（2026-12-18）：目标 = **「一份功能归属一个库」**，其他优先级放低；**hub 侧（HTTP 层/服务端）暂不动，只记录规划**（见 `HUB-HTTP.md`）。
- 盘点依据：`docs/capabilities.md` + `tools/boundary-gates.mjs g5` 实测 + 本轮 grep 全仓重复实现清单（见下）。
- **裁定 D1（L0 唯一库 = pi-plugin-kit）**：`pi-plugin-kit` 本身是零 runtime 依赖、纯 `.mjs` 叶子库（不是 pi 扩展装载面，不进 `settings.packages`）。**L1 领域库与契约出口允许依赖 `pi-plugin-kit`**（在各自 `package.json` 里声明并精确 pin），不再自带 kit 已有基元的副本；README/package description 里的「zero-dependency / 零依赖」口径同步改成「仅依赖零依赖的 pi-plugin-kit」。不把 L1 领域库（registry / source-gate / hub-client）塞进 kit 包——kit 只留 L0 基元。
- **裁定 D2**：`mailboxRoot` 的唯一实现归 `pi-session-registry/src/registry.mjs#registryRoot`（mailbox 已依赖 registry/lib）；`pi-mailbox/src/paths.mjs#mailboxRoot` 只留薄包装（保留旧 env 别名的 `warnDeprecated` 副作用）。
- **不再延后的历史待办**：`docs/capabilities.md §5` 的 mailbox `atomicWriteJson`/`rotateLog`、registry `pidAlive`/`procStart`/`writePresenceJsonAtomic`、`web-search/config.ts` 内联原子写，本批一并收敛；只有 **hub HTTP 层** 按用户口径登记为延后（`HUB-HTTP.md`）。

## 残留清单 → 本批分工

| 残留（实测位置） | lane |
|---|---|
| `pi-taskboard/src/paths.mjs#expandHome`（包已依赖 kit） | A |
| `pi-wechat-gateway/src/status.ts#readJson`（包已依赖 kit） | A |
| `web-search/config.ts:553-562` 内联原子写（第 4 份） | A |
| `pi-plugins-ecosystem/src/settings.mjs#agentDir`（无依赖包） | A |
| `pi-session-registry/src/registry.mjs`：`pidAlive` / `readProcStart` / `expandHomeTilde` / `writePresenceJsonAtomic` / `registryRoot` | B1 |
| `pi-mailbox/src/log.mjs`：`rotateLog` / `logLine`（audit-log + log-rotate legacy） | B1 |
| `pi-mailbox/src/contract.mjs#atomicWriteJson`（atomic-rename legacy）+ `pi-mailbox/src/paths.mjs`（`mailboxRoot`/`expandHomeTilde`） | B1 |
| `pi-hub-client/index.mjs#readJson` | B2 |
| `pi-source-gate/index.mjs`：`homeDir` / `agentDir` / `expandHome` | B2 |
| `pi-auto/src/contract.mjs`：`homeDir` / `agentDirOf` / `autoRoot` / `readJson` / `procStartOf` | B2 |
| hub HTTP 层 3 份（handoff `hubSubmit` / peer `hubSpawn` / taskboard `hubRequest`） | **本批不动，只记 `HUB-HTTP.md`** |

## lane 表（文件边界互斥；A/B1/B2 并行，C 依赖三者）

| lane | 文件边界（只许改这些） | 做什么 | gate 命令 | 依赖 lane | 资源槽 |
|---|---|---|---|---|---|
| **A** | `pi-taskboard/src/paths.mjs`、`pi-taskboard/test/**`、`pi-wechat-gateway/src/status.ts`、`pi-wechat-gateway/test/**`、`web-search/config.ts`、`web-search/package.json`、`web-search/test/**`、`pi-plugins-ecosystem/src/settings.mjs`、`pi-plugins-ecosystem/package.json`、`pi-plugins-ecosystem/test/**` | A1 taskboard `expandHome` 改转出 kit；A2 wechat `status.ts` `readJson` 改走 kit（保持失败返回 null 口径）；A3 web-search 内联原子写改走 kit `writeFileAtomic`（保留 0600 / 失败清理 / 抛错语义），`web-search/package.json` kit pin 0.6.1→0.6.5（父会话 2026-12-18 批准扩展写面）；A4 ecosystem `settings.mjs` `agentDir(env, override)` 改走 kit `agentDir`+`expandHome`，package.json 加 `pi-plugin-kit: "0.6.5"` | `bash .pi/plans/capability-converge2-20261218/gate.sh --lane A` | 无 | 无 |
| **B1** | `pi-plugin-kit/index.mjs`、`pi-plugin-kit/package.json`、`pi-plugin-kit/CHANGELOG.md`、`pi-plugin-kit/test/**`、`pi-session-registry/src/registry.mjs`、`pi-session-registry/package.json`、`pi-session-registry/README.md`、`pi-session-registry/test/**`、`pi-mailbox/src/paths.mjs`、`pi-mailbox/src/log.mjs`、`pi-mailbox/src/contract.mjs`、`pi-mailbox/bin/contract-check.mjs`（仅 C3 判据随 mailboxRoot 归 registry 更新）、`pi-mailbox/package.json`、`pi-mailbox/README.md`、`pi-mailbox/test/**` | kit 0.6.4→**0.6.5**：`writeJsonAtomic` 增可选 `opts`（`compact` 单行 / `fsyncDir` 目录 fsync，默认保持旧行为与返回 boolean）+ 必要测试；registry 去 5 处本地副本（`pidAlive`/`procStart`/`expandHome`/`writeJsonAtomic`/`registryRoot` 保留唯一 owner）并新增 kit 依赖 pin `0.6.5`；mailbox：`paths.mjs#mailboxRoot` 薄包装转出 registry（保留 deprecation 警告）、`expandHomeTilde` 走 kit，`log.mjs#rotateLog`/`logLine` 走 kit（保持签名/返回/字段序/失败静默），`contract.mjs#atomicWriteJson` 走 kit（保持单行 JSON/mode 0600/fsyncDir/失败抛 + 清 tmp），`package.json` kit pin `0.6.1`→`0.6.5` | `bash .pi/plans/capability-converge2-20261218/gate.sh --lane B1` | 无 | 无 |
| **B2** | `pi-hub-client/index.mjs`、`pi-hub-client/package.json`、`pi-hub-client/README.md`、`pi-hub-client/test/**`、`pi-source-gate/index.mjs`、`pi-source-gate/package.json`、`pi-source-gate/README.md`、`pi-source-gate/test/**`、`pi-auto/src/contract.mjs`、`pi-auto/package.json`、`pi-auto/test/**` | hub-client `readJson` 删本地副本改 import kit；source-gate `homeDir`/`agentDir`/`expandHome` 删本地副本改 import kit；auto `src/contract.mjs` 的 `homeDir`/`agentDirOf`/`autoRoot`/`readJson`/`procStartOf` 删本地实现，委托 kit（保留对外导出名与纯 Node 时同口径；改文件头注释），三包 package.json 加/repin `pi-plugin-kit: "0.6.5"`；README 零依赖口径改准 | `bash .pi/plans/capability-converge2-20261218/gate.sh --lane B2` | 无 | 无 |
| **C** | `tools/boundary-gates.mjs`、`docs/capabilities.md`、`docs/ownership.md`（如需）、`package-lock.json`、`registry.tsv`、`pi-plugins-ecosystem/catalog.json`、`pi-plugins-ecosystem/test/**` | C1 `npm install --package-lock-only --ignore-scripts` 同步 lock；C2 catalog `requires` 同步（hub-client/source-gate/ecosystem 加 kit；`node scripts/check-catalog.mjs --write` + 手动 requires）+ 测试；C3 G5 新增能力 id（`path-json-io` 等）与 patterns，legacy 收紧到只剩 hub HTTP 延后项（不把 HTTP 层算进新 capability，记录在 §5/HUB-HTTP.md）；C4 docs/capabilities.md 更新能力表、§5 待办（去掉已收口项、留 hub HTTP 延后记录）+ registry.tsv 用例数同步；C5 跑全量轻门 + contract-check + verify.sh | `bash .pi/plans/capability-converge2-20261218/gate.sh --lane C` | A / B1 / B2 | 无 |

## 硬约束

- **行为保持**：导出名/签名/返回形状/失败语义不变；各包既有用例数只增不减（新增阴性样本可加）；已有测试不得删改断言（允许补用例）。
- **kit 语义扩展默认值不变**：`writeJsonAtomic` 不传新选项时对旧调用方零行为变化；`pidAlive`/`procStart`/`expandHome`/`readJson` 等既有导出口径不变（如有必要差异用薄包装适配）。
- **本批不做**：不改 hub HTTP 层（`pi-agent-handoff/src/providers/hub.ts`、`pi-peer-agent/src/transports/hub.mjs`、`pi-taskboard/src/boot.mjs#hubRequest`、`pi-hub-status/src/status.ts`）；不改 `pi-auto/src/units/lease/index.ts` 严格门槛；不 bump/不发布/不 commit/不 push（kit 0.6.5 版本号是 lane B1 的写面，收口后由父会话决定发版）；子代理只改自己 lane 写面；root lock/catalog/registry/docs/gate 归 lane C（A/B1/B2 不碰）。
- 多 lane 收口前父会话不跑全量回归；验收下沉给产出方之外的 `reviewer`（同 gate 重跑）。

## 验收

1. `bash .pi/plans/capability-converge2-20261218/gate.sh` 全 lane PASS、FAIL=0。
2. `gateplan check .pi/plans/capability-converge2-20261218` 无 FAIL。
3. `node tools/boundary-gates.mjs g5` 绿且新 capability legacy=0（除显式登记的 hub HTTP/lease 延后项）；各包测试、`bash tools/verify.sh` 全绿。
4. reviewer（产出方之外）复核 PASS-WITH-NOTES 或 PASS。
