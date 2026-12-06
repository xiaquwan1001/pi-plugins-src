/**
 * pi-auto 的运行期闭包：**一次会话进程一份**的可变状态 + 需要它的动作。
 *
 * 拆分前这些变量和函数都写在 `extensions/pi-auto.ts` 的插件工厂里（state/timerHandles/idleTimer/
 * pendingHandoff/bgPoller/...）。语义拆分把它们收进 `createRuntime(pi)`：入口只做装配
 * （register* + 钩子），工具体与钩子逻辑各自在 `src/session/*` 里通过传进来的 runtime 读写同一份闭包。
 *
 * 约束（与拆分前逐字一致）：
 *   - 磁盘状态是权威，这里只在内存里缓存「进程内句柄」与本次会话的最新快照。
 *   - 不发消息：投递通道只有 pi-mailbox 的文件信箱（`enqueueMailbox`）。
 *   - 句柄一律 `unref()`，不拖住进程退出。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	agentDir,
	audit,
	envDefaultOn,
	firstRunNotice,
	enqueueMailbox,
	formatLocal,
	initialKeepAlive,
	isBootSession,
	MAX_TIMER_MS,
	mailboxRoot,
	parseAfter,
	probeDaemon,
	procStartTime,
	purgeAutoMailbox,
	readConfig,
	readJobs,
	readState,
	readTimers,
	retire,
	slugFor,
	STATUS_KEY,
	supersedePendingTimers,
	TIMER_STALE_MS,
	timersReqDir,
	unretire,
	writeConfig,
	writeJobs,
	writeState,
	writeTimers,
} from "../state.ts";
import type { AutoConfig, AutoState, BgJob, DaemonState, TimerEntry } from "../state.ts";
import {
	armIdle as idleArm,
	clearIdle as idleClear,
	fireIdle as idleFire,
	resetIdleBudget as idleReset,
	scheduleNudge as idleNudge,
} from "./idle.ts";

/** 待派的交接 brief（auto = 上下文到线自动交接；renew = 批次完成交棒）。 */
export interface PendingHandoff {
	text: string;
	kind: "auto" | "renew";
}

/** 上一次 off 清场的结果，供工具/命令回报（不影响状态文件）。 */
export interface ClearedPending {
	timers: number;
	files: number;
}

/** 首装配置（惰性读）。 */
export interface FirstRun {
	justInstalled: boolean;
	cfg: AutoConfig;
}

/**
 * 回灌的**兜底**新鲜度闸：只在状态文件没写 `procStart`（旧版扩展写下的）时生效。
 * 有 `procStart` 时按进程身份判（见 rehydrate 的注释），时间闸不再参与——否则「会话闲置 >10 分钟
 * 之后真 `/new`」这种正该保留账目的场景会被误杀。
 */
export const REHYDRATE_MAX_AGE_MS = 10 * 60_000;

/**
 * 「活动时间刷新」（`tool_execution_start`）的最小间隔，`PI_AUTO_ACTIVITY_TOUCH_MS` 可覆盖。
 * stall 判据要的是分钟级精度（`PI_AUTO_RENEW_STALL_MIN` 以 10 分钟为单位），工具密集的会话却会以
 * 上千次调用放大每一次 `touch`（读盘合并 + 整份写盘 + paintStatus）。30 s 一跳既让长工具调用期间
 * `updatedAt` 一直新鲜，又把写盘次数从「每个工具调用」压到「每 30 s 至多一次」。
 */
const DEFAULT_ACTIVITY_TOUCH_MS = 30_000;

function activityTouchMs(): number {
	const raw = (process.env.PI_AUTO_ACTIVITY_TOUCH_MS ?? "").trim();
	if (!raw) return DEFAULT_ACTIVITY_TOUCH_MS;
	const ms = Number(raw);
	return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_ACTIVITY_TOUCH_MS;
}

/** 一次会话进程一份的闭包：可变状态 + 需要它的动作。 */
export interface Runtime {
	pi: ExtensionAPI;
	state: AutoState | undefined;
	inflight: boolean;
	lastOutcome: string;
	nudgeAttempts: number;
	nudgeTimer: ReturnType<typeof setTimeout> | undefined;
	idleTimer: ReturnType<typeof setTimeout> | undefined;
	timerPoller: ReturnType<typeof setInterval> | undefined;
	bgPoller: ReturnType<typeof setInterval> | undefined;
	ctxRef: ExtensionContext | undefined;
	pendingHandoff: PendingHandoff | undefined;
	firstRun: FirstRun | undefined;
	lastCleared: ClearedPending | null;
	/** 计时器/后台命令的运行期句柄（磁盘状态是权威，这里只是「到点提醒」的定时器）。 */
	timerHandles: Map<string, ReturnType<typeof setTimeout>>;
	/** 今日补充的跨项目二次确认：key = scope\u0000text，值为过期时刻（会话内有效，不跨进程）。 */
	pendingToday: Map<string, number>;
	ensureFirstRun(): FirstRun;
	checkDaemonOnce(ctx: ExtensionContext, now: AutoState): void;
	contextPercent(ctx: ExtensionContext): number | null;
	handoffExtensionInstalled(): boolean;
	fireTimer(entry: TimerEntry): void;
	armTimer(entry: TimerEntry): void;
	refreshBgPoller(): void;
	clearIdle(): void;
	resetIdleBudget(reason: string): void;
	fireIdle(): void;
	armIdle(cur: AutoState): void;
	paintStatus(ctx?: ExtensionContext): void;
	reconcileTimers(): void;
	drainTimerRequests(): void;
	refreshTimerPoller(): void;
	rehydrate(ctx: ExtensionContext, disk: AutoState | null): AutoState | undefined;
	touch(ctx: ExtensionContext, patch?: Partial<AutoState>): AutoState;
	/** `tool_execution_start` 用：距上次活动刷新 < `PI_AUTO_ACTIVITY_TOUCH_MS` 时整次跳过（不读盘/不写盘/不 paint）。 */
	touchActivity(ctx: ExtensionContext): void;
	/** 唯一的写盘口径：先合并 daemon 标记再 `writeState`（touch / idle 的写盘点都走它）。 */
	saveState(next?: AutoState): void;
	clearPendingForOff(cwd: string): ClearedPending;
	setKeepAlive(ctx: ExtensionContext, enabled: boolean, by: "agent" | "command" | "retired", note?: string): AutoState;
	scheduleNudge(now: AutoState, reason: string): void;
}

export function createRuntime(pi: ExtensionAPI): Runtime {
	let state: AutoState | undefined;
	let inflight = false;
	let nudgeTimer: ReturnType<typeof setTimeout> | undefined;
	let nudgeAttempts = 0;
	let lastOutcome = "completed";
	const pendingToday = new Map<string, number>();
	const timerHandles = new Map<string, ReturnType<typeof setTimeout>>();
	let bgPoller: ReturnType<typeof setInterval> | undefined;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let lastCleared: ClearedPending | null = null;
	let timerPoller: ReturnType<typeof setInterval> | undefined;
	let ctxRef: ExtensionContext | undefined;
	let pendingHandoff: PendingHandoff | undefined;
	let firstRun: FirstRun | undefined;
	/** 上一次活动刷新（`touchActivity`）的时刻；**只在闭包里**，不进 AutoState（它只是写放大控制，不是会话状态）。 */
	let lastActivityTouchAt = 0;

	/**
	 * 首次运行就把配置写盘（= 「安装」时刻），并返回本进程用的那份。
	 * `PI_AUTO_DAEMON_STATE=ok|missing` 只给离线自测用（不碰 systemctl）。
	 */
	const ensureFirstRun = (): FirstRun => {
		if (firstRun) return firstRun;
		let cfg = readConfig();
		const justInstalled = !cfg;
		if (!cfg) {
			cfg = {
				version: 1,
				installedAt: new Date().toISOString(),
				defaultOn: envDefaultOn(),
				daemonRemindedAt: null,
				daemonOk: null,
			};
			writeConfig(cfg);
		}
		firstRun = { justInstalled, cfg };
		return firstRun;
	};

	/** 守护进程体检：每次会话启动都查（底栏要准），提醒只发首次。 */
	const checkDaemonOnce = (ctx: ExtensionContext, now: AutoState): void => {
		if (process.env.PI_AUTO_SKIP_DAEMON_CHECK === "1") return;
		const fake = (process.env.PI_AUTO_DAEMON_STATE ?? "").trim().toLowerCase();
		const daemon: DaemonState =
			fake === "ok"
				? { installed: true, enabled: true, active: true, ok: true }
				: fake === "missing"
					? { installed: false, enabled: false, active: false, ok: false }
					: probeDaemon();
		const cur = ensureFirstRun();
		const notice = firstRunNotice(cur.cfg, daemon);
		const next: AutoConfig = { ...cur.cfg, daemonOk: daemon.ok, daemonRemindedAt: notice ? new Date().toISOString() : cur.cfg.daemonRemindedAt };
		if (next.daemonOk !== cur.cfg.daemonOk || next.daemonRemindedAt !== cur.cfg.daemonRemindedAt) writeConfig(next);
		firstRun = { justInstalled: cur.justInstalled, cfg: next };
		audit({ kind: "daemon-probe", cwd: now.cwd, ...daemon, reminded: Boolean(notice) });
		if (!notice) return;
		try {
			ctx.ui?.notify?.(notice, "warning");
		} catch {
			/* print/json 模式没有通知面 */
		}
		audit({ kind: "first-run-notice", cwd: now.cwd, boot: now.boot, ...daemon });
	};

	/** 与 footer / context_usage 同一个数；拿不到就是 null（不猜）。 */
	const contextPercent = (ctx: ExtensionContext): number | null => {
		try {
			const usage = ctx.getContextUsage?.();
			const pct = usage?.percent;
			return typeof pct === "number" && Number.isFinite(pct) ? pct : null;
		} catch {
			return null;
		}
	};

	/** auto 模式要求 pi-agent-handoff 已装：settings 里没有就当 remind，别派一个不存在的命令。 */
	const handoffExtensionInstalled = (): boolean => {
		try {
			const raw = fs.readFileSync(path.join(agentDir(), "settings.json"), "utf8");
			return /pi-agent-handoff/.test(raw);
		} catch {
			return false;
		}
	};

	const fireTimer = (entry: TimerEntry): void => {
		timerHandles.delete(entry.id);
		writeTimers(readTimers().filter((t) => t.id !== entry.id));
		paintStatus();
		const at = formatLocal(new Date(entry.dueAt));
		const lateMin = Math.max(0, Math.round((Date.now() - entry.dueAt) / 60_000));
		enqueueMailbox(
			`【pi-auto 计时器】到点（${at}）${lateMin >= 2 ? `，迟到 ${lateMin} 分钟` : ""}：${entry.note}\n` +
				"先核实状态：这单若已完成，只回一句确认 + `auto_timer cancel all` + `auto_switch off`，别重做一遍。" +
				"开关仍开且活没完就接着推进；等的东西还没好就再 `auto_timer` 排下一次（默认会替换掉本 cwd 的旧计时器）。",
			{
				cwd: entry.cwd,
				kind: "timer",
				// 同一 cwd 的计时器唤醒只该有一次：叠着的旧件由 enqueueMailbox 就地替换。
				dedupeKey: `timer:${entry.cwd ?? ""}`,
				// 到点后 20 分钟还没被投递（会话忙完一整轮 / 已 off）= 过期指令，扣下更好
				ttlMs: TIMER_STALE_MS,
			},
		);
		audit({ kind: "timer-fired", id: entry.id, dueAt: at, note: entry.note.slice(0, 120), cwd: entry.cwd, lateMin });
		// 等到的东西到了 = 新证据：当天的 idle 预算重新起算（不叠一次 idle 轻推）
		rt.clearIdle();
		rt.resetIdleBudget("timer-fired");
	};

	const armTimer = (entry: TimerEntry): void => {
		const prev = timerHandles.get(entry.id);
		if (prev) clearTimeout(prev);
		const delay = Math.max(0, entry.dueAt - Date.now());
		const handle = setTimeout(() => fireTimer(entry), delay);
		(handle as unknown as { unref?: () => void }).unref?.();
		timerHandles.set(entry.id, handle);
		paintStatus();
	};

	/** 后台任务完成轮询：只在有活任务时挂一个 5 s 的 unref 定时器。 */
	const refreshBgPoller = (): void => {
		if (bgPoller) {
			clearInterval(bgPoller);
			bgPoller = undefined;
		}
		if (!readJobs().length) return;
		const pollMs = Number(process.env.PI_AUTO_BG_POLL_MS ?? "");
		const interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 5_000;
		bgPoller = setInterval(() => {
			const jobs = readJobs();
			if (!jobs.length) {
				refreshBgPoller();
				return;
			}
			let changed = false;
			const keep: BgJob[] = [];
			for (const job of jobs) {
				let rc: string | undefined;
				try {
					rc = fs.readFileSync(job.rcFile, "utf8").trim();
				} catch {
					rc = undefined;
				}
				if (rc === undefined) {
					keep.push(job);
					continue;
				}
				changed = true;
				let tail = "";
				try {
					tail = fs.readFileSync(job.log, "utf8").slice(-800).trim();
				} catch {
					tail = "（日志读不到）";
				}
				enqueueMailbox(
					`【pi-auto 后台命令结束】${job.command}\n` +
						`  rc=${rc}  日志：${job.log}\n` +
						(tail ? `  日志尾：\n${tail}\n` : "") +
						"开关仍开就接着收这单（读数/收口/提交）；做完才 `auto_switch({action:\"off\"})`。",
				);
				audit({ kind: "bg-done", id: job.id, rc, log: job.log, command: job.command.slice(0, 120) });
			}
			if (changed) {
				writeJobs(keep);
				paintStatus();
				rt.clearIdle();
				rt.resetIdleBudget("bg-done");
			}
		}, interval);
		(bgPoller as unknown as { unref?: () => void }).unref?.();
	};

	// ---- 底栏状态段（auto 开关 + 本轮计数 + 排着的计时器/后台命令）--------
	// 底栏空间小：`auto on #12 tm2@15:06 bg1` = 开关 on、本轮计数 12、2 个计时器最早 15:06 到点、1 个后台命令。
	// 只读磁盘（定时器/后台入口都会调它刷新），拿不到 ctx 就什么也不做。
	const paintStatus = (ctx?: ExtensionContext): void => {
		const c = ctx ?? ctxRef;
		if (!c || !state) return;
		const bits = [`auto ${state.keepAlive ? "on" : "off"}`];
		// 守护进程不在（首次提醒过的那个体检结果）：常驻 `svc!`，免得「以为自动拉起在跑」
		if (firstRun?.cfg.daemonOk === false) bits.push("svc!");
		if (state.rounds) bits.push(`#${state.rounds}`);
		const timers = readTimers();
		if (timers.length) {
			const next = Math.min(...timers.map((t) => t.dueAt));
			bits.push(`tm${timers.length}@${formatLocal(new Date(next)).slice(11)}`);
		}
		const jobs = readJobs();
		if (jobs.length) bits.push(`bg${jobs.length}`);
		try {
			c.ui?.setStatus?.(STATUS_KEY, bits.join(" "));
		} catch {
			/* print/json 模式没有状态行 */
		}
	};

	// ---- 外部计时器请求（`/timer` / `pi-auto timer` 只丢请求文件，不抢写权威列表）----
	const reconcileTimers = (): void => {
		const disk = readTimers();
		const ids = new Set(disk.map((t) => t.id));
		for (const [id, h] of [...timerHandles]) {
			if (ids.has(id)) continue;
			clearTimeout(h);
			timerHandles.delete(id);
		}
		for (const t of disk) {
			if (timerHandles.has(t.id)) continue;
			if (t.dueAt <= Date.now()) fireTimer(t);
			else armTimer(t);
		}
		paintStatus();
	};

	const drainTimerRequests = (): void => {
		let files: string[] = [];
		try {
			files = fs.readdirSync(timersReqDir()).filter((f) => f.endsWith(".json"));
		} catch {
			return;
		}
		if (!files.length) return;
		let list = readTimers();
		let handled = 0;
		for (const file of files.sort()) {
			const full = path.join(timersReqDir(), file);
			try {
				const req = JSON.parse(fs.readFileSync(full, "utf8")) as {
					action?: string;
					id?: string;
					after?: string;
					dueAt?: number;
					note?: string;
					source?: string;
					cwd?: string;
				};
				const action = String(req.action ?? "set");
				if (action === "cancel") {
					const id = String(req.id ?? "all");
					list = id === "all" ? [] : list.filter((t) => t.id !== id);
					audit({ kind: "timer-cancel", id, source: req.source ?? "cli", cwd: state?.cwd });
				} else if (action === "set") {
					const dueAt =
						Number.isFinite(req.dueAt) && Number(req.dueAt) > 0
							? Number(req.dueAt)
							: req.after
								? parseAfter(req.after).getTime()
								: Number.NaN;
					if (!Number.isFinite(dueAt)) throw new Error("缺 dueAt/after");
					if (dueAt - Date.now() > MAX_TIMER_MS) throw new Error("超过 7 天上限");
					const entry: TimerEntry = {
						id: `tm-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
						dueAt,
						note: String(req.note ?? "").slice(0, 280) || "（外部计时器）",
						createdAt: new Date().toISOString(),
						source: req.source === "tui" ? "tui" : "cli",
						cwd: req.cwd ? String(req.cwd) : state?.cwd,
					};
					// 外部入口（/timer、CLI）也守「同 cwd 单计时器」，否则用户连敲几次同样会叠一堆。
					const sup = supersedePendingTimers(list, entry);
					list = sup.list;
					for (const t of sup.replaced) {
						const h = timerHandles.get(t.id);
						if (h) clearTimeout(h);
						timerHandles.delete(t.id);
					}
					if (sup.replaced.length) {
						audit({ kind: "timer-superseded", ids: sup.replaced.map((t) => t.id), by: entry.id, cwd: entry.cwd });
					}
					audit({
						kind: "timer-set",
						id: entry.id,
						dueAt: formatLocal(new Date(dueAt)),
						note: entry.note.slice(0, 120),
						source: entry.source,
						cwd: state?.cwd,
					});
				} else {
					throw new Error(`未知 action：${action}`);
				}
				fs.rmSync(full, { force: true });
				handled += 1;
			} catch (error) {
				audit({ kind: "timer-request-failed", file, error: String(error) });
				try {
					fs.renameSync(full, `${full}.bad`);
				} catch {
					/* ignore */
				}
			}
		}
		if (!handled) return;
		writeTimers(list);
		reconcileTimers();
	};

	const refreshTimerPoller = (): void => {
		if (timerPoller) {
			clearInterval(timerPoller);
			timerPoller = undefined;
		}
		const raw = Number(process.env.PI_AUTO_TIMER_POLL_MS ?? "");
		const interval = Number.isFinite(raw) && raw > 0 ? raw : 3_000;
		timerPoller = setInterval(drainTimerRequests, interval);
		(timerPoller as unknown as { unref?: () => void }).unref?.();
	};

	/**
	 * 换会话回灌：`/new`、交接换会话、`/reload` 都只 reload 扩展实例（docs/extensions.md:512），
	 * pid 与 cwd 不变，而模块级 `state` 随实例重建 ⇒ 不回灌就把「今天交过几次棒 / 冷却到现在 /
	 * idle 当天预算 / 交接线进度」一律写成默认值（renewCount/renewDone/idleDate 全丢）。
	 *
	 * 保留（跨会话累计的账）：keepAlive、renewCount/renewDate/renewDone/lastRenewAt、
	 * idleNudges/idleDate、handoffStage/handoffPercent/handoffReminders/lastHandoffAt。
	 * 重置（属于「这一次会话」的）：rounds/outcome/phase/lastNudgeAt/idleDueAt/
	 * contextPercentMax/startedAt/sessionId —— 新会话从 0 轮开始，去抖与 idle 预算重新起算。
	 *
	 * 进程身份闸：状态文件带 `procStart`（写态进程的启动时刻）时才回灌，且必须与**本进程**的
	 * `procStart` 相等。判据目标是拦住「`pi_cleanup` 把死会话状态留 1 天（lib.sh）+ pid 被新进程
	 * 复用 + cwd 又碰巧相同」——pid 一样但 procStart 必然不同，那种外人的
	 * renewCount/idleNudges/handoffStage/lastHandoffAt 不许灌进新会话（交接提醒被冷却压住）。
	 * 时间闸会误杀「会话闲置 >10 分钟再真 `/new`」（那正是要保留账目的场景），所以不再用它卡。
	 *
	 * 旧版状态（没有 `procStart`）或本进程读不到 `/proc/self/stat`（非 Linux）：回落
	 * `REHYDRATE_MAX_AGE_MS` 的兜底新鲜度闸（`updatedAt` 过旧/解析不出来就不回灌）。
	 *
	 * 口径：`keepAlive` 只在**状态文件还在**时被回灌。真 `off`（内存 keepAlive=false）会在
	 * `session_shutdown` 删掉状态文件，所以换会话后 `keepAlive` 由 `initialKeepAlive()` 重算（默认 on）。
	 */
	const rehydrate = (ctx: ExtensionContext, disk: AutoState | null): AutoState | undefined => {
		if (!disk || disk.pid !== process.pid || disk.cwd !== ctx.cwd) return undefined;
		const ownProcStart = procStartTime();
		if (disk.procStart && ownProcStart) {
			if (disk.procStart !== ownProcStart) return undefined;
		} else {
			const stamp = Date.parse(String(disk.updatedAt ?? ""));
			if (!Number.isFinite(stamp) || Date.now() - stamp > REHYDRATE_MAX_AGE_MS) return undefined;
		}
		state = {
			...disk,
			sessionId: ctx.sessionManager?.getSessionId?.() ?? disk.sessionId,
			boot: isBootSession(),
			rounds: 0,
			outcome: "completed",
			phase: "start",
			lastNudgeAt: null,
			idleDueAt: null,
			contextPercentMax: null,
			startedAt: new Date().toISOString(),
		};
		return state;
	};

	/**
	 * 唯一的写盘口径。整份重写之前先把 daemon（lib.sh）写进磁盘的三个「已递过/失败退避」标记
	 * 合并回来 —— 它们 owner 是 lib.sh，内存态里通常没有；不合并的话每一次 touch / idle 定时器
	 * 到点的整份重写都会抹掉它们 ⇒「只递一次」退化成「下一次写盘再递一次」，失败退避也失效。
	 * 同时补上本进程的 `procStart`（回灌的进程身份闸）。
	 */
	const saveState = (next?: AutoState): void => {
		state = next ?? state;
		if (!state) return;
		const disk = readState(process.pid);
		if (!state.renewFallbackAt && disk?.renewFallbackAt) state.renewFallbackAt = disk.renewFallbackAt;
		if (!state.renewNudgeAt && disk?.renewNudgeAt) state.renewNudgeAt = disk.renewNudgeAt;
		if (!state.renewNudgeFailAt && disk?.renewNudgeFailAt) state.renewNudgeFailAt = disk.renewNudgeFailAt;
		state.procStart = procStartTime();
		writeState(state);
	};

	const touch = (ctx: ExtensionContext, patch: Partial<AutoState> = {}): AutoState => {
		ctxRef = ctx;
		const now = new Date().toISOString();
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
		state ??= {
			pid: process.pid,
			cwd: ctx.cwd,
			slug: slugFor(ctx.cwd),
			sessionId,
			boot: isBootSession(),
			// 首装默认开（配置里的 defaultOn）；托管会话恒开；`PI_AUTO_DEFAULT_ON=0` 可关 —— 不许静默自己续轮
			keepAlive: initialKeepAlive(ensureFirstRun().cfg),
			rounds: 0,
			outcome: "completed",
			phase: "start",
			lastNudgeAt: null,
			startedAt: now,
			updatedAt: now,
		};
		state = { ...state, ...patch, cwd: ctx.cwd, slug: slugFor(ctx.cwd), sessionId, updatedAt: now };
		saveState();
		paintStatus(ctx);
		return state;
	};

	/**
	 * 活动时间刷新的节流版 `touch`：距上次 < `PI_AUTO_ACTIVITY_TOUCH_MS` 就**整次跳过** —— 不 `readState`
	 * 合并、不整份写盘、不 `paintStatus`。为什么不同步每个工具调用：这个写盘唯一的用途是给 stall 判据
	 * 留「最后一次活动时刻」，判据本身是 10 分钟粒度，逐次精确没有意义，而工具密集的会话（上千次调用）
	 * 会让每次整份重写的开销持续放大。第一次调用一定会落盘（`lastActivityTouchAt` 从 0 起算）。
	 */
	const touchActivity = (ctx: ExtensionContext): void => {
		const nowMs = Date.now();
		if (nowMs - lastActivityTouchAt < activityTouchMs()) return;
		lastActivityTouchAt = nowMs;
		touch(ctx);
	};

	/**
	 * 收工清场：撤掉本会话所有待响计时器，并扣掉信箱里还没投递的 pi-auto 件。
	 *
	 * 2026-12-05 事故：y700-elden 19:11 收工时盘上只有 1 条未响计时器可撤，另外 5 条早已 fired、
	 * 消息躺在 inbox 里等下一轮投递 —— off 之后照样被自己的旧指令叫醒 4 次。off 必须是完整收工信号，
	 * 不能只管 keepAlive。
	 */
	const clearPendingForOff = (cwd: string): ClearedPending => {
		const before = readTimers();
		const keep = before.filter((t) => t.cwd && t.cwd !== cwd);
		for (const t of before) {
			if (keep.includes(t)) continue;
			const h = timerHandles.get(t.id);
			if (h) clearTimeout(h);
			timerHandles.delete(t.id);
		}
		if (keep.length !== before.length) writeTimers(keep);
		const mailbox = mailboxRoot();
		const { files } = purgeAutoMailbox(path.join(mailbox, "inbox", String(process.pid)), cwd);
		paintStatus();
		return { timers: before.length - keep.length, files };
	};

	const setKeepAlive = (ctx: ExtensionContext, enabled: boolean, by: "agent" | "command" | "retired", note?: string): AutoState => {
		const next = touch(ctx, { keepAlive: enabled });
		if (enabled) {
			unretire(next.cwd);
			// 人/agent 重新 on = 重新授权：当天 idle 次数重新起算
			rt.clearIdle();
			rt.resetIdleBudget("switch-on");
		} else {
			if (next.boot) retire(next.cwd, note?.trim() || by, { sessionId: next.sessionId, pid: next.pid, boot: next.boot });
			const cleared = clearPendingForOff(next.cwd);
			lastCleared = cleared;
			if (cleared.timers || cleared.files) audit({ kind: "off-cleared", by, cwd: next.cwd, ...cleared });
		}
		audit({ kind: enabled ? "on" : "off", by, cwd: next.cwd, note: note ?? null, rounds: next.rounds });
		return next;
	};


	const rt: Runtime = {
		pi,
		get state() {
			return state;
		},
		set state(next: AutoState | undefined) {
			state = next;
		},
		get inflight() {
			return inflight;
		},
		set inflight(next: boolean) {
			inflight = next;
		},
		get lastOutcome() {
			return lastOutcome;
		},
		set lastOutcome(next: string) {
			lastOutcome = next;
		},
		get nudgeAttempts() {
			return nudgeAttempts;
		},
		set nudgeAttempts(next: number) {
			nudgeAttempts = next;
		},
		get nudgeTimer() {
			return nudgeTimer;
		},
		set nudgeTimer(next: ReturnType<typeof setTimeout> | undefined) {
			nudgeTimer = next;
		},
		get idleTimer() {
			return idleTimer;
		},
		set idleTimer(next: ReturnType<typeof setTimeout> | undefined) {
			idleTimer = next;
		},
		get timerPoller() {
			return timerPoller;
		},
		set timerPoller(next: ReturnType<typeof setInterval> | undefined) {
			timerPoller = next;
		},
		get bgPoller() {
			return bgPoller;
		},
		set bgPoller(next: ReturnType<typeof setInterval> | undefined) {
			bgPoller = next;
		},
		get ctxRef() {
			return ctxRef;
		},
		set ctxRef(next: ExtensionContext | undefined) {
			ctxRef = next;
		},
		get pendingHandoff() {
			return pendingHandoff;
		},
		set pendingHandoff(next: PendingHandoff | undefined) {
			pendingHandoff = next;
		},
		get firstRun() {
			return firstRun;
		},
		set firstRun(next: FirstRun | undefined) {
			firstRun = next;
		},
		get lastCleared() {
			return lastCleared;
		},
		set lastCleared(next: ClearedPending | null) {
			lastCleared = next;
		},
		timerHandles,
		pendingToday,
		ensureFirstRun,
		checkDaemonOnce,
		contextPercent,
		handoffExtensionInstalled,
		fireTimer,
		armTimer,
		refreshBgPoller,
		clearIdle: () => idleClear(rt),
		resetIdleBudget: (reason: string) => idleReset(rt, reason),
		fireIdle: () => idleFire(rt),
		armIdle: (cur: AutoState) => idleArm(rt, cur),
		paintStatus,
		reconcileTimers,
		drainTimerRequests,
		refreshTimerPoller,
		rehydrate,
		touch,
		touchActivity,
		saveState,
		clearPendingForOff,
		setKeepAlive,
		scheduleNudge: (now: AutoState, reason: string) => idleNudge(rt, now, reason),
	};
	return rt;
}
