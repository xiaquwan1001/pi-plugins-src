/**
 * pi-bash-timeout 配置解析（纯策略 + 两份只读 JSON 文件，无 pi 宿主 import）。
 *
 * 优先级（低 → 高）：内置默认 < 用户配置 `<agentDir>/bash-timeout.json` < 项目配置
 * `<cwd>/.pi/bash-timeout.json`（只能收紧不能放宽）< 环境变量（最高）。
 *
 * 任何非法值都不许变成「无上限」：非法/≤0/NaN/非数字一律回落上一层值（最终默认），
 * 并产出一条 issue 给扩展在启动时 `ctx.ui.notify` + 审计。项目配置试图放大（default/long/max
 * 变大，off false→true，idle 变大或 0 关闭看门狗，warn 变大）记一条 `source:"project"` 的
 * issue（文案含「只能收紧不能放宽」）并忽略该键。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir, createFingerprintCache, fileFingerprint } from "pi-plugin-kit";

export const DEFAULT_TIMEOUT_SEC = 1800;
export const DEFAULT_MAX_SEC = 21600;
export const DEFAULT_LONG_SEC = 14400;
export const DEFAULT_IDLE_SEC = 600;
export const DEFAULT_WARN_BEFORE_SEC = 60;

export const ENV_DEFAULT = "PI_BASH_TIMEOUT_DEFAULT_SEC";
export const ENV_MAX = "PI_BASH_TIMEOUT_MAX_SEC";
export const ENV_LONG = "PI_BASH_TIMEOUT_LONG_SEC";
export const ENV_IDLE = "PI_BASH_IDLE_TIMEOUT_SEC";
export const ENV_WARN = "PI_BASH_WARN_BEFORE_SEC";
export const ENV_OFF = "PI_BASH_TIMEOUT_OFF";
export const ENV_LONG_FLAG = "PI_BASH_LONG";

export const CONFIG_FILE_NAME = "bash-timeout.json";

/** pi 宿主 `resolveTimeoutMs` 的硬上限：`timeout * 1000 <= 2_147_483_647`。 */
export const MAX_HOST_TIMEOUT_SEC = 2_147_483.647;

export type Env = Record<string, string | undefined>;
export type ConfigSource = "env" | "user" | "project" | "relation";

export interface BashTimeoutConfig {
	defaultSec: number;
	maxSec: number;
	longSec: number;
	/** 无输出静默看门狗阈值（秒）；0 = 显式关闭 idle 看门狗（不覆写 bash）。 */
	idleTimeoutSec: number;
	/** idle 到点前多少秒先警告一次；解析后保证 ≤ idle/2（idle=0 时为 0）。 */
	warnBeforeSec: number;
	/** 仅显式豁免：为 true 时不注入默认上限、也不启用 idle 看门狗；显式 timeout 仍受 maxSec 上限约束。 */
	off: boolean;
}

export interface ConfigIssue {
	source: ConfigSource;
	field: string;
	value: unknown;
	fallback: number | boolean | null;
	message: string;
}

export interface ResolvedConfig {
	config: BashTimeoutConfig;
	issues: ConfigIssue[];
	paths: { user: string; project: string };
}

export interface LoadConfigOptions {
	env?: Env;
	agentDir?: string;
	/** 测试注入：返回 undefined 表示文件不存在；抛错按「读取失败」落 issue 并回落默认。 */
	readText?: (path: string) => string | undefined;
}

export const ENV_KEYS = [ENV_DEFAULT, ENV_MAX, ENV_LONG, ENV_IDLE, ENV_WARN, ENV_OFF] as const;

export function defaultConfig(): BashTimeoutConfig {
	return {
		defaultSec: DEFAULT_TIMEOUT_SEC,
		maxSec: DEFAULT_MAX_SEC,
		longSec: DEFAULT_LONG_SEC,
		idleTimeoutSec: DEFAULT_IDLE_SEC,
		warnBeforeSec: DEFAULT_WARN_BEFORE_SEC,
		off: false,
	};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 合法秒数：有限正数且不超过宿主硬上限；其余（含 0/负/NaN/非数字/字符串坏值）返回 undefined。 */
export function parseSeconds(raw: unknown): number | undefined {
	const n = parseFiniteSeconds(raw);
	if (n === undefined || n <= 0) return undefined;
	return n;
}

/** 非负秒数（idle/warn 允许 0 = 关闭）：其余（负数/NaN/非数字/超上限）返回 undefined。 */
export function parseNonNegativeSeconds(raw: unknown): number | undefined {
	const n = parseFiniteSeconds(raw);
	if (n === undefined || n < 0) return undefined;
	return n;
}

function parseFiniteSeconds(raw: unknown): number | undefined {
	let n: number;
	if (typeof raw === "number") n = raw;
	else if (typeof raw === "string") {
		const text = raw.trim();
		if (text === "") return undefined;
		n = Number(text);
	} else return undefined;
	if (!Number.isFinite(n) || n > MAX_HOST_TIMEOUT_SEC) return undefined;
	return n;
}

/** warn 提前量：idle 关闭（0）时一律为 0；否则不超过 idle/2。 */
export function clampWarnBeforeSec(idleTimeoutSec: number, warnBeforeSec: number): number {
	if (!(idleTimeoutSec > 0)) return 0;
	const max = idleTimeoutSec / 2;
	if (!Number.isFinite(warnBeforeSec) || warnBeforeSec <= 0) return 0;
	return Math.min(warnBeforeSec, max);
}

/** 真值 env 开关：只认 1/true/yes/on（大小写不敏感、trim）；其余返回 undefined。 */
export function parseEnvFlag(raw: unknown): boolean | undefined {
	if (raw === undefined || raw === null) return undefined;
	const text = String(raw).trim().toLowerCase();
	if (text === "") return undefined;
	if (["1", "true", "yes", "on"].includes(text)) return true;
	if (["0", "false", "no", "off"].includes(text)) return false;
	return undefined;
}

export function isLongFlagOn(env: Env = process.env): boolean {
	return parseEnvFlag(env?.[ENV_LONG_FLAG]) === true;
}

function isAbsent(raw: unknown): boolean {
	return raw === undefined || (typeof raw === "string" && raw.trim() === "");
}

const SEC_KEYS = ["defaultSec", "maxSec", "longSec"] as const;
type SecKey = (typeof SEC_KEYS)[number];
type NumericFieldKey = SecKey | "idleTimeoutSec" | "warnBeforeSec";
const KEY_OF_ENV: Record<string, NumericFieldKey> = {
	[ENV_DEFAULT]: "defaultSec",
	[ENV_MAX]: "maxSec",
	[ENV_LONG]: "longSec",
	[ENV_IDLE]: "idleTimeoutSec",
	[ENV_WARN]: "warnBeforeSec",
};
const NON_NEGATIVE_ENV_KEYS = new Set<string>([ENV_IDLE, ENV_WARN]);

/** 把非法/被拒的值缩成一行 40 字符的展示文本（配置 issue 与 policy 文案共用这一份）。 */
export function describeValue(value: unknown): string {
	if (typeof value === "string") return value.trim().slice(0, 40);
	try {
		return JSON.stringify(value)?.slice(0, 40) ?? String(value);
	} catch {
		return String(value).slice(0, 40);
	}
}

function applyNumericLayer(
	config: BashTimeoutConfig,
	raw: Record<string, unknown> | undefined,
	source: "user" | "project",
	issues: ConfigIssue[],
): void {
	if (raw === undefined) return;
	for (const key of SEC_KEYS) {
		if (!(key in raw)) continue;
		const value = raw[key];
		const parsed = parseSeconds(value);
		if (parsed === undefined) {
			issues.push({
				source,
				field: key,
				value,
				fallback: config[key],
				message: `${key} 非法（${describeValue(value)}），已回落 ${config[key]}`,
			});
			continue;
		}
		if (source === "project" && parsed > config[key]) {
			issues.push({
				source,
				field: key,
				value: parsed,
				fallback: config[key],
				message: `项目配置只能收紧不能放宽：${key}=${parsed} > ${config[key]}，已拒`,
			});
			continue;
		}
		config[key] = parsed;
	}
	// 阶段 2：idle 阈值 0 = 关闭看门狗（放松），项目配置把它从正数改成 0 视同放宽。
	if ("idleTimeoutSec" in raw) {
		const value = raw.idleTimeoutSec;
		const parsed = parseNonNegativeSeconds(value);
		if (parsed === undefined) {
			issues.push({
				source,
				field: "idleTimeoutSec",
				value,
				fallback: config.idleTimeoutSec,
				message: `idleTimeoutSec 非法（${describeValue(value)}），已回落 ${config.idleTimeoutSec}`,
			});
		} else {
			// 0 表示关闭看门狗：从关闭改为正数是收紧（启用），从正数改为 0 或变大才是放宽。
			const relaxes =
				config.idleTimeoutSec > 0 && (parsed === 0 || parsed > config.idleTimeoutSec);
			if (source === "project" && relaxes) {
				issues.push({
					source,
					field: "idleTimeoutSec",
					value: parsed,
					fallback: config.idleTimeoutSec,
					message: `项目配置只能收紧不能放宽：idleTimeoutSec=${parsed} 相对当前 ${config.idleTimeoutSec} 放宽/关闭了看门狗，已拒`,
				});
			} else {
				config.idleTimeoutSec = parsed;
			}
		}
	}
	if ("warnBeforeSec" in raw) {
		const value = raw.warnBeforeSec;
		const parsed = parseNonNegativeSeconds(value);
		if (parsed === undefined) {
			issues.push({
				source,
				field: "warnBeforeSec",
				value,
				fallback: config.warnBeforeSec,
				message: `warnBeforeSec 非法（${describeValue(value)}），已回落 ${config.warnBeforeSec}`,
			});
		} else if (source === "project" && parsed > config.warnBeforeSec) {
			issues.push({
				source,
				field: "warnBeforeSec",
				value: parsed,
				fallback: config.warnBeforeSec,
				message: `项目配置只能收紧不能放宽：warnBeforeSec=${parsed} > ${config.warnBeforeSec}，已拒`,
			});
		} else {
			config.warnBeforeSec = parsed;
		}
	}
	if (!("off" in raw)) return;
	const off = raw.off;
	if (typeof off !== "boolean") {
		issues.push({
			source,
			field: "off",
			value: off,
			fallback: config.off,
			message: `off 必须是布尔值（${describeValue(off)}），已回落 ${config.off}`,
		});
		return;
	}
	if (source === "project" && off === true && !config.off) {
		issues.push({
			source,
			field: "off",
			value: off,
			fallback: config.off,
			message: "项目配置只能收紧不能放宽：off=true 会关闭默认注入，已拒",
		});
		return;
	}
	config.off = off;
}

/** 纯函数：由已解析的 user/project JSON 对象 + env 合并出最终配置与 issues。 */
export function resolveConfigFromSources(input: {
	env?: Env;
	user?: unknown;
	project?: unknown;
}): { config: BashTimeoutConfig; issues: ConfigIssue[] } {
	const env = input.env ?? process.env;
	const config = defaultConfig();
	const issues: ConfigIssue[] = [];

	const user = input.user;
	if (user !== undefined && !isPlainObject(user)) {
		issues.push({
			source: "user",
			field: "(file)",
			value: user,
			fallback: null,
			message: "用户配置必须是 JSON 对象，已忽略",
		});
	} else {
		applyNumericLayer(config, user, "user", issues);
	}

	const project = input.project;
	if (project !== undefined && !isPlainObject(project)) {
		issues.push({
			source: "project",
			field: "(file)",
			value: project,
			fallback: null,
			message: "项目配置必须是 JSON 对象，已忽略",
		});
	} else {
		applyNumericLayer(config, project, "project", issues);
	}

	// 环境变量最高优先，可放宽（显式豁免）。
	for (const key of ENV_KEYS) {
		if (key === ENV_OFF) continue;
		const raw = env?.[key];
		if (isAbsent(raw)) continue;
		const field = KEY_OF_ENV[key];
		const parsed = NON_NEGATIVE_ENV_KEYS.has(key) ? parseNonNegativeSeconds(raw) : parseSeconds(raw);
		if (parsed === undefined) {
			issues.push({
				source: "env",
				field: key,
				value: raw,
				fallback: config[field],
				message: `${key} 非法（${describeValue(raw)}），已回落 ${config[field]}`,
			});
			continue;
		}
		config[field] = parsed;
	}

	const offRaw = env?.[ENV_OFF];
	if (!isAbsent(offRaw)) {
		const parsed = parseEnvFlag(offRaw);
		if (parsed === undefined) {
			issues.push({
				source: "env",
				field: ENV_OFF,
				value: offRaw,
				fallback: config.off,
				message: `${ENV_OFF} 非法（${describeValue(offRaw)}），已回落 ${config.off}`,
			});
		} else {
			config.off = parsed;
		}
	}

	// 关系约束：注入档 / long 档不得超过硬上限。
	for (const key of ["defaultSec", "longSec"] as const) {
		if (config[key] > config.maxSec) {
			issues.push({
				source: "relation",
				field: key,
				value: config[key],
				fallback: config.maxSec,
				message: `${key}=${config[key]} 超过 maxSec=${config.maxSec}，已压到 maxSec`,
			});
			config[key] = config.maxSec;
		}
	}
	// 关系约束：idle=0 时 warn 归零（看门狗关闭，不留无意义的提前量）；否则 warn ≤ idle/2。
	if (config.idleTimeoutSec === 0) {
		config.warnBeforeSec = 0;
	} else if (config.warnBeforeSec > config.idleTimeoutSec / 2) {
		const clamped = config.idleTimeoutSec / 2;
		issues.push({
			source: "relation",
			field: "warnBeforeSec",
			value: config.warnBeforeSec,
			fallback: clamped,
			message: `warnBeforeSec=${config.warnBeforeSec} 超过 idleTimeoutSec/2=${clamped}，已压到 ${clamped}`,
		});
		config.warnBeforeSec = clamped;
	}
	return { config, issues };
}

export function bashTimeoutConfigPaths(
	cwd: string,
	options: { agentDir?: string; env?: Env } = {},
): { user: string; project: string } {
	const dir = options.agentDir ?? agentDir(options.env);
	return {
		user: join(dir, CONFIG_FILE_NAME),
		project: join(cwd, ".pi", CONFIG_FILE_NAME),
	};
}

function parseJsonFile(
	text: string | undefined,
	source: "user" | "project",
	path: string,
	issues: ConfigIssue[],
): unknown {
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text) as unknown;
	} catch (error) {
		issues.push({
			source,
			field: path,
			value: null,
			fallback: null,
			message: `配置文件 JSON 解析失败（${(error as Error).message}），已忽略`,
		});
		return undefined;
	}
}

export function loadBashTimeoutConfig(cwd: string, options: LoadConfigOptions = {}): ResolvedConfig {
	const env = options.env ?? process.env;
	const paths = bashTimeoutConfigPaths(cwd, { agentDir: options.agentDir, env });
	const issues: ConfigIssue[] = [];
	const readSource = (path: string, source: "user" | "project"): string | undefined => {
		try {
			if (options.readText) return options.readText(path);
			return existsSync(path) ? readFileSync(path, "utf8") : undefined;
		} catch (error) {
			issues.push({
				source,
				field: path,
				value: null,
				fallback: null,
				message: `配置文件读取失败（${(error as Error).message}），已忽略`,
			});
			return undefined;
		}
	};
	const userRaw = parseJsonFile(readSource(paths.user, "user"), "user", paths.user, issues);
	const projectRaw = parseJsonFile(readSource(paths.project, "project"), "project", paths.project, issues);
	const resolved = resolveConfigFromSources({ env, user: userRaw, project: projectRaw });
	return { config: resolved.config, issues: [...issues, ...resolved.issues], paths };
}

/** 配置指纹：cwd + 两份文件 mtime + 相关 env；任一变化即重读（编辑配置/env 无需 /reload）。 */
export function bashTimeoutConfigFingerprint(cwd: string, env: Env = process.env, options: { agentDir?: string } = {}): string {
	const paths = bashTimeoutConfigPaths(cwd, { agentDir: options.agentDir, env });
	const mtimes = fileFingerprint([paths.user, paths.project]);
	const envPart = ENV_KEYS.map((key) => `${key}=${env?.[key] ?? ""}`).join(";");
	const flagPart = `${ENV_LONG_FLAG}=${env?.[ENV_LONG_FLAG] ?? ""}`;
	return `${paths.user}:${mtimes}:${envPart}:${flagPart}`;
}

/**
 * 进程内配置缓存（按 cwd + 指纹失效）：指纹含 cwd + mtime + env，env 热改即时生效；不节流（每次调用最多
 * 两次 stat，也不会读到旧配置）；返回值带 `issues` 供调用方回报坏配置/读取失败；只在 `session_start`
 * 之类显式 `invalidate()` 时清除快照。
 *
 * 底层用 kit 原语 `createFingerprintCache`（实例级快照 + key/指纹，`minIntervalMs: 0` 不节流）；本类只管本包语义。
 */
export class BashTimeoutConfigCache {
	private readonly cache: {
		get: (ctx: { cwd: string; env: Env }) => ResolvedConfig;
		invalidate: () => void;
	};
	private readonly options: LoadConfigOptions;

	constructor(options: LoadConfigOptions = {}) {
		this.options = options;
		this.cache = createFingerprintCache({
			key: (ctx: { cwd: string; env: Env }) => ctx.cwd,
			fingerprint: (ctx: { cwd: string; env: Env }) =>
				bashTimeoutConfigFingerprint(ctx.cwd, ctx.env, { agentDir: options.agentDir }),
			load: (ctx: { cwd: string; env: Env }) => loadBashTimeoutConfig(ctx.cwd, { ...options, env: ctx.env }),
		});
	}

	invalidate(): void {
		this.cache.invalidate();
	}

	get(cwd: string, env: Env = this.options.env ?? process.env): ResolvedConfig {
		return this.cache.get({ cwd, env });
	}
}
