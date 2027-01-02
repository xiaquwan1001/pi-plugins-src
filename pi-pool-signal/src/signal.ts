/**
 * 模型池只读信号核心（纯 I/O + 渲染，可离线单测）。
 *
 * 契约真源在网关侧：`pool-signal signal --json`（schema `pool-signal/1`），
 * 兜底读网关发布的 `~/.local/state/pool-signal/signal.json`。本模块**不读**网关内部 state 文件，
 * 也**不重算** state/阈值；只做：取数 → 校验 schema → 过期判 unknown → 摘要渲染。
 */
import { execFile, type ExecException } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";

import { expandHome, homeDir } from "pi-plugin-kit";

export const SCHEMA = "pool-signal/1";

export const STATES = [
	"healthy",
	"flaky",
	"rpm_throttled",
	"quota_cooldown",
	"upstream_blocked",
	"unknown",
] as const;

// 网关内部 HTTP 超时为 1.5 s，给进程启动和 CLI 自己的文件回退留出时间。
export const DEFAULT_CLI_TIMEOUT_MS = 2500;
const runCli = promisify(execFile);
/** 契约读数超过这个年龄就当 unknown（网关侧落盘 5–10 s 级；60 s 是消费方宽容上限）。 */
export const MAX_AGE_S = 60;
/** 允许的时钟/写入抖动：ts 比 now 超前超过这个秒数视为不可信的未来时间。 */
export const FUTURE_TOLERANCE_S = 5;
/** epoch 秒到 5138 年才会到 1e11；超过它基本可断定上游把 ts 写成了毫秒。 */
export const TS_MS_THRESHOLD = 1e11;
const MAX_BUFFER = 1024 * 1024;

export type SignalState = (typeof STATES)[number];
export type Detail = "summary" | "full";

export interface RetryBlock {
	meaningful?: boolean;
	after_s?: number;
	until?: number | null;
	until_in_s?: number | null;
	reason?: string;
}

export interface SignalPayload {
	schema: string;
	ts: number;
	state: SignalState;
	severity?: string;
	confidence?: string;
	summary?: string;
	retry?: RetryBlock | null;
	signal?: Record<string, any> | null;
	data_sources?: Record<string, any> | null;
	[key: string]: any;
}

export interface SignalMeta {
	source: "cli" | "file" | "none";
	age_s: number | null;
	stale?: boolean;
	error?: string;
	group?: string;
	original_state?: string;
}

export interface SignalResult {
	payload: SignalPayload;
	meta: SignalMeta;
}

export interface CollectOptions {
	env?: NodeJS.ProcessEnv;
	now?: number;
	group?: string;
	timeoutMs?: number;
	preferFile?: boolean;
}

/** CLI 二进制定位：`PI_POOL_SIGNAL_BIN` > `$HOME/bin/pool-signal`；不赌 PATH。 */
export function resolveBinPath(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
	const raw = typeof env.PI_POOL_SIGNAL_BIN === "string" ? env.PI_POOL_SIGNAL_BIN.trim() : "";
	if (raw) return String(expandHome(raw, env));
	return path.join(homeDir(env), "bin", "pool-signal");
}

/** 显式文件优先；否则与网关 CLI 用同一状态目录，避免超时后串到另一个池。 */
export function resolveContractFile(env: NodeJS.ProcessEnv = process.env): string {
	const file = env.PI_POOL_SIGNAL_FILE?.trim();
	if (file) return String(expandHome(file, env));
	const dir = env.POOL_SIGNAL_STATE_DIR || path.join(homeDir(env), ".local", "state", "pool-signal");
	return path.join(dir, "signal.json");
}

function oneLine(text: unknown, max = 240): string {
	return String(text ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

/** 两条通道都与网关 signal --json 一致：只去掉顶层逐账号明细。 */
export function parseSignal(text: string): { ok: true; value: SignalPayload } | { ok: false; error: string } {
	let value: any;
	try {
		value = JSON.parse(text);
	} catch {
		// JSON.parse 的错误可能带原文片段，不能把坏快照写进会话。
		return { ok: false, error: "invalid JSON" };
	}
	if (value && typeof value === "object") delete value.keys;
	return validateSignal(value);
}

export function validateSignal(value: any): { ok: true; value: SignalPayload } | { ok: false; error: string } {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "payload is not an object" };
	if (value.schema !== SCHEMA) return { ok: false, error: `unsupported schema: ${String(value.schema ?? "missing")}` };
	if (typeof value.ts !== "number" || !Number.isFinite(value.ts)) return { ok: false, error: "missing/invalid ts" };
	if (!STATES.includes(value.state)) return { ok: false, error: `unknown state: ${String(value.state ?? "missing")}` };
	if (value.state !== "unknown" && (!value.retry || typeof value.retry !== "object")) return { ok: false, error: "missing retry block" };
	if (value.signal != null && typeof value.signal !== "object") return { ok: false, error: "invalid signal block" };
	if (value.state !== "unknown" && !value.signal) return { ok: false, error: "missing signal block" };
	return { ok: true, value: value as SignalPayload };
}

/** 本地合成 unknown/degraded（不编造 quota/rpm 字段；任何异常都走这里）。 */
export function unknownPayload(
	now: number,
	reason: string,
	summary: string,
): SignalPayload {
	return {
		schema: SCHEMA,
		ts: Math.floor(now),
		state: "unknown",
		severity: "warn",
		confidence: "degraded",
		summary: oneLine(summary, 240),
		retry: { meaningful: true, after_s: 0, until: null, until_in_s: null, reason },
		signal: null,
		data_sources: null,
	};
}

function finalize(value: SignalPayload, now: number, meta: SignalMeta): SignalResult {
	const age = now - value.ts;
	// 上游把 ts 写成毫秒（如 1.7e12）时 age 是巨大负值，单向 stale 判断会漏放成「永不过期」。
	if (Number.isFinite(value.ts) && value.ts > TS_MS_THRESHOLD) {
		const degraded = unknownPayload(
			now,
			"ts-unit",
			`signal unavailable: contract ts=${value.ts} looks like milliseconds, expected epoch seconds; treat as unknown`,
		);
		return {
			payload: degraded,
			meta: { ...meta, age_s: null, stale: true, original_state: value.state },
		};
	}
	if (Number.isFinite(age) && age < -FUTURE_TOLERANCE_S) {
		const degraded = unknownPayload(
			now,
			"future-ts",
			`signal unavailable: contract ts=${value.ts} is ${Math.round(-age)}s in the future; treat as unknown`,
		);
		return {
			payload: degraded,
			meta: { ...meta, age_s: Math.round(age), stale: true, original_state: value.state },
		};
	}
	if (Number.isFinite(age) && age > MAX_AGE_S) {
		const stale = unknownPayload(now, "probe-stale", `signal stale: age ${Math.round(age)}s (contract ts=${value.ts})`);
		return {
			payload: stale,
			meta: { ...meta, age_s: Math.round(age), stale: true, original_state: value.state },
		};
	}
	// 容忍范围内的小幅未来 ts 保留真实负 age_s，不静默抹成 0。
	return { payload: value, meta: { ...meta, age_s: Number.isFinite(age) ? Math.round(age) : null, stale: false } };
}

/** 网关 CLI 已负责 HTTP → 文件。这里只在 CLI 不可用或输出损坏时救援。 */
export async function collectSignal(opts: CollectOptions = {}): Promise<SignalResult> {
	const env = opts.env ?? process.env;
	const group = opts.group?.trim();
	const now = () => opts.now ?? Date.now() / 1000;
	const timeout = opts.timeoutMs && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_CLI_TIMEOUT_MS;
	const errors: string[] = [];
	const unavailable = (source: SignalMeta["source"], reason: string): SignalResult => ({
		payload: unknownPayload(now(), "probe-stale", "signal unavailable: " + reason),
		meta: { source, age_s: null, stale: false, error: errors.join("; "), ...(group ? { group } : {}) },
	});

	if (!opts.preferFile) {
		const args = ["signal", "--json", ...(group ? ["--group", group] : [])];
		try {
			const { stdout } = await runCli(resolveBinPath(env), args, { env, timeout, maxBuffer: MAX_BUFFER, encoding: "utf8" });
			const parsed = parseSignal(stdout);
			if (parsed.ok) return finalize(parsed.value, now(), { source: "cli", age_s: null, ...(group ? { group } : {}) });
			errors.push("cli invalid payload: " + parsed.error);
		} catch (err) {
			const e = err as ExecException;
			if (e.code === 2) {
				const detail = group ? "unknown group or invalid CLI arguments" : "invalid CLI arguments";
				errors.push(detail);
				return unavailable("cli", "cli usage error (exit 2): " + detail);
			}
			const timedOut = e.killed || e.signal === "SIGTERM" || e.code === "ETIMEDOUT";
			errors.push(timedOut ? `timeout ${timeout}ms` : `cli failed: ${e.code ?? e.signal ?? "unknown"}`);
		}
	}

	if (group) return unavailable("none", `group=${group} requires pool-signal CLI (${errors.join("; ")})`);
	try {
		const parsed = parseSignal(fs.readFileSync(resolveContractFile(env), "utf8"));
		if (parsed.ok) return finalize(parsed.value, now(), { source: "file", age_s: null });
		errors.push("file invalid payload: " + parsed.error);
		return unavailable("file", errors.join("; "));
	} catch (err) {
		errors.push("file read failed: " + (err instanceof Error ? err.message : String(err)));
		return unavailable("none", errors.join("; "));
	}
}

function fmtPct(v: any): string {
	if (v == null || typeof v !== "object") return "null";
	return ["3h", "12h", "24h"]
		.map((k) => `${k}:${typeof v[k] === "number" ? Math.round(v[k] * 10) / 10 : "null"}`)
		.join(",");
}

/** 渲染 summary（固定 k=v 行 + summary 一行；≤6 行，无 ANSI）。 */
export function formatSummary(payload: SignalPayload, meta: SignalMeta = { source: "none", age_s: null }): string {
	const retry = (payload.retry ?? {}) as RetryBlock;
	const until = retry.until == null ? "null" : String(retry.until);
	const untilIn = retry.until_in_s == null ? "" : ` retry.until_in_s=${retry.until_in_s}`;
	const lines: string[] = [
		`state=${payload.state} severity=${payload.severity ?? "warn"} confidence=${payload.confidence ?? "degraded"}`,
		`retry.meaningful=${Boolean(retry.meaningful)} retry.after_s=${typeof retry.after_s === "number" ? retry.after_s : 0} retry.until=${until}${untilIn} retry.reason=${retry.reason ?? "none"}`,
	];

	const signal = payload.signal;
	if (signal && typeof signal === "object") {
		const parts: string[] = [];
		const quota = signal.quota;
		if (quota && typeof quota === "object") {
			parts.push(
				`quota.binding=${quota.binding ?? "unknown"}`,
				`pool_pct=[${fmtPct(quota.pool_pct)}]`,
				`exhausted_keys=${Array.isArray(quota.exhausted_keys) ? quota.exhausted_keys.length : 0}`,
			);
		}
		const rpm = signal.rpm;
		if (rpm && typeof rpm === "object") {
			parts.push(
				`rpm.available_keys=${rpm.available_keys ?? "null"}`,
				`rpm.saturated=${Boolean(rpm.saturated)}`,
			);
		}
		const upstream = signal.upstream;
		if (upstream && typeof upstream === "object") {
			parts.push(
				`degraded_groups=${JSON.stringify(Array.isArray(upstream.degraded_groups) ? upstream.degraded_groups : [])}`,
				`inflight=${upstream.inflight ?? "null"}`,
			);
		}
		if (parts.length) lines.push(parts.join(" "));
	}

	const summary = oneLine(payload.summary || `${payload.state}`, 240);
	lines.push(`summary: ${summary}`);
	if (meta.error || (meta.source && meta.source !== "cli" && meta.source !== "none")) {
		lines.push(`source=${meta.source}${meta.error ? ` error=${oneLine(meta.error, 120)}` : ""}`);
	}
	return lines.slice(0, 6).join("\n");
}

/** 工具正文：summary 默认 ≤6 行；full 与 CLI 一样省略顶层 keys。 */
export function renderSignal(result: SignalResult, detail: Detail = "summary"): string {
	if (detail === "full") return JSON.stringify(result.payload, null, 2);
	return formatSummary(result.payload, result.meta);
}

export function payloadAgeSeconds(payload: SignalPayload, now = Date.now() / 1000): number | null {
	return Number.isFinite(payload.ts) ? Math.round(now - payload.ts) : null;
}
