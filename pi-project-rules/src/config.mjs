/**
 * pi-project-rules config —— 本地配置加载与项目根/形状解析。
 */
import path from "node:path";
import { agentDir, canonPath, expandHome, readJson } from "pi-plugin-kit";

export const RULES_DIR = ".pi/rules";
export const REGISTRY_REL = ".pi/rules/registry.json";
export const DEFAULT_CONFIRM_TIMEOUT_MS = 120_000;

export function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadLocalConfig(env = process.env) {
	const file = path.join(agentDir(env), "project-rules", "config.json");
	const raw = readJson(file);
	const cfg = { enabled: true, confirmTimeoutMs: DEFAULT_CONFIRM_TIMEOUT_MS };
	if (isRecord(raw)) {
		if (raw.enabled === false) cfg.enabled = false;
		if (typeof raw.confirmTimeoutMs === "number" && Number.isFinite(raw.confirmTimeoutMs)) {
			cfg.confirmTimeoutMs = Math.min(600_000, Math.max(1_000, Math.floor(raw.confirmTimeoutMs)));
		}
	}
	return cfg;
}

/** 项目根的真实路径；不存在时退回 resolve。 */
export function projectRoot(cwd, env = process.env) {
	const expanded = typeof cwd === "string" && cwd ? expandHome(cwd, env) : "";
	return canonPath(expanded || process.cwd(), env);
}
