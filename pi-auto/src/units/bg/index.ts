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

import { audit, pidAlive, procStartTime, shellQuote } from "../../kit/paths.ts";
import { notifyTag } from "pi-plugin-kit";
import { parseAfter } from "../../kit/duration.ts";
import { every } from "../../kit/schedule.ts";
import type { WakeMessage } from "../../kit/wake.ts";
import type { WaitScope } from "../../kit/state.ts";
import {
	bgDeadlineAt,
	bgRoot,
	bgTimeoutMs,
	claimLegacyBgJobs,
	DEFAULT_BG_TIMEOUT_MS,
	LEGACY_BG_SESSION_ID,
	isOwnJob,
	pruneDeadBgDirs,
	pruneDeadBgJobs,
	readJobs,
	writeJobs,
} from "./store.ts";
import type { StoredBgJob } from "./store.ts";

/** 命令条目在内部按盘上形状走（v1 老索引可能没有归属字段）。 */
type BgJob = StoredBgJob;

function sessionIdOf(ctx: ExtensionToolContext): string {
	try {
		return ctx.sessionManager?.getSessionId?.() ?? "unknown";
	} catch {
		return "unknown";
	}
}

/** 超时保底：先 SIGTERM 整个进程组，宽限 10s 仍在就 SIGKILL（不宽限会漏掉挡住 TERM 的批）。 */
const BG_KILL_GRACE_MS = 10_000;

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

	/** v1 老条目认不出归属 ⇒ 休眠：不 wake、不写 `settledAt`、不删；也不值得为它挂轮询（回收归 pruner）。 */
	const dormantLegacy = (job: BgJob): boolean => job.sessionId === LEGACY_BG_SESSION_ID && job.origin !== "shared";

	/** 别人的命令到了终态：结单留档（`settledAt`/`rc`），**不叫醒**本会话。 */
	const settleForeign = (job: BgJob, patch: { rc?: string } = {}): BgJob => ({
		...job,
		...patch,
		settledAt: new Date().toISOString(),
	});

	/** 收养：别的会话的非共享条目改写成本会话（收工/换会话后交棒与 fork 是同一段对话）。 */
	const adoptWaiting = (by: string): number => {
		const sessionId = selfScope().sessionId;
		const all = readJobs();
		const targets = all.filter((j) => j.origin !== "shared" && j.sessionId && j.sessionId !== sessionId);
		if (!targets.length) return 0;
		const ids = new Set(targets.map((j) => j.id));
		writeJobs(all.map((j) => (ids.has(j.id) ? { ...j, sessionId } : j)));
		audit({ kind: "bg-adopted", by, ids: [...ids], sessionId });
		refresh();
		return ids.size;
	};

	const refresh = (): void => {
		if (poller) {
			clearInterval(poller);
			poller = undefined;
		}
		// off = 本会话不再被任何等待件叫醒：不挂轮询（条目/现场留在盘上，等 on 或下一个会话）。
		if (!receiving()) return;
		// 结单留档的（别的会话的终态）与休眠的老条目都不需要再轮询；只有还在跑的才值得挂钟。
		if (!readJobs().some((job) => !job.settledAt && !dormantLegacy(job))) return;
		const pollMs = Number(process.env.PI_AUTO_BG_POLL_MS ?? "");
		const interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 5_000;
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
			if (!jobs.some((job) => !job.settledAt && !dormantLegacy(job))) {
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
				// 休眠的 v1 老条目：不 wake、不写 settledAt、不删（回收归 pruner：进程死时按 pid 判废）。
				if (dormantLegacy(job)) {
					keep.push(job);
					continue;
				}
				let rc: string | undefined;
				try {
					rc = fs.readFileSync(job.rcFile, "utf8").trim();
				} catch {
					rc = undefined;
				}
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
						let tail = "";
						try {
							tail = fs.readFileSync(job.log, "utf8").slice(-800).trim();
						} catch {
							tail = "（日志读不到）";
						}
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
								`${notifyTag("auto", "bg-timeout")} 后台命令超时：${job.command}\n` +
								`  超过 ${Math.round(timeoutMs / 60_000)} 分钟仍未结束（pid=${job.pid}，已发 SIGTERM，10s 后仍在则 SIGKILL）。日志：${job.log}\n` +
								(tail ? `  日志尾：\n${tail}\n` : "") +
								"按「超时结单」处理：看日志判断是卡住还是本来就慢；下次给命令自带 `timeout -k`，或用 `auto_bg({timeout:\"12h\"})` 放大本条的保底。开关仍开就接着推进，做完才 `auto_switch({action:\"off\"})`。",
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
					let tail = "";
					try {
						tail = fs.readFileSync(job.log, "utf8").slice(-800).trim();
					} catch {
						tail = "（日志读不到）";
					}
					wake({
						text:
							`${notifyTag("auto", "bg-lost")} 后台命令消失：${job.command}\n` +
							`  没有落 rc（pid=${job.pid} 已不在），命令可能被 kill 或随宿主退出。日志：${job.log}\n` +
							(tail ? `  日志尾：\n${tail}\n` : "") +
							"按「命令已消失」结单：看日志决定重跑还是继续。开关仍开就接着推进；做完才 `auto_switch({action:\"off\"})`。",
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
				let tail = "";
				try {
					tail = fs.readFileSync(job.log, "utf8").slice(-800).trim();
				} catch {
					tail = "（日志读不到）";
				}
				wake({
					text:
						`${notifyTag("auto", "bg-done")} 后台命令结束：${job.command}\n` +
						`  rc=${rc}  日志：${job.log}\n` +
						(tail ? `  日志尾：\n${tail}\n` : "") +
						"开关仍开就接着收这单（读数/收口/提交）；做完才 `auto_switch({action:\"off\"})`。",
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
		const jobs = readJobs().filter((job) => own(job) && !job.settledAt && !dormantLegacy(job)).length;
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
			"跑一条长命令（跑批/编译/长测试），**命令真的结束**时叫醒本会话；不等进程数完就结束本轮。" +
			"命令进程与 pi 脱离（pi 退出不影响它），输出写 $PI_CODING_AGENT_DIR/state/auto/bg/<id>/out.log。" +
			"**超时保底**：每条命令有超时线（缺省 6h；run 时传 timeout:\"12h\" 或设 PI_AUTO_BG_TIMEOUT_MS），到点仍未结束就 SIGTERM/SIGKILL 进程组并按「超时结单」叫醒 —— 写漏 timeout 的命令不会把会话永久挂住。" +
			"action=run（需 command，可带 timeout）| list | tail（需 id）| cancel（id 或 all）。",
		promptSnippet: "后台命令（pi-auto）：auto_bg({command:\"…\"}) 立即返回，命令结束时叫醒本会话",
		promptGuidelines: [
			"等一条长命令（真机批/全量测试/大编译，>5 min）⇒ `auto_bg({command:\"timeout -k 60 9600 bash tools/… \\| tee logs/…\"})`，然后本轮结束，**不要**守着 `sleep`。",
			"命令里自带 `timeout -k`（给命令自己一条先 TERM 后 KILL 的硬上限）；被唤醒后先 `auto_bg({action:\"tail\", id})` 看尾巴再决定下一步。",
			`超时保底：缺省 ${DEFAULT_BG_TIMEOUT_MS / 3_600_000} h（\`PI_AUTO_BG_TIMEOUT_MS\` 可改）；真会跑更久的批用 \`auto_bg({command:…, timeout:\"12h\"})\` 放大——保底到点会 SIGTERM/SIGKILL 进程组并按「超时结单」叫醒，不是无限等。`,
			"会话被 kill / 进程退出 ⇒ 唤醒丢失（命令照样跑完）；那种场景下次开会话先 `auto_bg({action:\"list\"})` 收货。",
		],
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
					sessionId: sessionIdOf(ctx),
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
							"  结束时会叫醒本会话（rc + 日志尾）；现在可以结束这一轮。",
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
			// 先迁移 v1 老索引（无归属字段 ⇒ 按时间窗认领/休眠），再清条目、再清目录：
			// 条目没删的话，目录还会被当成「有人认领」。
			claimLegacyBgJobs(selfScope());
			// 删掉的死条目在本会话 wake 一次（A3-P1-2；以前只在轮询路径发 bg-lost，启动清理静默丢）。
			// 别的会话的死条目静默回收（`bg-lost foreign:true` 审计，不 wake）：换会话不该被上一会话的尸检打扰。
			const jobs = pruneDeadBgJobs(pidAlive, process.pid, (lost) => {
				const lines = lost.map((j) => `  ${j.id}（pid=${j.pid}）${j.command.slice(0, 100)}`).join("\n");
				wake({
					text:
						`${notifyTag("auto", "bg-lost")} 后台命令消失：上次会话留下的 ${lost.length} 条后台命令已经没人收货（持有进程已不在）：\n${lines}\n` +
						"看目录里的 out.log 决定重跑还是丢弃；开关仍开就接着推进，做完才 `auto_switch({action:\"off\"})`。",
					cwd: lost[0]?.cwd,
					kind: "bg",
					dedupeKey: "bg-lost-prune",
				});
			},
				own,
				// 终态留档的归宿：归属会话回来了就收货（rc 与日志尾交给它），否则上面的 pruner 带审计回收。
				(received) => {
					const lines = received.map((j) => `  ${j.id}  rc=${j.rc ?? "?"}  ${j.command.slice(0, 100)}\n      日志：${j.log}`).join("\n");
					wake({
						text:
							`${notifyTag("auto", "bg")} 后台命令收货：本会话不在时已经结束的 ${received.length} 条命令：\n${lines}\n` +
							"看 rc/日志决定是否重跑；开关仍开就接着推进，做完才 `auto_switch({action:\"off\"})`。",
						cwd: received[0]?.cwd,
						kind: "bg",
						dedupeKey: "bg-receive",
					});
					for (const job of received) audit({ kind: "bg-received", id: job.id, rc: job.rc ?? null, cwd: job.cwd });
				},
			);
			const dirs = pruneDeadBgDirs();
			return { jobs, dirs };
		},
		dispose() {
			if (poller) {
				clearInterval(poller);
				poller = undefined;
			}
		},
	};
}
