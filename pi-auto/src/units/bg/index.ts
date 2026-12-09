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

import { audit, pidAlive, shellQuote } from "../../kit/paths.ts";
import { every } from "../../kit/schedule.ts";
import type { WakeMessage } from "../../kit/wake.ts";
import { bgRoot, pruneDeadBgDirs, pruneDeadBgJobs, readJobs, writeJobs } from "./store.ts";
import type { BgJob } from "./store.ts";

export interface BgUnit {
	statusSegments(): string[];
	count(): number;
	/** 有活任务就挂轮询，没有就停掉。 */
	refresh(): void;
	/** 清孤儿：索引里 pid 已死的条目 + 没人认领且超过 1 天的 `bg/<id>/` 目录。 */
	prune(): { jobs: number; dirs: number };
	dispose(): void;
}

export function createBgUnit(
	pi: ExtensionAPI,
	wake: (m: WakeMessage) => void,
	onChange: () => void = () => undefined,
): BgUnit {
	let poller: ReturnType<typeof setInterval> | undefined;

	const refresh = (): void => {
		if (poller) {
			clearInterval(poller);
			poller = undefined;
		}
		if (!readJobs().length) return;
		const pollMs = Number(process.env.PI_AUTO_BG_POLL_MS ?? "");
		const interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 5_000;
		poller = every(interval, () => {
			const jobs = readJobs();
			if (!jobs.length) {
				refresh();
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
					// 命令在写 rc 前被杀（kill -9 / OOM / 宿主退出）：只读 rc 会永远 running ⇒ settle 永远
					// timer-wait、不 armIdle。BgJob 没有 procStart，单靠 pid 只能尽力：pid 复用可能把死命令
					// 误判成活（保守方向：再多等一轮），但已死 pid 一定能判出来。
					if (pidAlive(job.pid)) {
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
					wake({
						text:
							`【pi-auto 后台命令消失】${job.command}\n` +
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
				let tail = "";
				try {
					tail = fs.readFileSync(job.log, "utf8").slice(-800).trim();
				} catch {
					tail = "（日志读不到）";
				}
				wake({
					text:
						`【pi-auto 后台命令结束】${job.command}\n` +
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

	const state = (job: BgJob): string => {
		try {
			return `rc=${fs.readFileSync(job.rcFile, "utf8").trim()}`;
		} catch {
			return "running";
		}
	};

	pi.registerTool({
		name: "auto_bg",
		label: "后台命令（完成即唤醒）",
		description:
			"跑一条长命令（跑批/编译/长测试），**命令真的结束**时叫醒本会话；不等进程数完就结束本轮。" +
			"命令进程与 pi 脱离（pi 退出不影响它），输出写 $PI_CODING_AGENT_DIR/state/auto/bg/<id>/out.log。" +
			"action=run（需 command）| list | tail（需 id）| cancel（id 或 all）。",
		promptSnippet: "后台命令（pi-auto）：auto_bg({command:\"…\"}) 立即返回，命令结束时叫醒本会话",
		promptGuidelines: [
			"等一条长命令（真机批/全量测试/大编译，>5 min）⇒ `auto_bg({command:\"timeout -k 60 9600 bash tools/… \\| tee logs/…\"})`，然后本轮结束，**不要**守着 `sleep`。",
			"命令里必须自带 `timeout -k`（硬规则 14）；被唤醒后先 `auto_bg({action:\"tail\", id})` 看尾巴再决定下一步。",
			"会话被 kill / 进程退出 ⇒ 唤醒丢失（命令照样跑完）；那种场景下次开会话先 `auto_bg({action:\"list\"})` 收货。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["run", "list", "tail", "cancel"], description: "run | list | tail | cancel" },
				command: { type: "string", description: "要跑的命令（bash -c；自带 timeout）" },
				id: { type: "string", description: "tail/cancel 的目标 id（cancel 接受 all）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		// registerTool 的 execute 拿到的是 ExtensionToolContext；标成 ExtensionContext 与契约不兼容（本文件只用 cwd）。
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
			const p = (params ?? {}) as { action?: string; command?: string; id?: string };
			const action = String(p.action ?? "list");
			// 工具结果契约要求 details（AgentToolResult）；失败路径没有结构性数据，给空对象而不是省略字段。
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });

			if (action === "list") {
				const jobs = readJobs();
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
				const hit = jobs.filter((j) => (id === "all" ? true : j.id === id));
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
				job = { id, pid: child.pid ?? -1, command, cwd: ctx.cwd, log, rcFile, startedAt: new Date().toISOString() };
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
							"  结束时会叫醒本会话（rc + 日志尾）；现在可以结束这一轮。",
					},
				],
				details: { job },
			};
		},
	});

	return {
		statusSegments() {
			const jobs = readJobs();
			return jobs.length ? [`bg${jobs.length}`] : [];
		},
		count: () => readJobs().length,
		refresh,
		prune() {
			// 先清条目再清目录：条目没删的话，目录还会被当成「有人认领」。
			// 删掉的死条目在本会话 wake 一次（A3-P1-2；以前只在轮询路径发 bg-lost，启动清理静默丢）。
			const jobs = pruneDeadBgJobs(pidAlive, process.pid, (lost) => {
				const lines = lost.map((j) => `  ${j.id}（pid=${j.pid}）${j.command.slice(0, 100)}`).join("\n");
				wake({
					text:
						`【pi-auto 后台命令消失】上次会话留下的 ${lost.length} 条后台命令已经没人收货（持有进程已不在）：\n${lines}\n` +
						"看目录里的 out.log 决定重跑还是丢弃；开关仍开就接着推进，做完才 `auto_switch({action:\"off\"})`。",
					cwd: lost[0]?.cwd,
					kind: "bg",
					dedupeKey: "bg-lost-prune",
				});
			});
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
