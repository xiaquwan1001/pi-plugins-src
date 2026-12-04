/**
 * nightly（原独立仓 pi-nightly，2026-12-05 并入 boot-agents）—— 夜间收尾：**在会话内**发生，
 * 而不是脚本在门外扫进程。并进来的理由：它只在无人值守的夜里有效，时刻表读本仓 nightly.json，
 * 心跳/唤醒状态写 boot-agents 的 state 目录，wrapup.sh 又拿它的心跳做「已覆盖」判据——
 * 三者是一套东西，独立成仓（更别说发 npm）只会让契约漂移。
 *
 * 形态（2026-12-04 定）：收尾提醒是「伴随会话」的能力，天然属于扩展——
 *   - 每个 TUI/RPC 会话都加载本扩展，于是「谁在工作」不需要被猜：进程活着就一定加载了；
 *   - 子代理进程（foreground child）不加载 ambient 扩展；即便加载了，这里也按
 *     `PI_SUBAGENT_*` 主动退出，收尾永远只找父会话；
 *   - 投递走 `pi.sendUserMessage(..., {deliverAs:"followUp"})`，真正进入上下文、会起一轮；
 *   - 同时写两样外部可读的事实：`heartbeat/<pid>.json`（谁在线）与 `wake/<slug>.json`
 *     （今早该不该拉起这个仓），脚本只读这些文件，不再抓 tmux pane / 日志。
 *
 * 时刻与文案不在这里硬编码：唯一来源是 `~/.pi/boot-agents/nightly.json`
 * （bash 侧 `lib.sh` 的 `boot_night_*` 读同一份）。断电由外部电源 + BIOS 硬切，
 * 所以硬截断必须早于断电，且「明天要做什么」要在 notify 阶段就开始落盘。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { statePath } from "./pi-auto.ts";

export type Phase = "preview" | "notify" | "finalize" | "hardstop";
export type NightTimes = { notify: number; finalize: number; hardstop: number; breakAt: string; breakMin: number };

export type NightConfig = {
	notify: string;
	finalize: string;
	hardstop: string;
	break: { weekday: string; weekend: string };
	weekend: { finalize: string; hardstop: string };
	messages: Record<"notify" | "finalize" | "hardstop", string>;
};

export const DEFAULTS: NightConfig = {
	notify: "23:00",
	finalize: "23:10",
	hardstop: "23:20",
	break: { weekday: "23:30", weekend: "24:00" },
	weekend: { finalize: "23:45", hardstop: "23:55" },
	messages: {
		notify: "【{notify} 夜间收尾】提交+推送+落盘，未完成项写 memory/plans；断电 {break}，硬截断 {hardstop}。明天还要做就调 night_wake。",
		finalize: "【{finalize} 收尾复核】最后一轮：提交+推送+落盘后停（{hardstop} 强制收工）。",
		hardstop: "【{hardstop} 硬截断】立即把当前状态落到 summary/memory 后停（{break} 断电）。",
	},
};

const STATUS_KEY = "pi-nightly";
const TICK_MS = 30_000;
const HEARTBEAT_MS = 30_000;

// ---------------------------------------------------------------- 纯函数（可单测）

/** "HH:MM" → 分钟；允许 "24:00"=1440。非法返回 null。 */
export function hmToMin(value: string): number | null {
	const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
	if (!m) return null;
	const h = Number(m[1]);
	const min = Number(m[2]);
	if (!Number.isFinite(h) || !Number.isFinite(min) || min > 59 || h > 24) return null;
	if (h === 24 && min !== 0) return null;
	return h * 60 + min;
}

/** 周末 = 周五/周六（断电时刻 24:00 那两晚）。 */
export function isWeekend(d: Date): boolean {
	return d.getDay() === 5 || d.getDay() === 6;
}

/** 今天适用的四个时刻；缺字段回退到默认值，非法值也回退——绝不让配置笔误阻断收尾。 */
export function timesFor(cfg: NightConfig, d: Date): NightTimes {
	const weekend = isWeekend(d);
	const notify = hmToMin(cfg.notify) ?? hmToMin(DEFAULTS.notify)!;
	const finalize =
		hmToMin(weekend ? cfg.weekend?.finalize : cfg.finalize) ?? hmToMin(weekend ? DEFAULTS.weekend.finalize : DEFAULTS.finalize)!;
	const hardstop =
		hmToMin(weekend ? cfg.weekend?.hardstop : cfg.hardstop) ?? hmToMin(weekend ? DEFAULTS.weekend.hardstop : DEFAULTS.hardstop)!;
	const breakAt = (weekend ? cfg.break?.weekend : cfg.break?.weekday) ?? (weekend ? DEFAULTS.break.weekend : DEFAULTS.break.weekday);
	return { notify, finalize, hardstop, breakAt, breakMin: hmToMin(breakAt) ?? hmToMin("24:00")! };
}

/** 当前阶段：取「已经到点的最靠后阶段」。 */
export function phaseFor(nowMin: number, t: NightTimes): Phase {
	if (nowMin >= t.hardstop) return "hardstop";
	if (nowMin >= t.finalize) return "finalize";
	if (nowMin >= t.notify) return "notify";
	return "preview";
}

export function render(template: string, vars: Record<string, string>): string {
	return String(template ?? "").replace(/\{(\w+)\}/g, (whole, key: string) => vars[key] ?? whole);
}

/** cwd → 稳定的仓标识（与 boot-agents 的 slug 语义一致：home 单独命名）。 */
export function slugFor(cwd: string): string {
	const home = os.homedir();
	if (path.resolve(cwd) === path.resolve(home)) return "home";
	const base = path.basename(path.resolve(cwd)) || "root";
	const clean = base.replace(/[^\w.@-]+/g, "-").replace(/^-+|-+$/g, "");
	return clean || "root";
}

/** 子代理进程：收尾不需要它们（父代理调度），直接不参与。 */
export function inChildProcess(): boolean {
	const depth = (v: string | undefined) => Number(v ?? "") >= 1;
	return (
		process.env.PI_SUBAGENT_CHILD === "1" ||
		depth(process.env.PI_SUBAGENT_DEPTH) ||
		depth(process.env.PI_FABRIC_DEPTH) ||
		Boolean(process.env.PI_FABRIC_AGENT_NAME)
	);
}

/** 测试可钉死「现在」；生产永远用真实时钟。 */
export function now(env: NodeJS.ProcessEnv = process.env): Date {
	const fixed = Number(env.PI_NIGHTLY_NOW_MS ?? "");
	return Number.isFinite(fixed) && fixed > 0 ? new Date(fixed) : new Date();
}

// ---------------------------------------------------------------- 路径与状态

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

/** 唯一状态根（与 pi-auto 同一份）：`state/auto/`。 */
export function nightlyRoot(): string {
	return process.env.PI_AUTO_STATE_DIR?.trim() || process.env.PI_NIGHTLY_STATE_DIR?.trim() || path.join(agentDir(), "state", "auto");
}

/** 过渡期：服务脚本仍读 `state/nightly/`，心跳与 wake 双写（2026-12 内删）。 */
export function legacyRoot(): string {
	return path.join(agentDir(), "state", "nightly");
}

function writeBoth(rel: string, value: unknown): void {
	writeJson(path.join(nightlyRoot(), rel), value);
	writeJson(path.join(legacyRoot(), rel), value);
}

export function configPath(): string {
	return process.env.PI_NIGHTLY_CONFIG?.trim() || path.join(os.homedir(), ".pi", "boot-agents", "nightly.json");
}

export function loadConfig(): NightConfig {
	try {
		const raw = JSON.parse(fs.readFileSync(configPath(), "utf8")) as Partial<NightConfig>;
		return {
			notify: raw.notify ?? DEFAULTS.notify,
			finalize: raw.finalize ?? DEFAULTS.finalize,
			hardstop: raw.hardstop ?? DEFAULTS.hardstop,
			break: { ...DEFAULTS.break, ...(raw.break ?? {}) },
			weekend: { ...DEFAULTS.weekend, ...(raw.weekend ?? {}) },
			messages: { ...DEFAULTS.messages, ...(raw.messages ?? {}) },
		};
	} catch {
		return DEFAULTS;
	}
}

function safeId(value: string): string {
	return (value.replace(/[^\w.@-]+/g, "_").replace(/^_+|_+$/g, "") || "anon").slice(-120);
}

function readJson<T>(file: string): T | null {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return null;
	}
}

function writeJson(file: string, value: unknown): void {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* 状态写失败不影响会话本身；下一次 tick 会重试 */
	}
}

function audit(line: string, fields: Record<string, unknown> = {}): void {
	try {
		fs.mkdirSync(nightlyRoot(), { recursive: true });
		fs.appendFileSync(path.join(nightlyRoot(), "nightly.log"), `${JSON.stringify({ ts: new Date().toISOString(), line, ...fields })}\n`);
	} catch {
		/* ignore */
	}
}

type SessionState = { date: string; done: Partial<Record<Phase, string>> };

function sessionStatePath(sessionId: string): string {
	return path.join(nightlyRoot(), "sessions", `${safeId(sessionId)}.json`);
}

function alreadyDone(sessionId: string, phase: Phase, date: string): boolean {
	const state = readJson<SessionState>(sessionStatePath(sessionId));
	return Boolean(state && state.date === date && state.done?.[phase]);
}

function markDone(sessionId: string, phase: Phase, date: string): void {
	const file = sessionStatePath(sessionId);
	const state = readJson<SessionState>(file);
	const done = state && state.date === date ? { ...(state.done ?? {}) } : {};
	done[phase] = new Date().toISOString();
	writeJson(file, { date, done });
}

/**
 * hardstop 是唯一的外部强制关闭：直接把 pi-auto 的续轮开关置 false。
 * 状态文件属于同一个包（`state/auto/session-<pid>.json`），pi-auto 在每次 settle 前会重读它，
 * 所以这里不需要跨扩展共享内存，也不再写别的插件的内部格式（旧 loop-core 那套已删）。
 */
export function forceKeepAliveOff(note: string): boolean {
	const file = statePath(process.pid);
	const state = readJson<Record<string, unknown>>(file);
	if (!state) return false;
	writeJson(file, { ...state, keepAlive: false, updatedAt: new Date().toISOString(), phase: "hardstop" });
	audit("force-off", { note, cwd: state.cwd ?? null });
	return true;
}

// ---------------------------------------------------------------- 夜间状态：心跳与 wake

type WakeEntry = {
	slug: string;
	cwd: string;
	name?: string | null;
	sessionId: string;
	date: string;
	phase: Phase;
	status: "unknown" | "need-followup" | "done";
	note: string;
	at: string;
};

function wakePath(slug: string): string {
	return path.join(nightlyRoot(), "wake", `${safeId(slug)}.json`);
}

export function readWake(slug: string): WakeEntry | null {
	return readJson<WakeEntry>(wakePath(slug));
}

/** notify/hardstop 时刷新：只补「今天还活着」这个事实，不覆盖 agent 自己写的 need-followup/done。 */
function touchWake(ctx: ExtensionContext, phase: Phase): WakeEntry {
	const slug = slugFor(ctx.cwd);
	const date = now().toLocaleDateString("sv-SE");
	const prev = readWake(slug);
	const sameDay = prev?.date === date;
	const entry: WakeEntry = {
		slug,
		cwd: ctx.cwd,
		name: ctx.sessionManager.getSessionName?.() ?? null,
		sessionId: ctx.sessionManager.getSessionId(),
		date,
		phase,
		status: sameDay ? (prev?.status ?? "unknown") : "unknown",
		note: sameDay ? (prev?.note ?? "") : "",
		at: new Date().toISOString(),
	};
	writeBoth(path.join("wake", `${safeId(slug)}.json`), entry);
	return entry;
}

function writeWake(ctx: ExtensionContext, patch: { status: WakeEntry["status"]; note: string }): WakeEntry {
	const slug = slugFor(ctx.cwd);
	const date = now().toLocaleDateString("sv-SE");
	const entry: WakeEntry = {
		slug,
		cwd: ctx.cwd,
		name: ctx.sessionManager.getSessionName?.() ?? null,
		sessionId: ctx.sessionManager.getSessionId(),
		date,
		phase: "notify",
		status: patch.status,
		note: patch.note,
		at: new Date().toISOString(),
	};
	writeBoth(path.join("wake", `${safeId(slug)}.json`), entry);
	return entry;
}

// ---------------------------------------------------------------- 扩展主体

export type NightlyOptions = {
	/** 测试用：立刻执行一次判定（不等 ticker）。 */
	immediate?: boolean;
};

export default function piNightly(pi: ExtensionAPI, options: NightlyOptions = {}): void {
	if (process.env.PI_NIGHTLY_OFF === "1" || inChildProcess()) return;

	const dryRun = process.env.PI_NIGHTLY_DRY_RUN === "1";
	let current: ExtensionContext | undefined;
	let ticker: NodeJS.Timeout | undefined;
	let heartbeatTicker: NodeJS.Timeout | undefined;
	let inflight = false;

	const interactive = (ctx: ExtensionContext): boolean => ctx.mode === "tui" || ctx.mode === "rpc";

	const heartbeat = (ctx: ExtensionContext): void => {
		const file = path.join(nightlyRoot(), "heartbeat", `${process.pid}.json`);
		writeBoth(path.join("heartbeat", `${process.pid}.json`), {
			pid: process.pid,
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: ctx.sessionManager.getSessionFile?.() ?? null,
			cwd: ctx.cwd,
			name: ctx.sessionManager.getSessionName?.() ?? null,
			mode: ctx.mode,
			at: new Date().toISOString(),
		});
	};

	const tick = async (ctx: ExtensionContext): Promise<void> => {
		if (!interactive(ctx) || inflight) return;
		inflight = true;
		try {
			heartbeat(ctx);
			const cfg = loadConfig();
			const at = now();
			const times = timesFor(cfg, at);
			const phase = phaseFor(at.getHours() * 60 + at.getMinutes(), times);
			ctx.ui.setStatus?.(STATUS_KEY, phase === "preview" ? `night ${minutesToClock(times.notify)}` : `night ${phase}`);
			if (phase === "preview") return;

			const date = at.toLocaleDateString("sv-SE");
			const sessionId = ctx.sessionManager.getSessionId();
			if (alreadyDone(sessionId, phase, date)) return;

			// 硬截断：强制关续轮开关（唯一的外部关闭；notify/finalize 仍由 agent 自己决定）
			if (phase === "hardstop") forceKeepAliveOff(`${date} ${phase}：硬截断，强制关闭续轮`);
			// notify/hardstop 刷新 wake（早间 runner 只看这个文件，不猜日志）
			if (phase === "notify" || phase === "hardstop") touchWake(ctx, phase);

			const text = render(cfg.messages[phase], {
				notify: minutesToClock(times.notify),
				finalize: minutesToClock(times.finalize),
				hardstop: minutesToClock(times.hardstop),
				break: times.breakAt,
				date,
			});
			if (dryRun) {
				audit("dry-run", { phase, cwd: ctx.cwd, text });
				markDone(sessionId, phase, date);
				return;
			}
			try {
				await pi.sendUserMessage(text, { deliverAs: "followUp" });
				markDone(sessionId, phase, date);
				audit("delivered", { phase, cwd: ctx.cwd, sessionId });
			} catch (error) {
				audit("deliver-failed", { phase, cwd: ctx.cwd, error: String(error) });
			}
		} finally {
			inflight = false;
		}
	};

	const start = async (ctx: ExtensionContext): Promise<void> => {
		current = ctx;
		heartbeat(ctx);
		await tick(ctx);
		if (options.immediate) return;
		ticker ??= setInterval(() => {
			if (current) void tick(current);
		}, TICK_MS);
		heartbeatTicker ??= setInterval(() => {
			if (current) heartbeat(current);
		}, HEARTBEAT_MS);
	};

	const stop = (): void => {
		if (ticker !== undefined) clearInterval(ticker);
		if (heartbeatTicker !== undefined) clearInterval(heartbeatTicker);
		ticker = undefined;
		heartbeatTicker = undefined;
		current = undefined;
		try {
			fs.rmSync(path.join(nightlyRoot(), "heartbeat", `${process.pid}.json`), { force: true });
		} catch {
			/* ignore */
		}
	};

	pi.registerTool({
		name: "night_wake",
		label: "明早是否拉起本仓",
		description:
			"夜间收尾时告诉早间 runner 本仓明天要不要接着做（写 ~/.pi/agent/state/nightly/wake/<slug>.json）。" +
			"不调用 = 未知（早间只按 projects.conf 决定）。",
		promptSnippet: "登记「明天是否还要做本仓」",
		promptGuidelines: [
			"收到夜间收尾并且明天还要继续做本仓时，调 `night_wake` 写一句明天要做什么；本仓已收工就传 `done: true`。",
		],
		parameters: {
			type: "object",
			properties: {
				tomorrow: { type: "string", description: "明天要接着做的内容（一句话）；只登记「要拉起」时可为空串" },
				done: { type: "boolean", description: "true = 本仓已收工，明早不要拉起" },
			},
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const done = Boolean((params as { done?: boolean })?.done);
			const note = String((params as { tomorrow?: string })?.tomorrow ?? "").trim();
			const entry = writeWake(ctx, { status: done ? "done" : "need-followup", note });
			audit("wake", { slug: entry.slug, status: entry.status, note });
			return {
				content: [
					{
						type: "text" as const,
						text: done
							? `已登记：${entry.slug} 本仓收工，明早不拉起。`
							: `已登记：${entry.slug} 明早拉起${note ? `，需求：${note}` : "（未写具体需求）"}。`,
					},
				],
				details: entry,
			};
		},
	});

	pi.registerCommand("night", {
		description: "夜间收尾状态：阶段、时刻表、本仓 wake 登记、心跳",
		handler: async (_args, ctx) => {
			const cfg = loadConfig();
			const at = now();
			const times = timesFor(cfg, at);
			const phase = phaseFor(at.getHours() * 60 + at.getMinutes(), times);
			const wake = readWake(slugFor(ctx.cwd));
			const lines = [
				`阶段：${phase}（通知 ${minutesToClock(times.notify)} / 催办 ${minutesToClock(times.finalize)} / 硬截断 ${minutesToClock(times.hardstop)} / 断电 ${times.breakAt}）`,
				`配置：${configPath()}`,
				`本仓 wake：${wake ? `${wake.date} ${wake.status}${wake.note ? `（${wake.note}）` : ""}` : "未登记"}`,
				`心跳目录：${path.join(nightlyRoot(), "heartbeat")}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		if (!interactive(ctx)) return;
		await start(ctx);
	});

	pi.on("session_shutdown", async () => {
		stop();
	});

	// 供测试/调试
	(pi as unknown as { __nightly?: unknown }).__nightly = { tick, stop, start, dryRun };
}

export function minutesToClock(min: number): string {
	const h = Math.floor(min / 60);
	const m = min % 60;
	return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}
