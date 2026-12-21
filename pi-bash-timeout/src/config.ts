/**
 * pi-bash-timeout 配置解析（纯策略 + 两份只读 JSON 文件，无 pi 宿主 import）。
 *
 * 优先级（低 → 高）：内置默认 < 用户配置 `<agentDir>/bash-timeout.json` < 项目配置
 * `<cwd>/.pi/bash-timeout.json`（只能收紧不能放宽）< 环境变量（最高）。
 *
 * 任何非法值都不许变成「无上限」：非法/≤0/NaN/非数字一律回落上一层值（最终默认），
 * 并产出一条 issue 给扩展在启动时 `ctx.ui.notify` + 审计。项目配置试图放大（default/long/max
 * 变大，或 off false→true）记一条 `source:"project"` 的 issue（文案含「只能收紧不能放宽」）并忽略该键。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir, fileMtimeMs } from "pi-plugin-kit";

export const DEFAULT_TIMEOUT_SEC = 1800;
export const DEFAULT_MAX_SEC = 21600;
export const DEFAULT_LONG_SEC = 14400;

export const ENV_DEFAULT = "PI_BASH_TIMEOUT_DEFAULT_SEC";
export const ENV_MAX = "PI_BASH_TIMEOUT_MAX_SEC";
export const ENV_LONG = "PI_BASH_TIMEOUT_LONG_SEC";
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
	/** 仅显式豁免：为 true 时不注入默认上限；显式 timeout 仍受 maxSec 上限约束。 */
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

export const ENV_KEYS = [ENV_DEFAULT, ENV_MAX, ENV_LONG, ENV_OFF] as const;

export function defaultConfig(): BashTimeoutConfig {
	return {
		defaultSec: DEFAULT_TIMEOUT_SEC,
		maxSec: DEFAULT_MAX_SEC,
		longSec: DEFAULT_LONG_SEC,
		off: false,
	};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 合法秒数：有限正数且不超过宿主硬上限；其余（含 0/负/NaN/非数字/字符串坏值）返回 undefined。 */
export function parseSeconds(raw: unknown): number | undefined {
	let n: number;
	if (typeof raw === "number") n = raw;
	else if (typeof raw === "string") {
		const text = raw.trim();
		if (text === "") return undefined;
		n = Number(text);
	} else return undefined;
	if (!Number.isFinite(n) || n <= 0 || n > MAX_HOST_TIMEOUT_SEC) return undefined;
	return n;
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
const KEY_OF_ENV: Record<string, SecKey> = {
	[ENV_DEFAULT]: "defaultSec",
	[ENV_MAX]: "maxSec",
	[ENV_LONG]: "longSec",
};

function describeValue(value: unknown): string {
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
		const parsed = parseSeconds(raw);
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
	return { config, issues };
}

export function configPaths(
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
	const paths = configPaths(cwd, { agentDir: options.agentDir, env });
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

/** 配置指纹：两份文件 mtime + 相关 env；任一变化即重读（编辑配置无需 /reload）。 */
export function configFingerprint(cwd: string, env: Env = process.env, options: { agentDir?: string } = {}): string {
	const paths = configPaths(cwd, { agentDir: options.agentDir, env });
	const mtimes = [fileMtimeMs(paths.user) ?? "-", fileMtimeMs(paths.project) ?? "-"].join("|");
	const envPart = ENV_KEYS.map((key) => `${key}=${env?.[key] ?? ""}`).join(";");
	const flagPart = `${ENV_LONG_FLAG}=${env?.[ENV_LONG_FLAG] ?? ""}`;
	return `${paths.user}:${mtimes}:${envPart}:${flagPart}`;
}

/** 进程内配置缓存（按 cwd + 指纹失效）；每次调用最多两次 stat，不节流也不会读到旧配置。 */
export class ConfigCache {
	private snapshot: { cwd: string; fingerprint: string; value: ResolvedConfig } | undefined;
	private readonly options: LoadConfigOptions;

	constructor(options: LoadConfigOptions = {}) {
		this.options = options;
	}

	invalidate(): void {
		this.snapshot = undefined;
	}

	get(cwd: string, env: Env = this.options.env ?? process.env): ResolvedConfig {
		const fingerprint = configFingerprint(cwd, env, { agentDir: this.options.agentDir });
		const current = this.snapshot;
		if (current && current.cwd === cwd && current.fingerprint === fingerprint) return current.value;
		const value = loadBashTimeoutConfig(cwd, { ...this.options, env });
		this.snapshot = { cwd, fingerprint, value };
		return value;
	}
}
