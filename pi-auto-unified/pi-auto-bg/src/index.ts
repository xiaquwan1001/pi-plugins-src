/**
 * `auto_bg` 工具：跑一条长命令（跑批/编译/长测试），**命令真的结束**时叫醒本会话。
 *
 * 命令进程与 pi 脱离（pi 退出不影响它），输出写 `<state>/bg/<id>/out.log`、rc 落 `<id>/rc`；
 * 本单元只在有活任务时挂一个 5s 的 unref 轮询（`PI_AUTO_BG_POLL_MS` 可调）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";

import { notifyTag, sessionIdOf } from "pi-plugin-kit";
import { MAX_TIMEOUT_MS, audit, bgAdoptedAudit, every, parseAfter, pidAlive, planAdoptWaiting, procStartTime, shellQuote } from "pi-auto-core";
import type { WakeMessage, WaitScope } from "pi-auto-core";
import {
	bgDeadlineAt,
	bgRoot,
	bgTimeoutMs,
	DEFAULT_BG_TIMEOUT_MS,
	isOwnJob,
	pruneDeadBgDirs,
	pruneDeadBgJobs,
	readJobRc,
	readJobs,
	retireLegacyBgJobs,
	writeJobs,
} from "./store.ts";
import type { StoredBgJob } from "./store.ts";

/** 命令条目在内部按盘上形状走（v1 老索引可能没有归属字段）。 */
type BgJob = StoredBgJob;

/** 超时保底：先 SIGTERM 整个进程组，宽限 10s 仍在就 SIGKILL（不宽限会漏掉挡住 TERM 的批）。 */
const BG_KILL_GRACE_MS = 10_000;

/**
 * `PI_AUTO_BG_POLL_MS` 的轮询间隔：空/非法/≤0 回落 5s；超过 2^31-1 夹到 `MAX_TIMEOUT_MS`
 * （Node 会把超上限的 interval 钳成 1ms，变成忙轮询）。
 */
export function bgPollIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
	const pollMs = Number(env.PI_AUTO_BG_POLL_MS ?? "");
	const interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 5_000;
	return Math.min(MAX_TIMEOUT_MS, interval);
}

/** 唤醒正文只带命令摘要（≤80 字符）：完整命令与日志尾部在日志文件/工具 tail 里可查。 */
function shortCommand(command: string): string {
	const flat = command.replace(/\s+/g, " ").trim();
	return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
}

/** 唤醒正文的日志指针：只给路径 + 读尾部的办法，不把 800 字符日志尾塞进模型消息。 */
function logPointer(job: StoredBgJob): string {
	return `  日志：${job.log}（尾部：auto_bg({action:"tail", id:"${job.id}"})）`;
}

/**
 * 杀这条命令的进程组（超时保底）。
 *
 * **身份核对**：杀之前先按 `procStart`（starttime）确认「这个 pid 还是当初那条命令」——
 * 只按 pid 杀，pid 复用就可能把别人的进程组（例如某个 systemd 单元的主进程）整组 TERM 掉，
 * 2026-12-10 生产 hub 就是这样被误杀的（另一个进程 kill 了 hub 的 MainPID）。缺 `procStart` 的旧条目
 * 只能按 pid 尽力，审计里用 `identity:"pid-only"` 标出来。
 *
 * @returns 是否真的发了 SIGTERM（没发 = 身份不对/已经不在）
 */
function killJobGroup(job: StoredBgJob, onLateKill: (pid: number) => void, onConfirm?: (identity: "starttime" | "pid-only") => void): boolean {
	if (!(job.pid > 1)) return false;
	if (!pidAlive(job.pid, job.procStart)) return false; // 身份不符（pid 复用）或已经退出：不敢杀
	onConfirm?.(job.procStart ? "starttime" : "pid-only");
	try {
		process.kill(-job.pid, "SIGTERM");
	} catch {
		return false; // 已经死了
	}
	const timer = setTimeout(() => {
		// 宽限期结束时**再核一次身份**：期间 pid 也可能被复用
		if (!pidAlive(job.pid, job.procStart)) return;
		try {
			process.kill(-job.pid, "SIGKILL");
			onLateKill(job.pid);
		} catch {
			/* 刚好退出 */
		}
	}, BG_KILL_GRACE_MS);
	// unref：宿主退出不该被这个宽限计时器拖住（回调不碰 ctx，reload 后也不会踩 stale ctx）。
	timer.unref?.();
	return true;
}

export interface BgUnit {
	statusSegments(): string[];
	count(): number;
	/** `fork` / `new+parentSession` 收养：把别的会话的命令改写成本会话的（同一段对话的分支在等同一件事）。 */
	adoptWaiting(by: string): number;
	/** 有活任务就挂轮询，没有就停掉。 */
	refresh(): void;
	/** `off`：撤掉本实例的轮询（不杀进程、不删索引/现场；`on` / 换会话的 refresh 再装载）。 */
	dropWaiting(): { stopped: boolean; jobs: number };
	/** 清孤儿：索引里 pid 已死的条目 + 没人认领且超过 1 天的 `bg/<id>/` 目录。 */
	prune(): { jobs: number; dirs: number };
	dispose(): void;
}

export function createBgUnit(
	pi: ExtensionAPI,
	wake: (m: WakeMessage) => void,
	onChange: () => void = () => undefined,
	/** 本会话的归属判据（入口按 `runtime.state` 注入）：只对它自己的（+ shared）命令叫醒。 */
	selfScope: () => WaitScope = () => ({ sessionId: "unknown", startedAt: "" }),
	/** 本会话现在是否还在收件状态（入口按 `runtime.state.keepAlive` 注入）：`off` 后一律不 wake。 */
	receiving: () => boolean = () => true,
): BgUnit {
	let poller: ReturnType<typeof setInterval> | undefined;

	/** 本会话现在能不能被这条命令叫醒。 */
	const own = (job: BgJob): boolean => isOwnJob(job, selfScope());

	/**
	 * 冷启动收货/尸检 wake 的延后宽限（默认 1000ms，0 = 立即）：session_start 里 `prune()` 发现
	 * 「会话不在时已结束」的条目会叫醒本会话；立刻注入会抢在 hub 用户 kickoff prompt 之前起 run，
	 * 让用户发言落到 busy 拒绝（2026-12-27 冷启动竞态）。宽限一拍让 kickoff 先落地。
	 */
	const startupWakeDelayMs = (): number => {
		const raw = String(process.env.PI_AUTO_STARTUP_WAKE_MS ?? "").trim();
		if (!raw) return 1000;
		const n = Number(raw);
		return Number.isFinite(n) && n >= 0 ? n : 1000;
	};
	let disposed = false;
	const deferStartupWake = (fn: () => void): void => {
		const delay = startupWakeDelayMs();
		if (delay <= 0) {
			if (!disposed && receiving()) fn();
			return;
		}
		const handle = setTimeout(() => {
			if (disposed || !receiving()) return;
			fn();
		}, delay);
		handle.unref?.();
	};

	/** 别人的命令到了终态：结单留档（`settledAt`/`rc`），**不叫醒**本会话。 */
	const settleForeign = (job: BgJob, patch: { rc?: string } = {}): BgJob => ({
		...job,
		...patch,
		settledAt: new Date().toISOString(),
	});

	/** 收养：别的会话的非共享条目改写成本会话（收工/换会话后交棒与 fork 是同一段对话）。 */
	const adoptWaiting = (by: string): number => {
		const sessionId = selfScope().sessionId;
		const plan = planAdoptWaiting(readJobs(), sessionId);
		if (!plan.ids.length) return 0;
		writeJobs(plan.entries);
		audit(bgAdoptedAudit(by, plan.ids, sessionId));
		refresh();
		return plan.ids.length;
	};

	const refresh = (): void => {
		if (poller) {
			clearInterval(poller);
			poller = undefined;
		}
		// off = 本会话不再被任何等待件叫醒：不挂轮询（条目/现场留在盘上，等 on 或下一个会话）。
		if (!receiving()) return;
		// 结单留档的（别的会话的终态）不需要再轮询；只有还在跑的才值得挂钟。
		if (!readJobs().some((job) => !job.settledAt)) return;
		const interval = bgPollIntervalMs();
		poller = every(interval, () => {
			// `off` 之后即使句柄晚一步才撤，也不许把消息投出去（与 timer 的「off 后不 fire」同口径）。
			if (!receiving()) {
				if (poller) {
					clearInterval(poller);
					poller = undefined;
				}
				return;
			}
			const jobs = readJobs();
			if (!jobs.some((job) => !job.settledAt)) {
				refresh();
				return;
			}
			let changed = false;
			const keep: BgJob[] = [];
			for (const job of jobs) {
				// 终态留档：归属会话不在了，条目留在索引里等它回来收货（不 wake、不重复结单）。
				if (job.settledAt) {
					keep.push(job);
					continue;
				}
				// 空文件 = 写方「先截断后写」的窗口（见 `store.ts:readJobRc`），不当成 rc=""。
				const rc = readJobRc(job);
				if (rc === undefined) {
					// 命令在写 rc 前被杀（kill -9 / OOM / 宿主退出）：只读 rc 会永远 running ⇒ settle 永远
					// timer-wait、不 armIdle。BgJob 没有 procStart，单靠 pid 只能尽力：pid 复用可能把死命令
					// 误判成活（保守方向：再多等一轮），但已死 pid 一定能判出来。
					if (pidAlive(job.pid)) {
						const deadline = bgDeadlineAt(job);
						if (Date.now() < deadline) {
							keep.push(job);
							continue;
						}
						// 超时保底：写漏 `timeout -k` 的命令可能永不返回，而唤醒只来自「命令结束」——
						// 没有这条，会话会被一条死命令永久挂住。杀进程组后按「超时结单」叫醒。
						const timeoutMs = Math.max(0, deadline - Date.parse(job.startedAt));
						killJobGroup(
							job,
							(pid) => audit({ kind: "bg-timeout-kill", id: job.id, pid, signal: "SIGKILL" }),
							(identity) => audit({ kind: "bg-timeout-term", id: job.id, pid: job.pid, signal: "SIGTERM", identity }),
						);
						changed = true;
						if (!own(job)) {
							// 超时保底照样执行（命令不许永久挂住），但叫醒只归归属会话。
							keep.push(settleForeign(job));
							audit({ kind: "bg-timeout", id: job.id, pid: job.pid, timeoutMs, foreign: true, log: job.log, command: job.command.slice(0, 120) });
							continue;
						}
						wake({
							text:
								`${notifyTag("auto", "bg-timeout")} 后台命令超时：${shortCommand(job.command)}\n` +
								`  超 ${Math.round(timeoutMs / 60_000)} 分钟未结束（pid=${job.pid}，已 SIGTERM，10s 后 SIGKILL）。\n` +
								`${logPointer(job)}\n` +
								"按超时结单：看日志判卡住还是本来就慢；下次自带 `timeout -k` 或 `auto_bg({timeout:\"12h\"})` 放大。",
							cwd: job.cwd,
							kind: "bg",
						});
						audit({ kind: "bg-timeout", id: job.id, pid: job.pid, timeoutMs, log: job.log, command: job.command.slice(0, 120) });
						continue;
					}
					changed = true;
					if (!own(job)) {
						keep.push(settleForeign(job));
						audit({ kind: "bg-lost", id: job.id, pid: job.pid, foreign: true, log: job.log, command: job.command.slice(0, 120) });
						continue;
					}
					wake({
						text:
							`${notifyTag("auto", "bg-lost")} 后台命令消失：${shortCommand(job.command)}\n` +
							`  没落 rc（pid=${job.pid} 已不在，可能被 kill 或随宿主退出）。\n` +
							`${logPointer(job)}\n` +
							"看日志决定重跑/继续，或 `auto_switch({action:\"off\"})` 结单。",
						cwd: job.cwd,
						kind: "bg",
					});
					audit({ kind: "bg-lost", id: job.id, pid: job.pid, log: job.log, command: job.command.slice(0, 120) });
					continue;
				}
				changed = true;
				if (!own(job)) {
					// 别的会话的命令结束了：结单留档，**不叫醒**本会话（否则 /new 之后会被上一会话的作业打扰）。
					keep.push(settleForeign(job, { rc }));
					audit({ kind: "bg-done-foreign", id: job.id, rc, sessionId: job.sessionId ?? null, log: job.log, command: job.command.slice(0, 120) });
					continue;
				}
				wake({
					text:
						`${notifyTag("auto", "bg-done")} 后台命令结束：${shortCommand(job.command)}\n` +
						`  rc=${rc}\n` +
						`${logPointer(job)}\n` +
						"接着收这单，或 `auto_switch({action:\"off\"})`。",
					cwd: job.cwd,
					kind: "bg",
				});
				audit({ kind: "bg-done", id: job.id, rc, log: job.log, command: job.command.slice(0, 120) });
			}
			if (changed) {
				writeJobs(keep);
				refresh();
				onChange();
			}
		});
	};

	/** `off`：立即撤轮询句柄（不等下一个 5s 窗口）；进程、索引、out.log/rc 一概不动。 */
	const dropWaiting = (): { stopped: boolean; jobs: number } => {
		const jobs = readJobs().filter((job) => own(job) && !job.settledAt).length;
		const stopped = poller !== undefined;
		if (poller) {
			clearInterval(poller);
			poller = undefined;
		}
		if (stopped) audit({ kind: "bg-poll-stopped", sessionId: selfScope().sessionId, jobs });
		return { stopped, jobs };
	};

	const state = (job: StoredBgJob): string => {
		try {
			return `rc=${fs.readFileSync(job.rcFile, "utf8").trim()}`;
		} catch {
			// 超时线写进读数：agent 看到「还早」还是「快到了」可以直接决定等或放大 timeout。
			const left = bgDeadlineAt(job) - Date.now();
			const when = new Date(bgDeadlineAt(job)).toISOString().slice(11, 16);
			return left > 0 ? `running（超时线 ${when}Z，剩 ${Math.round(left / 60_000)} 分钟）` : "running（已过超时线，下一轮轮询即结单）";
		}
	};

	pi.registerTool({
		name: "auto_bg",
		label: "后台命令（完成即唤醒）",
		description:
			"跑一条长命令（跑批/编译/长测试），**命令真的结束**时叫醒本会话；进程与 pi 脱离，输出写 state/auto/bg/<id>/out.log。" +
			"超时保底缺省 6h（timeout 或 PI_AUTO_BG_TIMEOUT_MS），到点 TERM/KILL 并按超时结单叫醒。" +
			"action=run（需 command，可带 timeout）| list | tail（需 id）| cancel（id 或 all）。",
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["run", "list", "tail", "cancel"], description: "run | list | tail | cancel" },
				command: { type: "string", description: "要跑的命令（bash -c；自带 timeout）" },
				timeout: { type: "string", description: "可选：本条命令的超时保底（例 90s / 2h / 12h；缺省 6h 或 PI_AUTO_BG_TIMEOUT_MS）" },
				shared: { type: "boolean", description: "显式跨会话：本 pid 的下一个会话也被这条命令叫醒（默认 false = 只属于本会话）" },
				id: { type: "string", description: "tail/cancel 的目标 id（cancel 接受 all）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		// registerTool 的 execute 拿到的是 ExtensionToolContext；标成 ExtensionContext 与契约不兼容（本文件只用 cwd）。
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
			const p = (params ?? {}) as { action?: string; command?: string; id?: string; timeout?: string; shared?: boolean };
			const action = String(p.action ?? "list");
			// 工具结果契约要求 details（AgentToolResult）；失败路径没有结构性数据，给空对象而不是省略字段。
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

			if (action === "list") {
				// 只看本会话的（+ shared）：别人的命令是休眠现场，不该被当成「我的活」。
				const jobs = readJobs().filter(own);
				return {
					content: [
						{
							type: "text" as const,
							text: jobs.length
								? `本会话后台命令（${jobs.length}）：\n${jobs
										.map((j) => `  ${j.id}  ${state(j)}  ${j.startedAt.slice(11, 16)}  ${j.command.slice(0, 100)}\n      日志：${j.log}`)
										.join("\n")}`
								: "本会话没有后台命令",
						},
					],
					details: { jobs },
				};
			}

			if (action === "tail" || action === "cancel") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail(`${action} 需要 id（用 action="list" 查）`);
				const jobs = readJobs();
				const hit = jobs.filter((j) => own(j) && (id === "all" ? true : j.id === id));
				if (!hit.length) return fail(`没有这个后台命令：${id}`);
				if (action === "tail") {
					const job = hit[0];
					let tail = "";
					try {
						tail = fs.readFileSync(job.log, "utf8").slice(-4000).trim();
					} catch {
						tail = "（日志还没生成）";
					}
					return {
						content: [{ type: "text" as const, text: `${job.id}  ${state(job)}  ${job.command}\n日志：${job.log}\n---\n${tail}` }],
						details: { job },
					};
				}
				for (const job of hit) {
					// pid ≤ 1 的脏条目不发信号：-pid 为 1 = 杀 init，为 0 = 杀自己的进程组。
					if (!(job.pid > 1)) continue;
					try {
						process.kill(-job.pid, "SIGTERM");
					} catch {
						/* 已经死了 */
					}
				}
				writeJobs(jobs.filter((j) => !hit.includes(j)));
				refresh();
				onChange();
				audit({ kind: "bg-cancel", id, removed: hit.length, cwd: ctx.cwd });
				return { content: [{ type: "text" as const, text: `已取消 ${hit.length} 条后台命令（${id}）` }], details: { id } };
			}

			if (action !== "run") return fail(`未知 action：${action}（run | list | tail | cancel）`);
			const command = String(p.command ?? "").trim();
			if (!command) return fail("run 需要 command");
			if (!fs.existsSync(ctx.cwd) || !fs.statSync(ctx.cwd).isDirectory()) return fail(`cwd 不存在：${ctx.cwd}`);
			let timeoutMs = bgTimeoutMs();
			const timeoutRaw = String(p.timeout ?? "").trim();
			if (timeoutRaw) {
				try {
					// 同一个时钟读数算时长：`parseAfter()` 内部再取一次 `Date.now()` 会吃掉 1 ms
					// ⇒ `timeout: "300ms"` 落到条目里是 299（短保底偏小；测试偶发红 299 !== 300）。
					const now = Date.now();
					const ms = parseAfter(timeoutRaw, new Date(now)).getTime() - now;
					if (!(ms > 0)) return fail(`timeout 必须是正时长：${timeoutRaw}（例 90s / 2h / 12h）`);
					timeoutMs = ms;
				} catch (error) {
					return fail(String(error instanceof Error ? error.message : error));
				}
			}
			const id = `bg-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
			const dir = path.join(bgRoot(), id);
			let job: BgJob;
			try {
				fs.mkdirSync(dir, { recursive: true });
				const log = path.join(dir, "out.log");
				const rcFile = path.join(dir, "rc");
				const fd = fs.openSync(log, "a");
				// 用子 shell 包住：命令自己 `exit N`/`set -e` 只退子 shell，不会跳过写 rc
				const child = spawn("/bin/bash", ["-c", `( ${command}\n) ; printf '%s' "$?" > ${shellQuote(rcFile)}`], {
					cwd: ctx.cwd,
					detached: true,
					stdio: ["ignore", fd, fd],
					env: process.env,
				});
				child.unref();
				fs.closeSync(fd);
				const startedAt = new Date().toISOString();
				job = {
					id,
					pid: child.pid ?? -1,
					command,
					cwd: ctx.cwd,
					log,
					rcFile,
					startedAt,
					procStart: procStartTime(child.pid),
					timeoutMs,
					deadlineAt: new Date(Date.now() + timeoutMs).toISOString(),
					sessionId: sessionIdOf(ctx) || "unknown",
					// 默认只叫醒排它的会话；显式 shared:true 才是跨会话长期命令。
					origin: p.shared ? "shared" : "session",
				};
			} catch (error) {
				return fail(`起后台命令失败：${String(error)}`);
			}
			writeJobs([...readJobs(), job]);
			refresh();
			onChange();
			audit({ kind: "bg-start", id, pid: job.pid, command: command.slice(0, 160), cwd: ctx.cwd });
			return {
				content: [
					{
						type: "text" as const,
						text:
							`后台命令已起：${id}（pid=${job.pid}，cwd=${job.cwd}）\n` +
							`  日志：${job.log}\n` +
							`  超时保底：${new Date(Date.parse(job.startedAt) + timeoutMs).toISOString().slice(11, 16)}Z（${Math.round(timeoutMs / 60_000)} 分钟；到点仍在跑会杀进程组并叫醒）\n` +
							"  结束时会叫醒本会话（rc + 日志路径指针，用 auto_bg tail 看尾部）；现在可以结束这一轮。",
					},
				],
				details: { job },
			};
		},
	});

	return {
		statusSegments() {
			const jobs = readJobs().filter(own);
			return jobs.length ? [`bg${jobs.length}`] : [];
		},
		count: () => readJobs().filter(own).length,
		adoptWaiting,
		refresh,
		dropWaiting,
		prune() {
			// `off` 的会话不收货：索引与现场一律保留（含已结束未报告的），等 on 或下一个会话装载。
			if (!receiving()) return { jobs: 0, dirs: 0 };
			// 先退休 v1 老索引里没有归属字段的条目（不猜归属），再清条目、再清目录：
			// 条目没删的话，目录还会被当成「有人认领」。
			retireLegacyBgJobs();
			// 删掉的死条目在本会话 wake 一次（A3-P1-2；以前只在轮询路径发 bg-lost，启动清理静默丢）。
			// 别的会话的死条目静默回收（`bg-lost foreign:true` 审计，不 wake）：换会话不该被上一会话的尸检打扰。
			const jobs = pruneDeadBgJobs(pidAlive, process.pid, (lost) => {
				deferStartupWake(() => {
					const lines = lost.map((j) => `  ${j.id}（pid=${j.pid}）${j.command.slice(0, 100)}`).join("\n");
					wake({
						text:
							`${notifyTag("auto", "bg-lost")} 后台命令消失：上次会话留下的 ${lost.length} 条后台命令已经没人收货（持有进程已不在）：\n${lines}\n` +
							"看目录里的 out.log 尾部决定重跑还是丢弃。",
						cwd: lost[0]?.cwd,
						kind: "bg",
						dedupeKey: "bg-lost-prune",
					});
				});
			},
				own,
				// 终态留档的归宿：归属会话回来了就收货（rc 与日志路径指针交给它），否则上面的 pruner 带审计回收。
				(received) => {
					for (const job of received) audit({ kind: "bg-received", id: job.id, rc: job.rc ?? null, cwd: job.cwd });
					deferStartupWake(() => {
						const lines = received.map((j) => `  ${j.id}  rc=${j.rc ?? "?"}  ${j.command.slice(0, 100)}\n      日志：${j.log}`).join("\n");
						wake({
							text:
								`${notifyTag("auto", "bg")} 后台命令收货：本会话不在时已经结束的 ${received.length} 条命令：\n${lines}\n` +
								"看 rc/日志决定是否重跑。",
							cwd: received[0]?.cwd,
							kind: "bg",
							dedupeKey: "bg-receive",
						});
					});
				},
			);
			const dirs = pruneDeadBgDirs();
			return { jobs, dirs };
		},
		dispose() {
			disposed = true;
			if (poller) {
				clearInterval(poller);
				poller = undefined;
			}
		},
	};
}
