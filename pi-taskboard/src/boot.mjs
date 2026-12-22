// boot.mjs —— `taskboard boot` 的对外 barrel：实现在 src/boot/ 子模块，导出名与行为保持不变。
//
// 语义逐条对齐 pi-hub 的 boot 判定链与 CLI 行为（只做 HTTP 薄客户端，不引 hub 源码、不 shell 调 hub）：
//   - 配置 v1：`{version:1, limits?, sessions:[{cwd,name?,model?,enabled?,maxAgeHours?,
//     at?,every?,windowMinutes?,quota?/limits?}]}`，默认 `~/.config/pi-hub/boot-sessions.json`
//     （`PI_TASKBOARD_BOOT_CONFIG` > `PI_HUB_CONFIG_DIR/boot-sessions.json` > 默认）。
//     `prompt` 字段已废弃：解析不报错、归一化 `prompt:null` 并收 warnings（prompt_deprecated），首轮由
//     pi-auto boot-brief 从项目 `.pi/boot/INBOX.md`/pointers 单通道注入；`POST /v1/sessions` 一律带 `boot:true`。
//   - 状态 v2：`{version:2, runs:{<realCwd>|<tick>:ISO}, days:{<YYYY-MM-DD>:{<realCwd>:{kickoffs:N}}}}`，
//     与 hub 的 boot-state.json 完全兼容（可读 v1，只留最近 7 天）。
//   - 判定顺序：schedule → disabled → inactive → missing_dir → live → expired →
//     quota_kickoffs/quota_cost → too_many_live。
//   - tick 分工：boot=无 at/every + 桌面闸门；schedule=有 at/every（不过闸门）；all=都跑。
//   - 退出码：配置读不了 / JSON 坏 / 字段非法 = 2；其余（含全 skip）= 0；用法错 = 2。
export { DEFAULT_HUB_PORT, hubConfigDir, normalizeHubHost } from "pi-hub-client";
export { parseDurationMs } from "pi-plugin-kit";

export {
	BOOT_CONFIG_VERSION,
	BOOT_CONFIG_FILE,
	DEFAULT_MAX_AGE_HOURS,
	BOOT_EXIT_CONFIG,
	bootConfigPath,
	bootStatePath,
	defaultBootConfigPath,
	defaultBootStatePath,
	realpathSafe,
	normalizeWorkspacePath,
	normalizeBootSession,
	parseBootConfig,
	readBootConfig,
	readBootFile,
	latestActivityByCwd,
	mergeBootSessions,
	bootBriefUsable,
} from "./boot/config.mjs";

export {
	BOOT_STATE_FILE,
	BOOT_STATE_VERSION,
	BOOT_STATE_LEGACY_VERSIONS,
	BOOT_DAY_KEEP,
	localDateKey,
	localDayStartMs,
	readBootLedger,
	readBootState,
	bootStateContent,
	pruneDays,
	kickoffsToday,
	recordKickoff,
	writeBootState,
} from "./boot/ledger.mjs";

export {
	DEFAULT_WINDOW_MINUTES,
	MIN_WINDOW_MINUTES,
	MAX_WINDOW_MINUTES,
	BOOT_TICKS,
	AT_CATCH_UP_MS,
	BootConfigError,
	parseCronSchedule,
	cronMatches,
	parseAtLocal,
	normalizeSchedule,
	normalizeLimits,
	effectiveLimits,
	quotaDecision,
	bootTickOf,
	bootStateKey,
	scheduleDecision,
	describeDuration,
} from "./boot/schedule.mjs";

export {
	DEFAULT_POLL_MS,
	DESKTOP_UNIT,
	planBootSessions,
	executeBoot,
	bootTimeMs,
	isDesktopActive,
	awaitDesktopGate,
} from "./boot/decide.mjs";

export { resolveHubEndpoint, hubRequest, resolveMaxLive } from "./boot/hub.mjs";

export { BOOT_OPEN_TIMEOUT_MS, bootUsage, runBoot } from "./boot/run.mjs";
export { validateBootSources } from "./boot/validate.mjs";
