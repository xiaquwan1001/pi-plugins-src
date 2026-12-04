/**
 * pi-auto —— 无人值守的**会话内侧**（唯一自动化插件入口）。2026-12-05 起接替 pi-loop-core。
 *
 * 三层时间尺度，各有唯一归属（拆掉 loop 插件后的核心约定）：
 *   1. 等外部件（CI / 子代理 / 几分钟）→ **轮内 `sleep`**：不排轮、不落状态；
 *   2. 还有自己"能做的活" → **本插件**在 `agent_before_settle` 追加一条续轮草稿并 `continue: true`。
 *      **没有轮次上限、也不猜"收工"**：开关由 agent 自己用 `auto_switch` 关（off 即收工），
 *      夜间 hardstop 是唯一的外部强制关闭；
 *   3. 会话停了但今天还有活 / 首次拉起项目 → **服务**读 `state/auto/session-<pid>.json` 的 `keepAlive`
 *      决定 mailbox nudge 还是拉起。
 *
 * 边界：只写自己的状态文件，跨进程只用 mailbox 那种公开通道说话；不写 loop-core / mailbox / nightly 的
 * 内部文件，也不要求别的插件读自己的私有格式。**刻意不做夜间投递**（仍由 extensions/nightly.ts 负责），
 * 所以两者并存时不会重复发消息。
 *
 * 状态（`<agentDir>/state/auto/`，`PI_AUTO_STATE_DIR` 可覆盖）：
 *   session-<pid>.json  { pid, cwd, slug, sessionId, boot, keepAlive, rounds, contextPct,
 *                         phase, lastNudgeAt, startedAt, updatedAt }
 *   audit.log           一行一条 JSON（on/off/continue/nudge/session-*）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type AutoState = {
	pid: number;
	cwd: string;
	slug: string;
	sessionId: string;
	boot: boolean;
	keepAlive: boolean;
	rounds: number;
	contextPct: number | null;
	phase: string;
	lastNudgeAt: string | null;
	startedAt: string;
	updatedAt: string;
};

const STATUS_KEY = "pi-auto";
/** 服务（pi-orch / boot 脚本）注入的「这是无人值守会话」判据。 */
const BOOT_ENV = ["PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"] as const;
/**
 * 上下文提醒阈值（%）：每跨过一个就提醒**一次**，不重复、不替 agent 决定。
 * 37% ≈ 开始把关键状态外置（memory/plans）；60% ≈ 该规划交接。两个都过就只剩交接一条路。
 * 覆盖：`PI_AUTO_CONTEXT_MARKS=37,60`。
 */
export const DEFAULT_CONTEXT_MARKS: readonly number[] = [37, 60];

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

export function autoRoot(): string {
	return process.env.PI_AUTO_STATE_DIR?.trim() || path.join(agentDir(), "state", "auto");
}

export function slugFor(cwd: string): string {
	const home = os.homedir();
	if (path.resolve(cwd) === path.resolve(home)) return "home";
	const clean = (path.basename(path.resolve(cwd)) || "root").replace(/[^\w.@-]+/g, "-").replace(/^-+|-+$/g, "");
	return clean || "root";
}

/** 子代理进程（含 pi-subagents 的 async runner）：续轮/收尾都不关它的事，直接不参与。 */
export function inChildProcess(env: NodeJS.ProcessEnv = process.env): boolean {
	const depth = (v: string | undefined) => Number(v ?? "") >= 1;
	return (
		env.PI_SUBAGENT_CHILD === "1" ||
		depth(env.PI_SUBAGENT_DEPTH) ||
		depth(env.PI_FABRIC_DEPTH) ||
		Boolean(env.PI_FABRIC_AGENT_NAME) ||
		// 2026-12-05 实测：async runner 只设这两个（没有 CHILD/DEPTH），不加它就会在子代理里也开续轮
		Boolean(env.PI_SUBAGENT_PARENT_SESSION) ||
		env.PI_ASYNC_NATIVE_RUNNER === "1"
	);
}

export function isBootSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return BOOT_ENV.some((k) => Boolean(env[k]?.trim()));
}

export function statePath(pid: number): string {
	return path.join(autoRoot(), `session-${pid}.json`);
}

export function readState(pid: number): AutoState | null {
	try {
		return JSON.parse(fs.readFileSync(statePath(pid), "utf8")) as AutoState;
	} catch {
		return null;
	}
}

/** 续轮草稿：每轮都提醒「你随时可以关」，不判定收工；跨过上下文阈值时带一句该做什么。 */
export function continuationText(round: number, ctx: { contextPct: number | null }, marks: readonly number[] = DEFAULT_CONTEXT_MARKS): string {
	const parts = [
		`【pi-auto 续轮 #${round}】开关仍开：继续推进手头这单（不问、不等确认）。`,
		"要做完了、或只剩人工/审批/环境门，就调 `auto_switch({action:\"off\"})` 收工（别靠空转耗预算）；要交接就 `session_handoff`。",
	];
	const hint = ctx.contextPct === null ? "" : crossHint(ctx.contextPct, marks);
	if (hint) parts.push(hint);
	return parts.join("");
}

/** 已跨过的最高的那个阈值 → 一句该做的事；没跨过就空串。 */
export function crossHint(pct: number, marks: readonly number[] = DEFAULT_CONTEXT_MARKS): string {
	const sorted = [...marks].sort((a, b) => a - b);
	const hit = sorted.filter((m) => pct >= m).pop();
	if (hit === undefined) return "";
	if (hit >= 55) return `上下文已用 ${pct.toFixed(0)}%（≥${hit}%）：先把状态写进本仓 memory/plans，然后 \`session_handoff\` 换会话。`;
	return `上下文已用 ${pct.toFixed(0)}%（≥${hit}%）：把关键状态外置到本仓 memory/plans，别只留在上下文里。`;
}

/** 解析 `PI_AUTO_CONTEXT_MARKS=37,60`；非法/空 → 默认值。 */
export function parseMarks(raw: string | undefined): number[] {
	const marks = String(raw ?? "")
		.split(/[,\s]+/)
		.map((x) => Number(x))
		.filter((n) => Number.isFinite(n) && n > 0 && n <= 100);
	return marks.length ? [...new Set(marks)].sort((a, b) => a - b) : [...DEFAULT_CONTEXT_MARKS];
}

function audit(fields: Record<string, unknown>): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		fs.appendFileSync(path.join(autoRoot(), "audit.log"), `${JSON.stringify({ ts: new Date().toISOString(), ...fields })}\n`);
	} catch {
		/* 审计失败不影响会话 */
	}
}

function writeState(state: AutoState): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		const file = statePath(state.pid);
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
		fs.renameSync(tmp, file);
	} catch {
		/* 写不进去就少一次 nudge，不阻断会话 */
	}
}

export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;
	let state: AutoState | undefined;
	let inflight = false;
	/** 已经提醒过的阈值（每个阈值每会话只提醒一次）。 */
	const firedMarks = new Set<number>();
	const marks = parseMarks(process.env.PI_AUTO_CONTEXT_MARKS);

	const contextPct = (ctx: ExtensionContext): number | null => {
		try {
			const usage = ctx.getContextUsage?.() as unknown as { tokens?: number; contextWindow?: number; percent?: number } | undefined | null;
			if (!usage) return null;
			const tokens = Number(usage.tokens);
			const window = Number(usage.contextWindow);
			if (Number.isFinite(tokens) && Number.isFinite(window) && window > 0) return (tokens / window) * 100;
			const pct = Number(usage.percent);
			return Number.isFinite(pct) ? pct : null;
		} catch {
			return null;
		}
	};

	const touch = (ctx: ExtensionContext, patch: Partial<AutoState> = {}): AutoState => {
		const now = new Date().toISOString();
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
		state ??= {
			pid: process.pid,
			cwd: ctx.cwd,
			slug: slugFor(ctx.cwd),
			sessionId,
			boot: isBootSession(),
			// 无人值守会话默认开；用户手开的会话默认关 —— 不许静默自己续轮
			keepAlive: isBootSession(),
			rounds: 0,
			contextPct: null,
			phase: "idle",
			lastNudgeAt: null,
			startedAt: now,
			updatedAt: now,
		};
		state = { ...state, ...patch, cwd: ctx.cwd, slug: slugFor(ctx.cwd), sessionId, updatedAt: now };
		state.contextPct = patch.contextPct !== undefined ? patch.contextPct : contextPct(ctx);
		writeState(state);
		try {
			ctx.ui?.setStatus?.(STATUS_KEY, `auto ${state.keepAlive ? "on" : "off"}${state.rounds ? ` #${state.rounds}` : ""}`);
		} catch {
			/* print/json 模式没有状态行 */
		}
		return state;
	};

	const ensure = (ctx: ExtensionContext): AutoState => state ?? touch(ctx);

	const setKeepAlive = (ctx: ExtensionContext, enabled: boolean, by: "agent" | "command" | "night", note?: string): AutoState => {
		const next = touch(ctx, { keepAlive: enabled });
		audit({ kind: enabled ? "on" : "off", by, cwd: next.cwd, note: note ?? null, rounds: next.rounds });
		return next;
	};

	// ---------------------------------------------------------------- 唯一开关
	pi.registerTool({
		name: "auto_switch",
		label: "无人值守续轮开关",
		description:
			"pi-auto 的续轮开关：on = 本轮结束后自动接着推下一轮（无轮次上限，直到你自己 off）；" +
			"off = 收工，不再自动续轮、跨会话也不会被服务唤醒；status = 看当前开关/轮次/上下文占用。",
		promptSnippet: "无人值守续轮开关（pi-auto）：要接着干就 on，收工就 off",
		promptGuidelines: [
			"还有自己能做的活 → `auto_switch({action:\"on\"})`（无人值守会话默认已开）；",
			"收工或只剩人工/审批/环境门 → `auto_switch({action:\"off\", note:\"原因\"})`：这是唯一的收工信号，off 之后服务也不会再唤醒本会话；",
			"等 CI/子代理/几分钟不要排轮，直接在轮内 `sleep`。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["on", "off", "status"], description: "on | off | status" },
				note: { type: "string", description: "写进审计的一句话（收工原因/下一步），给人和服务看" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const action = String((params as { action?: string })?.action ?? "status");
			const note = String((params as { note?: string })?.note ?? "").trim();
			if (action === "on" || action === "off") {
				const next = setKeepAlive(ctx, action === "on", "agent", note);
				return {
					content: [
						{
							type: "text" as const,
							text:
								`pi-auto：keepAlive=${next.keepAlive}（轮次 ${next.rounds}，上下文 ${next.contextPct === null ? "未知" : `${next.contextPct.toFixed(0)}%`}）。` +
								(next.keepAlive ? "本轮结束后自动续下一轮；收工时记得 off。" : "已收工：不再自动续轮，服务也不会 nudge 本会话。"),
						},
					],
					details: { state: next },
				};
			}
			const now = touch(ctx);
			return {
				content: [
					{
						type: "text" as const,
						text:
							`pi-auto：keepAlive=${now.keepAlive}，轮次=${now.rounds}，上下文=${now.contextPct === null ? "未知" : `${now.contextPct.toFixed(0)}%`}，` +
							`phase=${now.phase}，boot=${now.boot}，状态文件 ${statePath(now.pid)}`,
					},
				],
				details: { state: now },
			};
		},
	});

	pi.registerCommand("auto", {
		description: "pi-auto 开关：/auto on|off|status（无人值守会话默认 on，手开会话默认 off）",
		handler: async (args, ctx) => {
			const action = String(args ?? "").trim() || "status";
			if (action === "on" || action === "off") {
				const next = setKeepAlive(ctx, action === "on", "command");
				ctx.ui?.notify?.(`pi-auto：keepAlive=${next.keepAlive}`, "info");
				return;
			}
			const now = touch(ctx);
			ctx.ui?.notify?.(
				`pi-auto：keepAlive=${now.keepAlive}，轮次=${now.rounds}，上下文=${now.contextPct === null ? "未知" : `${now.contextPct.toFixed(0)}%`}`,
				"info",
			);
		},
	});

	// ---------------------------------------------------------------- 保活：唯一续轮入口
	pi.on("agent_before_settle", async (event, ctx) => {
		if (inflight) return;
		inflight = true;
		try {
			// 开关以**磁盘**为准：同包的 nightly 扩展在 hardstop 时会把 keepAlive 置 false（唯一的强制关闭）
			const disk = readState(process.pid);
			if (disk && state && disk.keepAlive !== state.keepAlive) state = { ...state, keepAlive: disk.keepAlive, rounds: disk.rounds ?? state.rounds };
			const now = touch(ctx, { phase: "settle" });
			if (!now.keepAlive) {
				audit({ kind: "skip", reason: "off", cwd: now.cwd, rounds: now.rounds });
				return;
			}
			const round = now.rounds + 1;
			const next = touch(ctx, { rounds: round });
			audit({ kind: "continue", cwd: next.cwd, round, contextPct: next.contextPct });
			return {
				// 必须 append 到 event.entries：同一边界上别的扩展追加的草稿不能丢
				entries: [
					...(event.entries ?? []),
					{
						type: "custom_message" as const,
						customType: "pi-auto-continuation",
						display: true,
						content: continuationText(round, { contextPct: next.contextPct }, marks),
					},
				],
				continue: true,
			};
		} finally {
			inflight = false;
		}
	});

	// ---------------------------------------------------------------- 上报 + 上下文提醒（每个阈值各一次）
	pi.on("agent_settled", async (_event, ctx) => {
		const now = touch(ctx, { phase: "settled" });
		if (now.keepAlive || now.contextPct === null) return;
		// 开关关着（收工/手开会话）：跨过阈值就单独提醒一次；开关开着时提示已并进续轮草稿
		const pct = now.contextPct;
		const pending = marks.filter((m) => pct >= m && !firedMarks.has(m));
		if (pending.length === 0) return;
		const mark = pending[pending.length - 1];
		for (const m of pending) firedMarks.add(m);
		touch(ctx, { lastNudgeAt: new Date().toISOString() });
		audit({ kind: "nudge", reason: "context", cwd: now.cwd, contextPct: pct, mark });
		try {
			// agent_settled 里请求的新一轮会等所有 settled handler 跑完再开始
			pi.sendUserMessage(`【pi-auto 上下文提醒】${crossHint(pct, [mark])}`, { deliverAs: "followUp" });
		} catch {
			/* 发不出去就算了，审计里已有记录 */
		}
	});

	pi.on("turn_end", async (_event, ctx) => {
		touch(ctx);
	});

	pi.on("session_start", async (_event, ctx) => {
		const now = touch(ctx, { phase: "start" });
		audit({ kind: "session-start", cwd: now.cwd, boot: now.boot, keepAlive: now.keepAlive });
	});

	pi.on("session_shutdown", async () => {
		if (!state) return;
		audit({ kind: "session-end", cwd: state.cwd, rounds: state.rounds, keepAlive: state.keepAlive });
		// 收工（off）就删状态：服务看不到 state 才该拉起；仍开则保留，供服务判「该 nudge」
		if (!state.keepAlive) {
			try {
				fs.rmSync(statePath(state.pid), { force: true });
			} catch {
				/* ignore */
			}
		}
	});

}
