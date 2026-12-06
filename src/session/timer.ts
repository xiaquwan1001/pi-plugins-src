/**
 * `auto_timer` 工具 + `/timer` 命令：会话内计时器（磁盘列表是权威，内存只挂「到点提醒」句柄）。
 *
 * 语义拆分 step 3 从 `extensions/pi-auto.ts` 原样搬出：`/timer`、`pi-auto timer` 只丢请求文件，
 * 权威列表由 runtime 的 `reconcileTimers`/`drainTimerRequests` 统一维护。
 */
import crypto from "node:crypto";
import {
	MAX_TIMER_MS,
	audit,
	formatLocal,
	parseAfter,
	readTimers,
	supersedePendingTimers,
	writeTimers,
} from "../state.ts";
import type { TimerEntry } from "../state.ts";
import type { Runtime } from "./runtime.ts";

export function registerTimer(rt: Runtime): void {
	// ---------------------------------------------------------------- 计时器入口
	rt.pi.registerTool({
		name: "auto_timer",
		label: "会话内计时器",
		description:
			"给自己排一个到点唤醒（不阻塞、不烧 token）：调完就结束这一轮，到点 pi-mailbox 把会话叫起来。" +
			"等几分钟到几小时都用它，代替 `bash sleep 600`（那个会把整轮堵死、被 abort 就白等）。" +
			"只吃相对时长（25m/90s/2h/150min）；跨进程/明天到点开工用 auto_schedule。" +
			"action=set（需 after）| list | cancel（id 或 all）。用户侧等价入口：TUI `/timer 25m 备注`、CLI `pi-auto timer set 25m [-C 目录]`。",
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
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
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
						const h = rt.timerHandles.get(t.id);
						if (h) clearTimeout(h);
						rt.timerHandles.delete(t.id);
					}
				}
				writeTimers(after);
				rt.paintStatus(ctx);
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
				return fail(`计时器最长 ${MAX_TIMER_MS / 86_400_000} 天；跨天开工请用 auto_schedule（mode:\"once\", when:\"明天 07:40\"）`);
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
				const h = rt.timerHandles.get(t.id);
				if (h) clearTimeout(h);
				rt.timerHandles.delete(t.id);
			}
			writeTimers(sup.list);
			rt.armTimer(entry);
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
							`  到点会以 pi-mailbox 消息叫醒：${entry.note}\n` +
							"  现在可以直接结束这一轮（不要再 `bash sleep`）；开关仍开就 auto_switch 不管它。到点后 20 分钟内没被投递就当过期扣下。",
					},
				],
				details: { timer: entry, replaced: sup.replaced },
			};
		},
	});

	rt.pi.registerCommand("timer", {
		description: "会话内计时器（不做 loop）：/timer 25m 看批进度 | /timer list | /timer cancel <id|all>",
		handler: async (args, ctx) => {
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
				rt.reconcileTimers();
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
				ctx.ui?.notify?.("上限 7 天；跟进程走的计时器不适合跨天，跨天开工请用 auto_schedule / pi-auto schedule", "error");
				return;
			}
			rt.touch(ctx);
			const entry: TimerEntry = {
				id: `tm-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
				dueAt: due.getTime(),
				note: parts.slice(1).join(" ") || "（TUI 计时器）",
				createdAt: new Date().toISOString(),
				source: "tui",
			};
			writeTimers([...readTimers(), entry]);
			rt.reconcileTimers();
			audit({ kind: "timer-set", id: entry.id, dueAt: formatLocal(due), note: entry.note.slice(0, 120), source: "tui", cwd: ctx.cwd });
			ctx.ui?.notify?.(`计时器已排：${formatLocal(due)}（${entry.id}）${entry.note}\n到点会经 pi-mailbox 叫醒本会话。`, "info");
		},
	});
}
