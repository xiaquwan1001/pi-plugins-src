/**
 * `plan.json` 契约（version 2）与预约解析：projects/today/schedules 的读写、锁、前向兼容门，
 * `when` 宽松解析（中文/相对时长）、今日补充 hash 与跨项目二次确认。
 *
 * 与服务侧 lib.sh 共用同一份 plan.json 与同一把 `<plan>.lockdir`；版本号按盘上原样保留，
 * 高于 PLAN_VERSION 时**拒写**（降级重写会静默丢字段）。
 *
 * 本文件只依赖 paths（根/时间/目录解析），不 import 宿主 pi API。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { autoRoot, localDate, resolveDir } from "./paths.ts";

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
	/** 迟到大久没被守护进程看到 ⇒ 不再回补，标成「错过」（once 同时 enabled=false，条目保留给人看）。 */
	missedAt?: string | null;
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

/** 与服务侧保持一致：PI_AUTO_PLAN_FILE > autoRoot()/plan.json（autoRoot = PI_AUTO_AGENT_STATE || <agentDir>/state/auto）。 */
export function planFile(env: NodeJS.ProcessEnv = process.env): string {
	const explicit = env.PI_AUTO_PLAN_FILE?.trim();
	if (explicit) return explicit;
	const agentState = env.PI_AUTO_AGENT_STATE?.trim();
	if (agentState) return path.join(agentState, "plan.json");
	return path.join(autoRoot(), "plan.json");
}

/** plan.json 的当前契约版本。更高的版本只读（`updatePlan` 拒写）。 */
export const PLAN_VERSION = 2;

function emptyPlan(): PlanFile {
	return { version: PLAN_VERSION, today: { date: "", dir: "", prompt: "", hash: "", deliveredTo: [] }, projects: [], schedules: [] };
}

/** 原样读盘上的 plan.json（含未知顶层键） + 规整后的视图；读不到时 raw 为空。 */
function readPlanRaw(env: NodeJS.ProcessEnv): { raw: Record<string, unknown>; plan: PlanFile } {
	try {
		const raw = JSON.parse(fs.readFileSync(planFile(env), "utf8")) as unknown;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { raw: {}, plan: emptyPlan() };
		const obj = raw as Record<string, unknown>;
		const today = (obj.today && typeof obj.today === "object" ? obj.today : {}) as Partial<PlanFile["today"]>;
		return {
			raw: obj,
			plan: {
				// 版本按盘上的值原样保留（不静默降级）；缺字段按当前版本理解
				version: typeof obj.version === "number" ? obj.version : PLAN_VERSION,
				today: { date: "", dir: "", prompt: "", hash: "", deliveredTo: [], ...today },
				projects: Array.isArray(obj.projects) ? (obj.projects as PlanProject[]) : [],
				schedules: Array.isArray(obj.schedules) ? (obj.schedules as Schedule[]) : [],
			},
		};
	} catch {
		return { raw: {}, plan: emptyPlan() };
	}
}

export function readPlan(env: NodeJS.ProcessEnv = process.env): PlanFile {
	return readPlanRaw(env).plan;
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
		const { raw, plan } = readPlanRaw(env);
		if (plan.version > PLAN_VERSION) {
			// 未来的 plan.json 可能有本版本不认识的语义：降级重写会静默丢字段，所以拒写。
			throw new Error(
				`plan.json version=${plan.version} 高于本插件支持的 version=${PLAN_VERSION}，拒绝写入（${file} 未改动）。` +
					`请升级 pi-auto（npm i -g pi-auto-unattended@latest）后再改预约/今日补充。`,
			);
		}
		mutate(plan);
		plan.version = PLAN_VERSION;
		const tmp = `${file}.tmp-${process.pid}`;
		// 保留未知顶层键：只覆盖本版本认识的四个键（`{...raw, ...plan}` 而非重建对象）
		fs.writeFileSync(tmp, `${JSON.stringify({ ...raw, ...plan }, null, 2)}\n`);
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

export function newScheduleId(now = new Date()): string {
	return `sch-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${crypto.randomBytes(3).toString("hex")}`;
}

/**
 * 预约的「迟到窗口」（分钟，与 lib.sh 的 PI_AUTO_SCHED_SLACK_MIN 同源）：到点后超过这么久才被守护
 * 进程看到，就不算这轮的任务，只记「错过」。没有它，recurring 会在晚上开机时立刻跑早上的任务，
 * once 错过的条目会在几天后突然炸出来（2026-12-05 实测「莫名其妙被唤起」）。
 */
export function scheduleSlackMin(env: NodeJS.ProcessEnv = process.env): number {
	const raw = Number(env.PI_AUTO_SCHED_SLACK_MIN ?? 90);
	return Number.isFinite(raw) && raw >= 0 ? raw : 90;
}

export function describeSchedule(s: Schedule): string {
	const when = s.mode === "recurring" ? `每天 ${s.time ?? "?"}` : s.at;
	const state = s.missedAt ? "错过" : s.enabled ? "on" : "off";
	const prompt = s.prompt.replace(/\s+/g, " ").slice(0, 120);
	const missed = s.missedAt ? `\n      错过：${s.missedAt}（迟到超过 ${scheduleSlackMin()} 分钟，没回补；on 会重新起算）` : "";
	return `  ${s.id}  [${s.mode}/${state}]  ${when}  ${s.dir}${missed}\n      任务：${prompt}`;
}

// ---------------------------------------------------------------- 今日补充（today）
//
// 2026-12-05 事故：today.prompt 原来没有作用域，单个项目的简报被投进所有会话。
// 现在的约束（与 lib.sh 同一份契约）：
//   - 作用域默认 = 会话 cwd（天然隔离），只有显式 all:true 才是广播；
//   - 跨项目写（scope ≠ cwd）或广播，**首次调用只拦截并警告**，按同样参数第二次调用才生效；
//   - 覆盖别人已占用的 today 也算跨项目写，同样两次确认；
//   - hash 必须与 lib.sh 的 pi_plan_today_hash 一致：sha1(prompt + "\n" + dir)。
export function todayHash(prompt: string, dir: string): string {
	return crypto.createHash("sha1").update(`${prompt}\n${dir}`).digest("hex");
}

export type TodayWriteCheck = { needsConfirm: boolean; reason?: string };

/** 纯函数：这次写 today 要不要二次确认（便于离线自测）。 */
export function checkTodayWrite(plan: PlanFile, scope: string, cwd: string, text: string, today = localDate(new Date())): TodayWriteCheck {
	const sameAsNow = plan.today.date === today && plan.today.prompt === text && (plan.today.dir ?? "") === scope;
	if (sameAsNow) return { needsConfirm: false };
	const crossProject = scope === "" || resolveDir(scope) !== resolveDir(cwd);
	const occupiesOthers = plan.today.date === today && (plan.today.prompt ?? "").trim() !== "" && (plan.today.dir ?? "") !== scope;
	if (crossProject && occupiesOthers) {
		const owner = plan.today.dir ? plan.today.dir : "所有 enabled 项目（广播）";
		return {
			needsConfirm: true,
			reason:
				scope === ""
					? `广播给所有 enabled 项目，且会覆盖 ${owner} 今天的补充`
					: `跨项目写（${resolveDir(scope)}），且会覆盖 ${owner} 今天的补充`,
		};
	}
	if (crossProject) {
		return {
			needsConfirm: true,
			reason:
				scope === ""
					? "广播给所有 enabled 项目（不是只给本会话）"
					: `写的是别的项目（${resolveDir(scope)}），本会话 cwd=${resolveDir(cwd)}`,
		};
	}
	if (occupiesOthers) {
		const owner = plan.today.dir ? plan.today.dir : "所有 enabled 项目（广播）";
		return { needsConfirm: true, reason: `会覆盖 ${owner} 今天的补充` };
	}
	return { needsConfirm: false };
}
