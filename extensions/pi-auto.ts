/**
 * pi-auto —— 无人值守会话的**会话内侧**（唯一自动化插件）。
 *
 * 只做一件事：会话还有活时，在 `agent_before_settle` 追加一条续轮草稿并 `continue: true`，
 * 让 agent 不被「一轮结束就停」卡住；gateway 抖动/abort 把这一轮打断时，退回到
 * **pi-mailbox 文件信箱**轻推一次（注入由 pi-mailbox 插件完成，本插件不自己发消息）。
 *
 * 边界：
 *   - 不 import 服务端 bash/CLI；只读写 `state/auto/` 下的文件。
 *   - 不实现夜间收尾、不决定收工：收工信号只有 agent 自己 `auto_switch off`（或 `pi-auto done` 写 retired）。
 *   - 子代理/async runner 进程直接不参与。
 *
 * 状态（`<agentDir>/state/auto/`，`PI_AUTO_STATE_DIR` 可覆盖）：
 *   session-<pid>.json  { pid,cwd,slug,sessionId,boot,keepAlive,rounds,outcome,phase,updatedAt,... }
 *   retired/<slug>.json { date,reason }   当天已收工（服务读它决定不再拉起）
 *   audit.log           一行一条 JSON
 */
import crypto from "node:crypto";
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
	outcome: string;
	phase: string;
	lastNudgeAt: string | null;
	startedAt: string;
	updatedAt: string;
};

const STATUS_KEY = "pi-auto";
/** 托管会话的判据（新名 + 兼容旧名）。 */
const BOOT_ENV = ["PI_AUTO_SESSION_ID", "PI_BOOT_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"] as const;
/** 打断后的 mailbox 轻推间隔（ms）：15s → 30s → 1m → 2m → 5m，之后固定 5m。 */
const NUDGE_DELAYS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
}

export function autoRoot(): string {
	return process.env.PI_AUTO_STATE_DIR?.trim() || path.join(agentDir(), "state", "auto");
}

export function retiredRoot(): string {
	return path.join(autoRoot(), "retired");
}

/**
 * 工作目录 → retired 文件名。必须与 lib.sh:pi_slug_for 同构：
 * 相对 $HOME 的路径，非 [A-Za-z0-9_-] 全部折成 '-'，连续 '-' 合并，去首尾。
 */
export function slugFor(cwd: string): string {
	const home = path.resolve(os.homedir());
	const abs = path.resolve(cwd);
	if (abs === home) return "home";
	const rel = abs.startsWith(`${home}${path.sep}`) ? abs.slice(home.length + 1) : abs.replace(/^\/+/, "");
	const clean = rel.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
	return clean || "root";
}

/** 子代理进程（含 pi-subagents async runner）：续轮不关它的事，直接不参与。 */
export function inChildProcess(env: NodeJS.ProcessEnv = process.env): boolean {
	const depth = (v: string | undefined) => Number(v ?? "") >= 1;
	return (
		env.PI_SUBAGENT_CHILD === "1" ||
		depth(env.PI_SUBAGENT_DEPTH) ||
		depth(env.PI_FABRIC_DEPTH) ||
		Boolean(env.PI_FABRIC_AGENT_NAME) ||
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

export function retiredFile(cwd: string): string {
	return path.join(retiredRoot(), `${slugFor(cwd)}.json`);
}

export function retiredToday(cwd: string, now = new Date()): boolean {
	try {
		const data = JSON.parse(fs.readFileSync(retiredFile(cwd), "utf8")) as { date?: string };
		return data.date === localDate(now);
	} catch {
		return false;
	}
}

function localDate(d: Date): string {
	const off = d.getTimezoneOffset() * 60_000;
	return new Date(d.getTime() - off).toISOString().slice(0, 10);
}

export function retire(cwd: string, reason: string): void {
	try {
		fs.mkdirSync(retiredRoot(), { recursive: true });
		const file = retiredFile(cwd);
		fs.writeFileSync(file, `${JSON.stringify({ date: localDate(new Date()), reason }, null, 2)}\n`);
	} catch {
		/* 收工标记写不进去不影响会话退出 */
	}
}

export function unretire(cwd: string): void {
	try {
		fs.rmSync(retiredFile(cwd), { force: true });
	} catch {
		/* ignore */
	}
}

/** 续轮草稿：只提醒「还开着自己 decide」，不判定收工。 */
export function continuationText(round: number): string {
	return (
		`【pi-auto 续轮 #${round}】开关仍开：继续推进手头这单（不问、不等确认）。` +
		"要做完了、或只剩人工/审批/环境门，就调 `auto_switch({action:\"off\"})` 收工；要交接就 `session_handoff`。"
	);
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

/** 通过 pi-mailbox 的文件协议递一条；真正注入由 mailbox 插件负责。 */
function enqueueMailbox(text: string): void {
	try {
		const mailboxRoot = process.env.PI_AUTO_MAILBOX_DIR?.trim() || path.join(os.homedir(), ".pi", "agent", "mailbox");
		const inbox = path.join(mailboxRoot, "inbox", String(process.pid));
		fs.mkdirSync(inbox, { recursive: true });
		const name = `${Date.now()}-pi-auto-${crypto.randomBytes(3).toString("hex")}.json`;
		const tmp = path.join(inbox, `.${name}.tmp`);
		const payload = {
			text,
			from: "pi-auto",
			ts: new Date().toISOString(),
			// 会话被杀后残留件不应在 pid 复用时被当成新指令注入
			expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
		};
		fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`);
		fs.renameSync(tmp, path.join(inbox, name));
	} catch (error) {
		audit({ kind: "nudge-enqueue-failed", error: String(error) });
	}
}

export default function (pi: ExtensionAPI) {
	if (inChildProcess()) return;
	let state: AutoState | undefined;
	let inflight = false;
	let nudgeTimer: ReturnType<typeof setTimeout> | undefined;
	let nudgeAttempts = 0;
	let lastOutcome = "completed";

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
			outcome: "completed",
			phase: "start",
			lastNudgeAt: null,
			startedAt: now,
			updatedAt: now,
		};
		state = { ...state, ...patch, cwd: ctx.cwd, slug: slugFor(ctx.cwd), sessionId, updatedAt: now };
		writeState(state);
		try {
			ctx.ui?.setStatus?.(STATUS_KEY, `auto ${state.keepAlive ? "on" : "off"}${state.rounds ? ` #${state.rounds}` : ""}`);
		} catch {
			/* print/json 模式没有状态行 */
		}
		return state;
	};

	const setKeepAlive = (ctx: ExtensionContext, enabled: boolean, by: "agent" | "command" | "retired", note?: string): AutoState => {
		const next = touch(ctx, { keepAlive: enabled });
		if (enabled) unretire(next.cwd);
		else if (next.boot) retire(next.cwd, note?.trim() || by);
		audit({ kind: enabled ? "on" : "off", by, cwd: next.cwd, note: note ?? null, rounds: next.rounds });
		return next;
	};

	const scheduleNudge = (now: AutoState, reason: string): void => {
		if (nudgeTimer) return;
		const override = Number(process.env.PI_AUTO_NUDGE_DELAY_MS ?? "");
		const delay = Number.isFinite(override) && override >= 0 ? override : NUDGE_DELAYS[Math.min(nudgeAttempts, NUDGE_DELAYS.length - 1)];
		nudgeAttempts += 1;
		audit({ kind: "nudge-scheduled", reason, delayMs: delay, attempt: nudgeAttempts, cwd: now.cwd });
		const text =
			`【pi-auto 轻推】上一轮${reason === "aborted" ? "被中断" : "因上游/工具错误结束"}（第 ${nudgeAttempts} 次）。` +
			"开关仍开：先看现状（git status / 日志 / 子代理），再继续推进；确实收工才 `auto_switch({action:\"off\"})`。";
		nudgeTimer = setTimeout(() => {
			nudgeTimer = undefined;
			enqueueMailbox(text);
			audit({ kind: "nudge-enqueued", reason, attempt: nudgeAttempts });
		}, delay);
		(nudgeTimer as unknown as { unref?: () => void }).unref?.();
	};

	// ---------------------------------------------------------------- 开关
	pi.registerTool({
		name: "auto_switch",
		label: "无人值守续轮开关",
		description:
			"pi-auto 的续轮开关：on = 本轮结束后自动接着推下一轮（无轮次上限，直到你自己 off）；" +
			"off = 收工，不再自动续轮、服务当天也不会再拉起本目录；status = 看当前开关/轮次。",
		promptSnippet: "无人值守续轮开关（pi-auto）：要接着干就 on，收工就 off",
		promptGuidelines: [
			"还有自己能做的活 → `auto_switch({action:\"on\"})`（无人值守会话默认已开）；",
			"收工或只剩人工/审批/环境门 → `auto_switch({action:\"off\", note:\"原因\"})`：这是唯一的收工信号；",
			"等 CI/子代理/几分钟不要排轮，直接在轮内 `sleep`。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["on", "off", "status"], description: "on | off | status" },
				note: { type: "string", description: "写进审计/retired 的一句话（收工原因/下一步）" },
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
								`pi-auto：keepAlive=${next.keepAlive}（轮次 ${next.rounds}）。` +
								(next.keepAlive ? "本轮结束后自动续下一轮；收工时记得 off。" : "已收工：不再自动续轮，服务今天不会再拉起本目录。"),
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
						text: `pi-auto：keepAlive=${now.keepAlive}，轮次=${now.rounds}，phase=${now.phase}，boot=${now.boot}，状态文件 ${statePath(now.pid)}`,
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
			ctx.ui?.notify?.(`pi-auto：keepAlive=${now.keepAlive}，轮次=${now.rounds}`, "info");
		},
	});

	// ---------------------------------------------------------------- 续轮
	pi.on("agent_before_settle", async (event, ctx) => {
		if (inflight) return;
		inflight = true;
		try {
			// 开关以磁盘为准：外部 pi-auto done / 手动改状态要在下一轮生效
			const disk = readState(process.pid);
			if (disk && state && disk.keepAlive !== state.keepAlive) {
				state = { ...state, keepAlive: disk.keepAlive, rounds: disk.rounds ?? state.rounds };
			}
			lastOutcome = event.outcome;
			const now = touch(ctx, { phase: "settle", outcome: event.outcome });
			if (!now.keepAlive) {
				audit({ kind: "skip", reason: "off", cwd: now.cwd, rounds: now.rounds });
				return;
			}
			if (retiredToday(now.cwd)) {
				setKeepAlive(ctx, false, "retired", "retired file");
				return;
			}
			// error/aborted：不走 continue（aborted 会被宿主抑制），交给 agent_settled 用 mailbox 轻推
			if (event.outcome !== "completed") return;

			const round = now.rounds + 1;
			const next = touch(ctx, { rounds: round, phase: "continue" });
			nudgeAttempts = 0;
			audit({ kind: "continue", cwd: next.cwd, round });
			return {
				entries: [
					...(event.entries ?? []),
					{
						type: "custom_message" as const,
						customType: "pi-auto-continuation",
						display: true,
						content: continuationText(round),
					},
				],
				continue: true,
			};
		} finally {
			inflight = false;
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		const now = touch(ctx, { phase: "settled" });
		if (!now.keepAlive) return;
		if (retiredToday(now.cwd)) {
			setKeepAlive(ctx, false, "retired", "retired file");
			return;
		}
		if (lastOutcome === "completed" && !event.aborted) return;
		scheduleNudge(now, event.aborted ? "aborted" : "error");
	});

	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome === "completed") nudgeAttempts = 0;
		touch(ctx, { outcome: event.outcome });
	});

	pi.on("session_start", async (_event, ctx) => {
		const now = touch(ctx, { phase: "start" });
		audit({ kind: "session-start", cwd: now.cwd, boot: now.boot, keepAlive: now.keepAlive });
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (nudgeTimer) {
			clearTimeout(nudgeTimer);
			nudgeTimer = undefined;
		}
		if (!state) return;
		audit({ kind: "session-end", cwd: state.cwd, rounds: state.rounds, keepAlive: state.keepAlive, reason: event.reason });
		if (!state.keepAlive) {
			if (state.boot) retire(state.cwd, `session_shutdown:${event.reason}`);
			try {
				fs.rmSync(statePath(state.pid), { force: true });
			} catch {
				/* ignore */
			}
		}
	});
}
