/**
 * `auto_timer` 工具 + `/timer` 命令 + 到点句柄（磁盘列表是权威，内存只挂「到点唤醒」句柄）。
 *
 * 场景（2026-12-05 事故）：一轮里 110 分钟是 `bash sleep 1500`（轮内阻塞等待），一次 abort 就白等。
 * 改成「预约一个到点唤醒」：调完直接结束本轮，到点由 waker 把会话叫起来 —— 等待期间不烧 token、可 list/cancel。
 */
import crypto from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { parseAfter } from "../../kit/duration.ts";
import { audit, formatLocal } from "../../kit/paths.ts";
import { notifyTag } from "pi-plugin-kit";
import { once } from "../../kit/schedule.ts";
import type { WakeMessage } from "../../kit/wake.ts";
import { MAX_TIMER_MS, pruneDeadTimerFiles, readTimers, supersedePendingTimers, writeTimers } from "./store.ts";
import type { TimerEntry } from "./store.ts";

export interface TimerUnit {
	/** 底栏段：`tm2@15:06`；没有等待件就是空数组。 */
	statusSegments(): string[];
	count(): number;
	nextDue(): number | null;
	/** 撤掉这个 cwd 的待响计时器（`auto_switch off` 清场）。 */
	dropWaiting(cwd: string): number;
	/** 以磁盘为准对齐句柄（session_start / `/reload` 后调用）。 */
	reconcile(): void;
	/** 恢复磁盘计时器前的清理：删掉死进程的残留件。 */
	prune(): number;
	dispose(event: { reason?: string }): void;
}

function timerText(entry: TimerEntry): string {
	const at = formatLocal(new Date(entry.dueAt));
	const lateMin = Math.max(0, Math.round((Date.now() - entry.dueAt) / 60_000));
	return (
		`${notifyTag("auto", "timer")} 计时器到点（${at}）${lateMin >= 2 ? `，迟到 ${lateMin} 分钟` : ""}：${entry.note}\n` +
		"先核实状态：这单若已完成，只回一句确认 + `auto_timer cancel all` + `auto_switch off`，别重做一遍。" +
		"开关仍开且活没完就接着推进；等的东西还没好就再 `auto_timer` 排下一次（默认会替换掉本 cwd 的旧计时器）。"
	);
}

export function createTimerUnit(
	pi: ExtensionAPI,
	wake: (m: WakeMessage) => void,
	onChange: () => void = () => undefined,
): TimerUnit {
	const handles = new Map<string, ReturnType<typeof setTimeout>>();

	const fire = (entry: TimerEntry): void => {
		handles.delete(entry.id);
		writeTimers(readTimers().filter((t) => t.id !== entry.id));
		onChange();
		wake({
			text: timerText(entry),
			cwd: entry.cwd,
			kind: "timer",
			// 同一 cwd 的计时器唤醒只该有一次：合并窗口里的旧件由 waker 就地替换。
			dedupeKey: `timer:${entry.cwd ?? ""}`,
		});
		audit({
			kind: "timer-fired",
			id: entry.id,
			dueAt: formatLocal(new Date(entry.dueAt)),
			note: entry.note.slice(0, 120),
			cwd: entry.cwd,
			lateMin: Math.max(0, Math.round((Date.now() - entry.dueAt) / 60_000)),
		});
	};

	const arm = (entry: TimerEntry): void => {
		const prev = handles.get(entry.id);
		if (prev) clearTimeout(prev);
		const handle = once(Math.max(0, entry.dueAt - Date.now()), () => fire(entry));
		handles.set(entry.id, handle);
		onChange();
	};

	/** 以磁盘为准对齐句柄：删掉消失的、补上新增的、到点的立即触发。 */
	const reconcile = (): void => {
		const disk = readTimers();
		const ids = new Set(disk.map((t) => t.id));
		for (const [id, h] of [...handles]) {
			if (ids.has(id)) continue;
			clearTimeout(h);
			handles.delete(id);
		}
		for (const t of disk) {
			if (handles.has(t.id)) continue;
			if (t.dueAt <= Date.now()) fire(t);
			else arm(t);
		}
		onChange();
	};

	const dropWaiting = (cwd: string): number => {
		const before = readTimers();
		// 只撤这个 cwd 的：没有 cwd 的条目（TUI `/timer` 排的，不绑定工作目录）属于会话本身，收工不能连带撤掉。
		const keep = before.filter((t) => t.cwd !== cwd);
		if (keep.length === before.length) return 0;
		for (const t of before) {
			if (keep.includes(t)) continue;
			const h = handles.get(t.id);
			if (h) clearTimeout(h);
			handles.delete(t.id);
		}
		writeTimers(keep);
		onChange();
		return before.length - keep.length;
	};

	const unit: TimerUnit = {
		statusSegments() {
			const list = readTimers();
			if (!list.length) return [];
			const next = Math.min(...list.map((t) => t.dueAt));
			return [`tm${list.length}@${formatLocal(new Date(next)).slice(11)}`];
		},
		count: () => readTimers().length,
		nextDue() {
			const list = readTimers();
			return list.length ? Math.min(...list.map((t) => t.dueAt)) : null;
		},
		dropWaiting,
		reconcile,
		prune: () => pruneDeadTimerFiles(),
		dispose(event) {
			for (const h of handles.values()) clearTimeout(h);
			handles.clear();
			// 进程真退出（quit）才丢计时器；`/reload`、`/new`、交棒都是同一进程换实例，留着给新实例重新 arm。
			if (event.reason === "quit") writeTimers([]);
		},
	};

	// ---------------------------------------------------------------- 工具
	pi.registerTool({
		name: "auto_timer",
		label: "会话内计时器",
		description:
			"给自己排一个到点唤醒（不阻塞、不烧 token）：调完就结束这一轮，到点把会话叫起来。" +
			"等几分钟到几小时都用它，代替 `bash sleep 600`（那个会把整轮堵死、被 abort 就白等）。" +
			"只吃相对时长（25m/90s/2h/150min）；跨进程/跨天用 systemd timer + `mailbox-send`（见 README）。" +
			"action=set（需 after）| list | cancel（id 或 all）。用户侧等价入口：TUI `/timer 25m 备注`。",
		promptSnippet: "会话内计时器（pi-auto）：auto_timer({after:\"25m\", note:\"继续看批\"})，然后直接结束这一轮",
		promptGuidelines: [
			"等批次/CI/外部作业几分钟以上 ⇒ `auto_timer({after:\"25m\", note:\"要接着看什么\"})` 然后本轮结束，**不要** `bash sleep 1500`。",
			"到点被叫起来后：先看读数再决定继续等还是收口；要再等就再排一次。",
			"等的是「命令真的结束」⇒ 用 `auto_bg`（按完成叫醒），不要拿固定时长去赌。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["set", "list", "cancel"], description: "set | list | cancel" },
				after: { type: "string", description: "多久之后：25m / 90s / 2h / 150min（最长 7 天）" },
				note: { type: "string", description: "到点时给自己看的一句话：该干什么/该看什么" },
				id: { type: "string", description: "cancel 的目标 id（或 all）" },
				stack: { type: "boolean", description: "允许与本 cwd 已有计时器并存（默认 false = 新点替换旧点）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; after?: string; note?: string; id?: string; stack?: boolean };
			const action = String(p.action ?? "list");
			// 工具结果契约要求 details（AgentToolResult）；失败路径没有结构性数据，给空对象而不是省略字段。
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });
			const describe = (t: TimerEntry) =>
				`  ${t.id}  ${formatLocal(new Date(t.dueAt))}${t.dueAt <= Date.now() ? "（已到点，下一轮会叫）" : ""}\n      ${t.note.replace(/\s+/g, " ").slice(0, 160)}`;

			if (action === "list") {
				const list = readTimers();
				return {
					content: [
						{
							type: "text" as const,
							text: list.length
								? `本会话计时器（${list.length} 个）：\n${list.map(describe).join("\n")}`
								: "本会话没有计时器（auto_timer({action:\"set\", after:\"25m\"}) 排一个）",
						},
					],
					details: { timers: list },
				};
			}

			if (action === "cancel") {
				const id = String(p.id ?? "").trim();
				if (!id) return fail('cancel 需要 id（用 action="list" 查），或 id="all"');
				const before = readTimers();
				const after = id === "all" ? [] : before.filter((t) => t.id !== id);
				for (const t of before) {
					if (id === "all" || t.id === id) {
						const h = handles.get(t.id);
						if (h) clearTimeout(h);
						handles.delete(t.id);
					}
				}
				writeTimers(after);
				onChange();
				audit({ kind: "timer-cancel", id, removed: before.length - after.length, cwd: ctx.cwd });
				if (before.length === after.length) return fail(`没有这个计时器：${id}`);
				return { content: [{ type: "text" as const, text: `已取消 ${before.length - after.length} 个计时器（${id}）` }], details: { id } };
			}

			if (action !== "set") return fail(`未知 action：${action}（set | list | cancel）`);
			const raw = String(p.after ?? p.note ?? "").trim();
			if (!String(p.after ?? "").trim()) return fail('set 需要 after：多久之后叫醒（例：25m / 90s / 2h）');
			let due: Date;
			try {
				due = parseAfter(raw);
			} catch (error) {
				return fail(String((error as Error).message ?? error));
			}
			if (due.getTime() - Date.now() > MAX_TIMER_MS) {
				return fail(`计时器最长 ${MAX_TIMER_MS / 86_400_000} 天；跨天开工请用 systemd timer + mailbox-send（见 README）`);
			}
			const entry: TimerEntry = {
				id: `tm-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
				dueAt: due.getTime(),
				note: String(p.note ?? "接着推进手头这单").trim() || "接着推进手头这单",
				createdAt: new Date().toISOString(),
				source: "agent",
				cwd: ctx.cwd,
			};
			const pending = readTimers();
			const sup = p.stack ? { list: [...pending, entry], replaced: [] as TimerEntry[] } : supersedePendingTimers(pending, entry);
			for (const t of sup.replaced) {
				const h = handles.get(t.id);
				if (h) clearTimeout(h);
				handles.delete(t.id);
			}
			writeTimers(sup.list);
			arm(entry);
			if (sup.replaced.length) {
				audit({ kind: "timer-superseded", by: entry.id, ids: sup.replaced.map((t) => t.id), cwd: ctx.cwd });
			}
			audit({ kind: "timer-set", id: entry.id, dueAt: formatLocal(due), note: entry.note.slice(0, 120), source: "agent", cwd: ctx.cwd });
			return {
				content: [
					{
						type: "text" as const,
						text:
							`计时器已排：${entry.id} → ${formatLocal(due)}（约 ${Math.round((due.getTime() - Date.now()) / 60_000)} 分钟）\n` +
							(sup.replaced.length
								? `  已替换本 cwd 之前排的 ${sup.replaced.length} 个计时器（${sup.replaced.map((t) => formatLocal(new Date(t.dueAt))).join("、")}）——同一单只留一次唤醒，要并存用 stack:true。\n`
								: "") +
							`  到点会叫醒本会话：${entry.note}\n` +
							"  现在可以直接结束这一轮（不要再 `bash sleep`）；开关仍开就 auto_switch 不管它。",
					},
				],
				details: { timer: entry, replaced: sup.replaced },
			};
		},
	});

	// ---------------------------------------------------------------- `/timer`
	pi.registerCommand("timer", {
		description: "会话内计时器（不做 loop）：/timer 25m 看批进度 | /timer list | /timer cancel <id|all>",
		handler: async (args: string, ctx: ExtensionContext) => {
			const raw = String(args ?? "").trim();
			const parts = raw.split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "").toLowerCase();
			if (!raw || sub === "list" || sub === "ls") {
				const list = readTimers();
				ctx.ui?.notify?.(
					list.length
						? `本会话计时器（${list.length} 个）：\n${list.map((t) => `${t.id}  ${formatLocal(new Date(t.dueAt))}  ${t.note}`).join("\n")}`
						: "本会话没有计时器（/timer 25m 备注）",
					"info",
				);
				return;
			}
			if (sub === "cancel" || sub === "rm") {
				const id = parts[1] ?? "all";
				const before = readTimers();
				const after = id === "all" ? [] : before.filter((t) => t.id !== id);
				writeTimers(after);
				reconcile();
				audit({ kind: "timer-cancel", id, source: "tui", removed: before.length - after.length, cwd: ctx.cwd });
				ctx.ui?.notify?.(`已取消 ${before.length - after.length} 条计时器（${id}）`, "info");
				return;
			}
			let due: Date;
			try {
				due = parseAfter(sub);
			} catch {
				ctx.ui?.notify?.("用法：/timer 25m 备注 | /timer list | /timer cancel <id|all>", "error");
				return;
			}
			if (due.getTime() - Date.now() > MAX_TIMER_MS) {
				ctx.ui?.notify?.("上限 7 天；跟进程走的计时器不适合跨天（跨天用 systemd timer + mailbox-send）", "error");
				return;
			}
			const entry: TimerEntry = {
				id: `tm-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
				dueAt: due.getTime(),
				note: parts.slice(1).join(" ") || "（TUI 计时器）",
				createdAt: new Date().toISOString(),
				source: "tui",
			};
			writeTimers([...readTimers(), entry]);
			reconcile();
			audit({ kind: "timer-set", id: entry.id, dueAt: formatLocal(due), note: entry.note.slice(0, 120), source: "tui", cwd: ctx.cwd });
			ctx.ui?.notify?.(`计时器已排：${formatLocal(due)}（${entry.id}）${entry.note}\n到点会叫醒本会话。`, "info");
		},
	});

	return unit;
}
