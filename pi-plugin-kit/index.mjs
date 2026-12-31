/**
 * pi-plugin-kit —— pi 插件共用的叶子工具（纯 Node、零宿主 import、零模块级状态：唯一例外是
 * `claimSettleDispatch()` 的进程级仲裁槽，理由写在那段注释里；`createFingerprintCache()` 返回的
 * 状态全在实例里，本身不持有模块级缓存）。
 *
 * 为什么单独成包：`agentDir` / 原子写 / 审计轮转 / `/proc` starttime 这几件事在四个插件里各写过一份，
 * 已经漂移过（pi-auto 的 audit.log 一度没轮转；`/proc stat` 解析两处各写一次）。这里只收**没有语义争议**
 * 的工具；有产品口径的（比如 mailbox 的投递、session-integrity 的 owner 协议）留在各自包里。
 *
 * 失败口径统一：**一律不抛**。读/写/轮转/判活失败只是「这次没做成」，调用方按少一次动作处理。
 * 例外：`createFingerprintCache` 不吞 `load` 抛出的错误（重读失败策略由调用方决定）。
 *
 * 实现按域分在 `./src/`（paths / cache / atomic / log / audit / proc / lock / time / identity / merge-tag / dispatch / helpers / ts-strip）；
 * 本文件是对外 barrel，显式列名重导出 66 个导出名（不使用 `export *`）。
 */
export { agentDir, homeDir, expandHome, canonPath, readJson, fileMtimeMs } from "./src/paths.mjs";
export { fileFingerprint, createFingerprintCache } from "./src/cache.mjs";
export { writeJsonAtomic, writeFileAtomic } from "./src/atomic.mjs";
export { DEFAULT_LOG_MAX_BYTES, rotateLog, rotateLogUnique, appendAuditLine } from "./src/log.mjs";
export { audit, auditPath, auditRoot } from "./src/audit.mjs";
export { procStart, pidAlive, procPpid, procComm, procCmdline, procAncestors } from "./src/proc.mjs";
export { acquireFileLock, releaseFileLock, reclaimFileLock, withFileLock } from "./src/lock.mjs";
export {
	MAX_TIMEOUT_MS,
	shellQuote,
	parseAfter,
	parseDurationMs,
	once,
	unref,
	every,
	cancel,
	guard,
	localDate,
} from "./src/time.mjs";
export { inChildProcess, bootFlagEnabled, bootMarker, sessionIdentity, deliverAsOf } from "./src/identity.mjs";
export { mergeBatch, NOTIFY_TAG_RE, notifyTag, parseNotifyTag, tagMessage } from "./src/merge-tag.mjs";
export {
	KICKOFF_POINTER_PREFIX,
	kickoffBriefPath,
	kickoffOperationKey,
	parseKickoffModel,
	matchesKickoffModel,
	saveKickoffBrief,
	removeKickoffBrief,
	kickoffPointerBody,
	kickoffBodyFor,
	prepareKickoff,
} from "./src/kickoff.mjs";
export { claimSettleDispatch } from "./src/dispatch.mjs";
export { registerTsStrip, isTypeScriptUnsupported } from "./src/ts-strip.mjs";
export {
	globToRegExp,
	sha256Hex,
	canonicalJson,
	sessionIdOf,
	countSpawnsThisHour,
	tokenizeCommandArgs,
	clampText,
	parseEnvPositiveMs,
} from "./src/helpers.mjs";
