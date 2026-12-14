/**
 * pi-session-integrity/core.mjs —— 会话「多进程同时写」风险检测（0.4.0 重定位）。
 *
 * 口径（2026-12-07）：
 *   - **不再给每个会话留影子副本**：0.3.0 那套 `session-history/` 全库镜像（含 `baseline` 铺开）
 *     是「硬件/断电会毁数据」时代的产物；硬件已稳、断电损失由夜间收尾 agent 兜，镜像没有收益只有占用。
 *   - **只在「同一份会话文件可能被两个进程同时追加」时才动**：一条告警 + 一个分歧点快照，
 *     必要时（默认只在新来的进程上）fork 到自己的新会话文件，避免两个 writer 把历史写成双叉。
 *   - 唯一常驻落盘是**claim 心跳**（几行 JSON，不是历史副本）：`<stateRoot>/claims/<key>.json`，
 *     让「另一个 live pi 正拿着这份会话」可被立刻判定（pid 存活 + starttime 校验，pid 复用不算）。
 *
 * 检测三路信号（互相补齐）：
 *   1. claim 心跳：另一个本插件实例拿着同一会话文件（给出 pid/cwd，最快最准）。
 *   2. 外来增长：我们空闲时文件却变长/变短 ⇒ 有不带插件的 writer。
 *   3. /proc fd 扫描：有进程把该文件以写方式打开（抓长持有者；pi 是逐行 append，抓不到瞬时写）。
 *
 * 本文件**只是对外面**：实现在 `src/`，这里逐条 re-export（导出名一个不少、一个不多）。
 *   src/paths.mjs    路径口径 / 环境变量开关 / 小文件工具
 *   src/proc.mjs     /proc 取证（pid + starttime 判活、写 fd 扫描）
 *   src/claim.mjs    claim 心跳（一进程一文件）
 *   src/owner.mjs    主人指针 + 多写检测
 *   src/inspect.mjs  只读体检（单文件 / 全库 / 旧影子库）
 *   src/salvage.mjs  抢救（分歧点快照 gzip、粘连行、尾半行）
 *
 * 契约（外部消费者只认下面这些导出；只增不改，删/改名/改语义要 CORE_API_VERSION += 1）。
 * `CORE_API_VERSION` 的声明留在本文件而不是 src/：它是这个面的锚点，外部工具
 * （`pi-mailbox/bin/contract-check.mjs` 的 C4、`test/reload-cache.test.mjs`）按本文件文本读它。
 */
export const SESSION_INTEGRITY_API_VERSION = 3;

/**
 * 旧名 alias（兼容窗：一个 minor）。`contract-check.mjs` 的 C4 门与 `test/reload-cache.test.mjs`
 * 都按这个**字面量**读/改写本文件，所以它必须保持 `export const CORE_API_VERSION = <数字>;` 的形状；
 * 值必须与 `SESSION_INTEGRITY_API_VERSION` 相同（`test/core.test.mjs` 兜底）。
 */
export const CORE_API_VERSION = 3;

export {
  STATE_DIRNAME,
  LEGACY_HISTORY_DIRNAME,
  DEFAULT_BEAT_MS,
  DEFAULT_TTL_MS,
  DEFAULT_SCAN_CAP,
  FRESH_TAIL_MS,
  envValue,
  enabled,
  escapeMode,
  cancelSwitchEnabled,
  resolveAgentDir,
  stateRoot,
  claimsDir,
  conflictRoot,
  repairRoot,
  legacyHistoryRoot,
  canonicalSessionPath,
  sessionKey,
  claimPath,
  conflictDir,
  lastNewlineOffset,
} from "./src/paths.mjs";

export { procStartTime, procCmdline, pidAlive, openWriters } from "./src/proc.mjs";

export {
  CLAIM_VERSION,
  claimTtlMs,
  writeClaim,
  readClaim,
  clearClaim,
  listClaims,
  claimAlive,
  claimIsWriter,
  pruneStaleClaims,
} from "./src/claim.mjs";

export {
  OWNER_VERSION,
  ownersDir,
  ownerPath,
  readOwner,
  readOwnerMode,
  ownerAlive,
  tryClaimOwner,
  ensureViewerPointer,
  refreshOwner,
  releaseOwner,
  electOwner,
  detectConflicts,
  describeOthers,
} from "./src/owner.mjs";

export {
  inspect,
  listSessionFiles,
  auditSessions,
  legacyShadowActivity,
  legacyHistory,
  purgeLegacyHistory,
} from "./src/inspect.mjs";

export { checkpointConflict, listConflicts, cleanConflicts, salvageLine, repairTail } from "./src/salvage.mjs";
