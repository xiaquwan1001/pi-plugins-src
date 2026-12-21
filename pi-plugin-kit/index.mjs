/**
 * pi-plugin-kit —— pi 插件共用的叶子工具（纯 Node、零宿主 import、几乎零状态：唯一例外是
 * `claimSettleDispatch()` 的进程级仲裁槽，理由写在那段注释里）。
 *
 * 为什么单独成包：`agentDir` / 原子写 / 审计轮转 / `/proc` starttime 这几件事在四个插件里各写过一份，
 * 已经漂移过（pi-auto 的 audit.log 一度没轮转；`/proc stat` 解析两处各写一次）。这里只收**没有语义争议**
 * 的工具；有产品口径的（比如 mailbox 的投递、session-integrity 的 owner 协议）留在各自包里。
 *
 * 失败口径统一：**一律不抛**。读/写/轮转/判活失败只是「这次没做成」，调用方按少一次动作处理。
 *
 * 实现按域分在 `./src/`（paths / atomic / log / proc / time / identity / merge-tag / dispatch / helpers / ts-strip）；
 * 本文件是对外 barrel，显式列名重导出 43 个导出名（不使用 `export *`）。
 */
export { agentDir, homeDir, expandHome, canonPath, readJson, fileMtimeMs } from "./src/paths.mjs";
export { writeJsonAtomic, writeFileAtomic } from "./src/atomic.mjs";
export { DEFAULT_LOG_MAX_BYTES, rotateLog, rotateLogUnique, appendAuditLine } from "./src/log.mjs";
export { procStart, pidAlive } from "./src/proc.mjs";
export {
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
export { inChildProcess, bootMarker, sessionIdentity, deliverAsOf } from "./src/identity.mjs";
export { mergeBatch, NOTIFY_TAG_RE, notifyTag, parseNotifyTag, tagMessage } from "./src/merge-tag.mjs";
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
