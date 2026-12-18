# session-registry-20261218 PLAN —— 把在线名册（presence）独立成运行时状态服务（库 + writer 扩展）

**最后核实**：2026-12-18｜**状态**：active
**BASE** = `6cde7a5`｜**扁平**：1 层（两 lane 串行：A 先建包与接线，B 再迁消费方；不设 lane-lead）

## 本轮目标

把 `presence`（在线会话名册）从 `pi-mailbox` 里独立出来：新建 workspace 包 `pi-session-registry`
= **零依赖库**（纯函数读面）+ **极小 writer 扩展**（每个 pi 实例 `session_start` 自动写、15s 心跳、
`session_shutdown` 删、token 归属校验、死件 GC）。所有消费方改 import 这个库，删掉三份重复扫描/写方。
磁盘路径**保持兼容**：仍是 `<mailboxRoot>/presence/<pid>.json`（env 优先级不变：`PI_MAILBOX_DIR` >
`PI_AUTO_MAILBOX_DIR` > `PI_WECHAT_MAILBOX` > `~/.pi/agent/mailbox`），外部 `pi-hub` / `mailbox-send` 不用改。

## 锁定的接口（A 建、B 接；不许改名）

`pi-session-registry`（version `0.1.0`，`exports`: `"."` → `./extensions/pi-session-registry.ts`，`"./lib"` → `./src/registry.mjs`，`"./package.json"`；`pi.extensions` 指扩展；依赖 `pi-plugin-kit: "0.6.1"`；peer dep `@earendil-works/pi-coding-agent`）。

**`src/registry.mjs`（零 runtime 依赖，纯 Node + 手写 `src/registry.d.mts`）必须导出**：
- 常量：`REGISTRY_API_VERSION = 1`、`PRESENCE_REQUIRED = ["pid","cwd","heartbeatAt"]`、`PRESENCE_CONTRACT_VERSION = 2`、`DEFAULT_HEARTBEAT_MS = 15000`、`DEFAULT_STALE_MS = 90000`、`DEAD_PRESENCE_AGE_MS = 300000`、`PRESENCE_GC_INTERVAL_MS = 60000`
- 路径：`registryRoot(env = process.env)`（同 mailboxRoot 优先级，含 `~` 展开/空白按未设）、`presenceDir(root = registryRoot())`
- 判活：`pidAlive(pid)`（EPERM 算活）、`readProcStart(pid)`（`/proc/<pid>/stat` 第 22 字段，读不到 undefined）
- 读面：`readPresence(pid, root)`、`listPresence(dir, {staleMs, now})`、`listLivePresence({env, root, now, staleMs})`（必填字段齐 + 心跳未过期 + pidAlive + 有 `procStart` 时与现读比对不符即剔除）
- 同项目会话：`canonPath(p)`（expandHome + realpath，失败退回 resolve）、`peersInCwd(entries, cwdReal)`、`isSubagentRunSessionFile(file)`、`isDescendantProcess(pid, ancestorPid, depth=16)`、`peerSessionPresence(entries, {selfPid, excludeDescendants})`
- 写/配置/清扫：`writePresenceFile(pid, payload, root)`（tmp+rename 原子写，返回文件路径；与现 `pi-mailbox/src/contract.mjs` 同形状）、`resolveLabels(cwd, env = process.env)`（严格照搬现 `pi-mailbox/index.ts` 的 labels 语义：env 覆盖文件、小写规范化、逐条丢弃非法、默认不设上限、`PI_MAILBOX_LABELS_MAX`/`PI_MAILBOX_LABELS_FILE_MAX_BYTES`、文件只读 64KiB 截到整行，返回 `{labels, source, dropped, truncated}`）、`collectPresenceGarbage(dir, now, isAlive, ownPid)`（照搬现 `pi-mailbox/src/gc.ts` 判据：只清死 pid 且 mtime 超过 5min 宽限期、自己的 pid 永不删、坏名文件按 mtime 清，返回 `{removed:number[], inspected}`）

**`extensions/pi-session-registry.ts`（writer 服务）**：
- 资格：`ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "rpc")`（照搬 mailbox 现判据；print/json 不写）
- `session_start`：写名册（字段照搬现 `writePresence`：`pid/contractVersion:2/sessionId/sessionFile/cwd/name/mode/boot/bootSession/tmux/busy/startedAt/heartbeatAt/labels/labelSource/procStart`；`boot/bootSession` 走 kit `bootMarker()`、`procStart` 走 kit `procStart()`；`delivered` 不再由 registry 计算，若仓内/contract 无强读方则省略并在 README 写明）；新增 `token`（本实例随机串）用于安全删除；`resolveLabels` 的丢弃/截断告警按旧形状直写 `<root>/logs/error.log`（best-effort，用 kit `appendAuditLine`）
- 心跳：15s 定时器（`.unref()`）刷新 `heartbeatAt`（顺带 `busy: !ctx.isIdle()`）
- 刷新：`session_info_changed`（改名/cwd）、`agent_start` / `agent_settled`（只刷新 `busy`/`heartbeatAt`/`sessionId`，**不发送任何消息**）
- `session_shutdown`：清定时器；**token 校验后**才删自己的文件（读盘上 JSON，`token === self.token` 才 rm；不匹配不动，防 `/reload`、`/new` 乱序误删新实例）
- 异常退出加固：`session_start` 时顺手做一次 `collectPresenceGarbage` 自愈；运行期按 `PRESENCE_GC_INTERVAL_MS` 节流清扫；写失败静默不阻断；ctx 失效（stale）只 teardown 不刷日志；其余字段原子写防半截 JSON
- 不注册任何 tool / command；不写 inbox/logs 以外的状态

## lane 表（文件互斥，串行：A→B）

| lane | 范围（只改这些） | 做什么 | 验收 |
|---|---|---|---|
| **A** | 新建 `pi-session-registry/**`；根 `package.json`、`package-lock.json`、`tsconfig.json`；`registry.tsv`；`pi-plugins-ecosystem/catalog.json`；`.pi/responsibility/registration.tsv`；`docs/ownership.md`、`docs/capabilities.md`；`tools/boundary-gates.mjs`；`pi-mailbox/package.json`、`pi-peer-agent/package.json`、`pi-wechat-gateway/package.json`；`pi-mailbox/bin/contract-check.mjs`（仅 C28 白名单补 registry 文件，让 A 的 verify 绿）；`scripts/ci-matrix.json`（仅追加 pi-session-registry 一行，C26 双向差集要求） | 建包（`src/registry.mjs` + `.d.mts` + `extensions/pi-session-registry.ts` + `test/*.test.mjs` + `README.md`/`CHANGELOG.md`/`LICENSE`/`tsconfig.json`/`package.json`）；消费方三包 `dependencies` 加 `"pi-session-registry": "0.1.0"`；`npm install` 建 workspace 软链与 lock；catalog 加条目并把三包 `requires` 加上；registry.tsv 加一行（`npm:pi-session-registry（未发布）`）；`registration.tsv --write`；ownership §1/§2/§4 与 capabilities 更新；G2 `mailbox 根` writers 加 `pi-session-registry`；G5 `presence-scan` owners 改 `pi-session-registry/src/registry.mjs`（**legacy 暂保留三份，S 收口时再收紧**） | `A1` `npm test -w pi-session-registry` 全绿且含异常态样本；`A2` `npm run typecheck` + `node scripts/check-catalog.mjs` + `registration-matrix --check` + `g2/g5` + `bash tools/verify.sh` 全绿 |
| **B**（A 完成后派） | `pi-mailbox/**`（`index.ts`、`src/presence.mjs`、`src/gc.ts`、`src/contract.mjs`、`contract.md`、`bin/contract-check.mjs`、`test/**`）；`pi-peer-agent/src/state.mjs` 及测试；`pi-wechat-gateway/src/{presence.ts,config.ts}` 及测试 | mailbox：删 `writePresence`/心跳/`labelsFor`/presence 删除与 GC 调用（读名册改走 registry 库；`presence.mjs` 与 `contract.mjs` 的 `writePresenceFile` 改薄转出 registry）；peer：`state.mjs` 删除本地 `listLivePresence/pidAlive/canonPath/peersInCwd/isSubagent*/isDescendant*/peerSessionPresence/mailboxRoot` 改用/转出 registry 库（保留 `peerSessionsInCwd` 与 ledger 合并）；wechat：`presence.ts` 转出 registry 的 `listPresence`，`config.ts` 的 `mailboxRoot` 转出 registry 的 `registryRoot`；`contract-check` C20 读 registry 文件、C28 白名单加 registry 文件（C1/C27 借助转出保持同式）；`contract.md` §1 写方/清扫方改成 pi-session-registry；迁移/删掉已搬到 registry 的旧用例 | `B1` `npm test -w pi-mailbox`、`-w pi-peer-agent`、`-w pi-wechat-gateway` 全绿；`B2` `node pi-mailbox/bin/contract-check.mjs` 全绿；`B3` 结构断言（mailbox 不再有 presence writer/心跳；三消费方 import `pi-session-registry/lib`） |
| **S** | `gate.sh`、`legs/**`、`LANE.md`、`REPORT.md`、`tools/boundary-gates.mjs`（仅收紧 legacy）、`docs/capabilities.md`（收尾）、`README.md`/`sessions.md`（可选 refresh）、`~/.pi/agent/settings.json` | 父会话收口：跑门、收紧 G5 legacy、把 `pi-session-registry` 加进 settings.packages、派 reviewer、commit | `S1` `bash gate.sh` 退出 0；`S2` `bash tools/verify.sh` 全绿 |

## 硬约束

- 磁盘路径/字段/`contractVersion:2` 保持兼容；不改登记在外的契约版本号（`MAILBOX_API_VERSION` 不变）。
- 不 bump 任何既有包版本、不 npm publish、不 commit/push（S 收口才 commit）。
- 腿一律 `legs/<域><n>-<名>.sh`；`gate.sh` 只 source gatekit；不改别的 lane 的文件。
- 阴性控制：registry 测试必须造「异常退出」样本（死 pid / 过期心跳 / procStart 不符 / 半截 JSON / token 不符不删），不仅测正常路径。
- 新包文档不得出现 `.pi/plans/` 或本机绝对路径（prepublish-scan 会 block）。

## 验收

1. `bash .pi/plans/session-registry-20261218/gate.sh` 汇总 PASS>0 且 FAIL=0。
2. `gateplan check .pi/plans/session-registry-20261218` 无 FAIL。
3. `bash tools/verify.sh`、`node pi-mailbox/bin/contract-check.mjs` 全绿。
