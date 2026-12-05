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

// ---------------------------------------------------------------- 预约（plan.json）
//
// 与服务侧 lib.sh 共用同一份 plan.json 契约：
//
// {
//   "version": 2,
//   "today":    { date, dir, prompt, hash, deliveredTo },   // 一次性：当天补充；dir 为空 = 广播
//                                                     // 非空 = 只投给该目录（单项目简报必填），见 lib.sh 顶部注释
//   "projects": [ { dir, enabled, prompt, until, oneoff, schedRevive } ],
//                            ^^^^^^^^^^^^^ 长期 prompt：不改就不变
//   "schedules":[ { id, dir, mode, at, atEpoch, time, prompt, enabled,
//                   createdAt, firedAt, lastFiredDay, createdBy } ]
// }
//
// mode=once      到点触发一次，触发后条目（连同 prompt）从 plan.json 删除 = 消费即清理；
// mode=recurring 每天 time 触发一次，prompt 长期保留，不改就不变。
//
// 本扩展只读写文件（不调 bash/CLI），写 plan.json 与 lib.sh 用同一把 <plan>.lockdir。
export type ScheduleMode = "once" | "recurring";

export type Schedule = {
	id: string;
	dir: string;
	mode: ScheduleMode;
	prompt: string;
	at: string;
	atEpoch: number;
	time: string | null;
	enabled: boolean;
	createdAt: string;
	firedAt: string | null;
	lastFiredDay: string | null;
	createdBy?: string;
};

export type PlanProject = {
	dir: string;
	enabled?: boolean;
	prompt?: string;
	until?: string;
	oneoff?: boolean;
	schedRevive?: boolean;
};

export type PlanFile = {
	version: number;
	today: { date: string; dir?: string; prompt: string; hash: string; deliveredTo: string[] };
	projects: PlanProject[];
	schedules: Schedule[];
};

/** 与服务侧保持一致：PI_AUTO_PLAN_FILE > PI_AUTO_AGENT_STATE/plan.json > state/auto/plan.json。 */
export function planFile(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_AUTO_PLAN_FILE?.trim();
	if (explicit) return explicit;
	const agentState = env.PI_AUTO_AGENT_STATE?.trim();
	if (agentState) return path.join(agentState, "plan.json");
	return path.join(autoRoot(), "plan.json");
}

function emptyPlan(): PlanFile {
	return { version: 2, today: { date: "", dir: "", prompt: "", hash: "", deliveredTo: [] }, projects: [], schedules: [] };
}

export function readPlan(env: NodeJS.ProcessEnv = process.env): PlanFile {
	try {
		const raw = JSON.parse(fs.readFileSync(planFile(env), "utf8")) as Partial<PlanFile>;
		return {
			version: 2,
			today: { date: "", dir: "", prompt: "", hash: "", deliveredTo: [], ...(raw.today ?? {}) },
			projects: Array.isArray(raw.projects) ? raw.projects : [],
			schedules: Array.isArray(raw.schedules) ? raw.schedules : [],
		};
	} catch {
		return emptyPlan();
	}
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 读－改－写 plan.json：mkdir 锁 + pid 判活（与 lib.sh 同构）+ 临时文件 rename。 */
export function updatePlan(mutate: (plan: PlanFile) => void, env: NodeJS.ProcessEnv = process.env): PlanFile {
	const file = planFile(env);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const lockDir = `${file}.lockdir`;
	const deadline = Date.now() + 5_000;
	for (;;) {
		try {
			fs.mkdirSync(lockDir);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let stale = false;
			try {
				const pid = Number(fs.readFileSync(path.join(lockDir, "pid"), "utf8").trim());
				if (pid > 0) {
					try {
						process.kill(pid, 0);
					} catch {
						stale = true;
					}
				}
			} catch {
				/* pid 还没写进去 */
			}
			if (!stale) {
				try {
					stale = Date.now() - fs.statSync(lockDir).mtimeMs > 30_000;
				} catch {
					/* ignore */
				}
			}
			if (!stale && Date.now() > deadline) stale = true;
			if (stale) {
				fs.rmSync(lockDir, { recursive: true, force: true });
				continue;
			}
			sleepSync(20);
		}
	}
	try {
		fs.writeFileSync(path.join(lockDir, "pid"), String(process.pid));
		const plan = readPlan(env);
		mutate(plan);
		plan.version = 2;
		const tmp = `${file}.tmp-${process.pid}`;
		fs.writeFileSync(tmp, `${JSON.stringify(plan, null, 2)}\n`);
		fs.renameSync(tmp, file);
		return plan;
	} finally {
		fs.rmSync(lockDir, { recursive: true, force: true });
	}
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

/** 本地时区 ISO（带 offset），给 plan.json 的 at 字段用。 */
export function localIso(d: Date): string {
	const offset = -d.getTimezoneOffset();
	const sign = offset >= 0 ? "+" : "-";
	const abs = Math.abs(offset);
	return (
		`${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T` +
		`${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` +
		`${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
	);
}

export function formatLocal(d: Date): string {
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const CJK_DIGIT: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function cjkNumber(text: string): number | null {
	if (/^\d+$/.test(text)) return Number(text);
	if (text in CJK_DIGIT) return CJK_DIGIT[text];
	const m = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(text);
	if (m) return (m[1] ? CJK_DIGIT[m[1]] : 1) * 10 + (m[2] ? CJK_DIGIT[m[2]] : 0);
	return null;
}

export type WhenResult = { mode: ScheduleMode; at: Date; time?: string; label: string };

/**
 * 认「什么时候」——给 agent 用的宽松解析（中文可读）：
 *   once:      “明天 07:40” / “明早七点” / “2026-12-06 07:40” / “07:40”（今天已过 ⇒ 明天）/ “+90m”
 *   recurring: “每天 07:40” / “daily 07:40” / “每早七点半”
 */
export function parseWhen(raw: string, now = new Date(), forced?: ScheduleMode): WhenResult {
	const input = String(raw ?? "").trim();
	if (!input) throw new Error("when 不能为空（例：明天 07:40 / 每天 07:40 / +90m）");
	let s = input
		.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.replace(/\u3000/g, " ")
		.toLowerCase();

	const recurringWord = /(每[天日早晚上]+|天天|daily|every\s*day|each\s*day)/;
	const detected: ScheduleMode | undefined = recurringWord.test(s) ? "recurring" : undefined;
	const mode: ScheduleMode = forced ?? detected ?? "once";
	s = s.replace(/每[天日早晚上]+|天天|daily|every\s*day|each\s*day/g, " ");

	let dayOffset = 0;
	let dayMarker = false;
	if (/(明天|明早|明晚|tomorrow)/.test(s)) {
		dayOffset = 1;
		dayMarker = true;
		s = s.replace(/(明天|明早|明晚|tomorrow)/g, " ");
	} else if (/(后天|day\s*after\s*tomorrow)/.test(s)) {
		dayOffset = 2;
		dayMarker = true;
		s = s.replace(/(后天|day\s*after\s*tomorrow)/g, " ");
	} else if (/(今天|今晚|today|tonight)/.test(s)) {
		dayMarker = true;
		s = s.replace(/(今天|今晚|today|tonight)/g, " ");
	}

	// 相对时间（整串就一个 +90m / in 2h / 3天）
	const rel = /^\s*(?:\+|in\s+|after\s+)?(\d+)\s*(分钟|小时|天|min|mins|minute|minutes|m|h|hr|hrs|hour|hours|d|day|days)\s*$/.exec(s);
	if (rel) {
		const n = Number(rel[1]);
		const unit = rel[2];
		const ms = /分钟|^min|^m$/.test(unit) ? 60_000 : /小时|^h|^hr|^hour/.test(unit) ? 3_600_000 : 86_400_000;
		const at = new Date(now.getTime() + n * ms);
		at.setSeconds(0, 0);
		return {
			mode,
			at,
			time: mode === "recurring" ? `${pad2(at.getHours())}:${pad2(at.getMinutes())}` : undefined,
			label: formatLocal(at),
		};
	}

	let year: number | undefined;
	let month: number | undefined;
	let day: number | undefined;
	const full = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/.exec(s);
	if (full) {
		year = Number(full[1]);
		month = Number(full[2]);
		day = Number(full[3]);
		s = s.replace(full[0], " ");
	} else {
		const md = /(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/.exec(s);
		if (md) {
			year = now.getFullYear();
			month = Number(md[1]);
			day = Number(md[2]);
			s = s.replace(md[0], " ");
		}
	}

	let hour: number | undefined;
	let minute = 0;
	const tm = /(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(?::|点|时)\s*(\d{1,2}|[一二两三四五六七八九十]{1,3})?\s*分?/.exec(s);
	if (tm) {
		const h = cjkNumber(tm[1]);
		const mi = tm[2] ? cjkNumber(tm[2]) : 0;
		if (h === null || mi === null || h > 23 || mi > 59) throw new Error(`认不出时刻：${raw}`);
		hour = h;
		minute = mi;
	}

	if (mode === "recurring") {
		if (hour === undefined) throw new Error(`长期预约需要具体时刻，例：每天 07:40（收到：${raw}）`);
		const at = new Date(now);
		at.setSeconds(0, 0);
		if (year && month && day) at.setFullYear(year, month - 1, day);
		at.setHours(hour, minute, 0);
		if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
		return { mode, at, time: `${pad2(hour)}:${pad2(minute)}`, label: `每天 ${pad2(hour)}:${pad2(minute)}` };
	}

	if (hour === undefined && !(year && month && day)) {
		throw new Error(`预约需要具体时刻，例：明天 07:40（收到：${raw}）`);
	}
	const at = new Date(now);
	at.setSeconds(0, 0);
	if (year && month && day) at.setFullYear(year, month - 1, day);
	else at.setDate(at.getDate() + dayOffset);
	at.setHours(hour ?? 9, minute, 0);
	if (!dayMarker && at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
	return { mode, at, label: formatLocal(at) };
}

function newScheduleId(now = new Date()): string {
	return `sch-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${crypto.randomBytes(3).toString("hex")}`;
}

function resolveDir(input: string): string {
	const home = process.env.HOME?.trim() || os.homedir();
	const raw = input.trim();
	const expanded = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
	return path.resolve(expanded);
}

function describeSchedule(s: Schedule): string {
	const when = s.mode === "recurring" ? `每天 ${s.time ?? "?"}` : s.at;
	const state = s.enabled ? "on" : "off";
	const prompt = s.prompt.replace(/\s+/g, " ").slice(0, 120);
	return `  ${s.id}  [${s.mode}/${state}]  ${when}  ${s.dir}\n      任务：${prompt}`;
}

export { describeSchedule };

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
			const pending = readPlan().schedules;
			return {
				content: [
					{
						type: "text" as const,
						text:
							`pi-auto：keepAlive=${now.keepAlive}，轮次=${now.rounds}，phase=${now.phase}，boot=${now.boot}，预约=${pending.length} 条，状态文件 ${statePath(now.pid)}` +
							(pending.length ? `\n${pending.map(describeSchedule).join("\n")}` : ""),
					},
				],
				details: { state: now, schedules: pending },
			};
		},
	});

	// ---------------------------------------------------------------- 预约入口
	pi.registerTool({
		name: "auto_schedule",
		label: "预约无人值守自动化",
		description:
			"给 pi-auto 预约到点自动开工的会话（直接写 plan.json，不用手改 JSON）。" +
			"action=add + mode=once ⇒ 只触发一次，触发后这条 prompt 从 plan.json 删除（消费即清理）；" +
			"mode=recurring ⇒ 每天到点触发，prompt 长期保留（不改就不变）。" +
			"when 认『明天 07:40』『2026-12-06 07:40』『07:40』『+90m』『每天 07:40』；" +
			"action=list 查看，action=cancel 取消（id 或 all），action=off/on 暂停/恢复。",
		promptSnippet:
			"预约到点自动化（pi-auto）：auto_schedule({action:\"add\", mode:\"once\"|\"recurring\", when, prompt, dir?})",
		promptGuidelines: [
			"要『明早/明晚到点自己开工这单』→ `auto_schedule({action:\"add\", mode:\"once\", when:\"明天 07:40\", prompt:\"这单具体要干什么\"})`；一次性 prompt 触发后自动从 plan.json 删除。",
			"要『每天这个点都干』→ `auto_schedule({action:\"add\", mode:\"recurring\", when:\"每天 07:40\", prompt:\"长期需求\"})`；这条 prompt 不改就不变。",
			"用户说『明天提醒我/明早接着搞』而你能自己到点开干 ⇒ 用本工具预约，而不是让用户写 JSON 或装 timer。",
			"预约不影响当前会话：`auto_switch` 只管本会话续轮；预约交给 pi-auto-daemon 排班。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["add", "list", "cancel", "off", "on"], description: "add | list | cancel | off | on" },
				mode: { type: "string", enum: ["once", "recurring"], description: "once=触发一次后清理；recurring=每天持续（长期 prompt）" },
				when: { type: "string", description: "『明天 07:40』『2026-12-06 07:40』『+90m』；recurring 用『每天 07:40』或『07:40』" },
				prompt: { type: "string", description: "到点交给 agent 的任务文本（once 触发后删除；recurring 长期保留）" },
				dir: { type: "string", description: "项目目录，默认当前会话 cwd" },
				id: { type: "string", description: "cancel/off/on 的目标 id；cancel 也接受 \"all\"" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; mode?: string; when?: string; prompt?: string; dir?: string; id?: string };
			const action = String(p.action ?? "list");
			const file = planFile();
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

			if (action === "list") {
				const plan = readPlan();
				const body = plan.schedules.length ? plan.schedules.map(describeSchedule).join("\n") : "  （没有预约）";
				audit({ kind: "schedule-list", count: plan.schedules.length, cwd: ctx.cwd });
				return {
					content: [{ type: "text" as const, text: `pi-auto 预约（${file}）：\n${body}` }],
					details: { file, schedules: plan.schedules },
				};
			}

			if (action === "add") {
				const prompt = String(p.prompt ?? "").trim();
				if (!prompt) return fail("add 需要 prompt：到点要 agent 干什么");
				const dir = resolveDir(String(p.dir ?? "") || ctx.cwd);
				if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return fail(`目录不存在：${dir}`);
				let when: WhenResult;
				try {
					when = parseWhen(String(p.when ?? ""), new Date(), p.mode as ScheduleMode | undefined);
				} catch (error) {
					return fail(`认不出 when：${(error as Error).message}`);
				}
				const now = new Date();
				const entry: Schedule = {
					id: newScheduleId(now),
					dir,
					mode: when.mode,
					prompt,
					at: localIso(when.at),
					atEpoch: Math.floor(when.at.getTime() / 1000),
					time: when.time ?? null,
					enabled: true,
					createdAt: localIso(now),
					firedAt: null,
					lastFiredDay: null,
					createdBy: "agent",
				};
				try {
					updatePlan((plan) => {
						plan.schedules = plan.schedules.filter((s) => s.id !== entry.id);
						plan.schedules.push(entry);
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				const late = when.at.getTime() <= now.getTime() ? "（时点已过，下一 tick 会立刻触发）" : "";
				audit({ kind: "schedule-add", id: entry.id, mode: entry.mode, dir, at: entry.at, cwd: ctx.cwd });
				return {
					content: [
						{
							type: "text" as const,
							text:
								`已预约 ${entry.id}\n` +
								`  模式：${entry.mode === "recurring" ? `每天 ${entry.time}（长期 prompt，不改就不变）` : `${entry.at} 触发一次（触发后 prompt 自动清理）`}\n` +
								`  目录：${dir}\n  任务：${prompt}${late}\n` +
								`  plan.json：${file}（daemon 每 60s 扫一次）`,
						},
					],
					details: { schedule: entry, file },
				};
			}

			if (action === "cancel") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail('cancel 需要 id（用 list 查），或 id="all" 清空全部预约');
				let removed = 0;
				try {
					updatePlan((plan) => {
						const before = plan.schedules.length;
						plan.schedules = id === "all" ? [] : plan.schedules.filter((s) => s.id !== id);
						removed = before - plan.schedules.length;
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				audit({ kind: "schedule-cancel", id, removed, cwd: ctx.cwd });
				if (!removed) return fail(`没有这条预约：${id}（用 action=list 看现存 id）`);
				return { content: [{ type: "text" as const, text: `已取消 ${removed} 条预约（${id}）` }], details: { id, removed } };
			}

			if (action === "on" || action === "off") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail(`${action} 需要 id`);
				let found = false;
				const want = action === "on";
				try {
					updatePlan((plan) => {
						plan.schedules = plan.schedules.map((s) => {
							if (s.id !== id) return s;
							found = true;
							return { ...s, enabled: want };
						});
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				if (!found) return fail(`没有这条预约：${id}`);
				audit({ kind: `schedule-${action}`, id, cwd: ctx.cwd });
				return { content: [{ type: "text" as const, text: `预约 ${id}：enabled=${want}` }], details: { id, enabled: want } };
			}

			return fail(`未知 action：${action}（add | list | cancel | off | on）`);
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
			const pending = readPlan().schedules.length;
			ctx.ui?.notify?.(`pi-auto：keepAlive=${now.keepAlive}，轮次=${now.rounds}，预约=${pending} 条`, "info");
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
