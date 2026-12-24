/**
 * pi-session-integrity/core.mjs —— 会话「多进程同时写」风险检测的对外面（实现在 `src/`，逐条 re-export）。
 *
 * 只在「同一份会话文件可能被两个进程同时追加」时动：一条告警 + 一个分歧点快照，必要时 fork 到新会话文件；
 * 常驻落盘只有 claim 心跳 `<stateRoot>/claims/<key>.json`（pid + starttime 校验），不再留历史影子副本。
 * 检测三路信号：claim 心跳 / 外来增长 / `/proc` fd 扫描。
 *
 * 契约：外部消费者只认本文件导出；只增不改，删/改名/改语义要 `CORE_API_VERSION += 1`。
 * 0.12.0 例外：`FRESH_TAIL_MS` 由数值常量改为函数，为避开外部 hub `REQUIRED_CORE_API=3` fail-open 保持 3（见 README/CHANGELOG）。
 * `CORE_API_VERSION` 的声明留在本文件（外部工具 `tests/contracts/contract-check.mjs` 的 C4 与
 * `test/reload-cache.test.mjs` 按文本读它）。
 */
export const SESSION_INTEGRITY_API_VERSION = 3;

/**
 * 旧名 alias（兼容窗：一个 minor）。`tests/contracts/contract-check.mjs` 的 C4 门与 `test/reload-cache.test.mjs`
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
