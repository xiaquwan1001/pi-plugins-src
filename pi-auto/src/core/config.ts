/**
 * 配置：首装写 `config.json`（auto 默认开的持久口径），以及「上游/工具错误结束后轻推几次、
 * aborted 推不推」这套 env 可调策略。
 *
 * 只读 env + 本地文件；不 import 宿主 pi API，配置路径一律经 paths.autoRoot()。
 */
import fs from "node:fs";
import path from "node:path";

import { autoRoot, isBootSession } from "./paths.ts";

/** 上游/工具错误结束后的 mailbox 轻推间隔（ms）：15s → 30s → 1m → 2m → 5m，之后固定 5m。 */
export const NUDGE_DELAYS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
/** 错误轻推的默认次数上限（用尽即闭嘴，直到下一轮 completed 才重新起算）。`PI_AUTO_NUDGE_MAX` 可改，0 = 关掉。 */
const NUDGE_MAX_DEFAULT = 3;

/** aborted 是否也轻推：默认**不推**（aborted 恒由某方主动 abort 触发，最常见就是人按 Esc）。 */
export function nudgeOnAbort(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_AUTO_NUDGE_ON_ABORT?.trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "on" || raw === "yes";
}

export function nudgeMax(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.PI_AUTO_NUDGE_MAX?.trim();
	if (raw === undefined || raw === "") return NUDGE_MAX_DEFAULT;
	const n = Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : NUDGE_MAX_DEFAULT;
}

// ---------------------------------------------------------------- 首装默认值
//
// 首次运行（`state/auto/config.json` 不存在）时写一份配置：auto **默认开**（之后每个会话都按
// `defaultOn` 起；`PI_AUTO_DEFAULT_ON=0|off|false|no` 可关）。

export type AutoConfig = {
	version: 1;
	/** 首次运行（= 安装）时刻。 */
	installedAt: string;
	/** 新会话的默认开关（首装为 true）。 */
	defaultOn: boolean;
};

export function configPath(): string {
	return path.join(autoRoot(), "config.json");
}

export function readConfig(): AutoConfig | null {
	try {
		const raw = JSON.parse(fs.readFileSync(configPath(), "utf8")) as Partial<AutoConfig> | null;
		if (!raw || typeof raw !== "object") return null;
		return {
			version: 1,
			installedAt: typeof raw.installedAt === "string" ? raw.installedAt : new Date().toISOString(),
			// 老配置（没这个键）按「开」处理：首装默认开是本插件的口径
			defaultOn: typeof raw.defaultOn === "boolean" ? raw.defaultOn : true,
		};
	} catch {
		return null;
	}
}

export function writeConfig(cfg: AutoConfig): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		const file = configPath();
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* 配置写不进去 = 按缺省口径走，不阻断会话 */
	}
}

/** 首装时的默认开关：默认开，`PI_AUTO_DEFAULT_ON=0|off|false|no` 可关。 */
export function envDefaultOnOverride(env: NodeJS.ProcessEnv = process.env): boolean | null {
	const raw = (env.PI_AUTO_DEFAULT_ON ?? "").trim().toLowerCase();
	if (!raw) return null;
	return !(raw === "0" || raw === "off" || raw === "false" || raw === "no");
}

export function envDefaultOn(env: NodeJS.ProcessEnv = process.env): boolean {
	return envDefaultOnOverride(env) ?? true;
}

/** 本会话的初始开关：自动化会话恒开；否则 env 覆盖 > 首装配置 > 缺省开。 */
export function initialKeepAlive(cfg: AutoConfig | null, boot = isBootSession(), env: NodeJS.ProcessEnv = process.env): boolean {
	if (boot) return true;
	const override = envDefaultOnOverride(env);
	if (override !== null) return override;
	return cfg ? cfg.defaultOn : true;
}
