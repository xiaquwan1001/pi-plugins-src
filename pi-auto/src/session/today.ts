/**
 * `auto_today` 工具：今日补充（plan.json 的 today.prompt）＋跨项目二次确认。
 *
 * 语义拆分 step 3 从 `extensions/pi-auto.ts` 原样搬出。二次确认的待确认表是**会话内**状态，
 * 放在 `runtime.pendingToday`（不跨进程、不跨会话实例）。
 */
import {
	audit,
	checkTodayWrite,
	localDate,
	planFile,
	readPlan,
	resolveDir,
	todayHash,
	unretire,
	updatePlan,
} from "../state.ts";
import type { PlanFile } from "../state.ts";
import type { Runtime } from "./runtime.ts";

/** 今日补充跨项目/覆盖写入的二次确认窗口：用同样参数再调一次才生效。 */
const TODAY_CONFIRM_TTL_MS = 10 * 60_000;

export function registerToday(rt: Runtime): void {
	// ---------------------------------------------------------------- 今日补充入口
	rt.pi.registerTool({
		name: "auto_today",
		label: "今日补充（pi-auto）",
		description:
			"写 pi-auto 的今日补充（plan.json 的 today.prompt，当天会随首条消息/邮箱投给会话，跨天自动清空）。" +
			"作用域默认 = 当前会话 cwd（天然隔离）：只影响本项目的会话。" +
			"要写别的项目或广播（all:true）会被拦一次——必须用同样参数再调一次才生效；" +
			"覆盖别人已占用的今日补充也要二次确认。action=show 看当前补充与作用域，action=clear 清空。" +
			"需要每个项目都有自己的一份时用 auto_schedule（schedules 是 per-dir，没有这个限制）。",
		promptSnippet: "今日补充（pi-auto）：auto_today({action:\"set\", text:\"…\"}) 默认只给本项目",
		promptGuidelines: [
			"本项目的当日补充 → `auto_today({action:\"set\", text})`，不用给 dir（默认本会话 cwd）。",
			"跨项目广播/写别的仓会被拦一次并警告：确认确实要这样，再用同样参数调第二次（否则不会生效）。",
			"要多个项目各自的到点任务 → `auto_schedule`（每条带 dir），不要用广播的今日补充代替。",
		],
		parameters: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["set", "show", "clear"], description: "set | show | clear" },
				text: { type: "string", description: "今日补充正文（action=set 必填）" },
				dir: { type: "string", description: "作用域目录（默认本会话 cwd）" },
				all: { type: "boolean", description: "广播给所有 enabled 项目（需二次确认）" },
			},
			required: ["action"],
			additionalProperties: false,
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const p = (params ?? {}) as { action?: string; text?: string; dir?: string; all?: boolean };
			const action = String(p.action ?? "show");
			const file = planFile();
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
			const today = localDate(new Date());

			if (action === "show") {
				const plan = readPlan();
				const t = plan.today;
				const fresh = t.date === today && (t.prompt ?? "") !== "";
				return {
					content: [
						{
							type: "text" as const,
							text: fresh
								? `今日补充（${t.date}）：作用域=${t.dir ? t.dir : "广播：所有 enabled 项目"}\n已投递：${(t.deliveredTo ?? []).join(", ") || "还没有"}\n正文：${t.prompt}`
								: `今天（${today}）还没有今日补充。plan.json：${file}`,
						},
					],
					details: { file, today: t },
				};
			}

			// 作用域：all ⇒ 广播（""）；显式 dir ⇒ 那个目录；默认 = 本会话 cwd
			const scope = p.all ? "" : resolveDir(String(p.dir ?? "") || ctx.cwd);

			if (action === "clear") {
				const plan = readPlan();
				const check = checkTodayWrite(plan, scope, ctx.cwd, "", today);
				if (check.needsConfirm) {
					const key = `clear\u0000${scope}`;
					const until = rt.pendingToday.get(key) ?? 0;
					if (until < Date.now()) {
						rt.pendingToday.set(key, Date.now() + TODAY_CONFIRM_TTL_MS);
						audit({ kind: "today-guard", action: "clear", reason: check.reason, scope, cwd: ctx.cwd });
						return fail(
							`已拦截清空：${check.reason}。\n确认要清空就用同样参数再调一次（10 分钟内有效）。`,
						);
					}
					rt.pendingToday.delete(key);
				}
				try {
					updatePlan((draft) => {
						draft.today = { date: "", dir: "", prompt: "", hash: "", deliveredTo: [] };
					});
				} catch (error) {
					return fail(`写 plan.json 失败：${String(error)}`);
				}
				audit({ kind: "today-clear", scope, cwd: ctx.cwd });
				return { content: [{ type: "text" as const, text: "今日补充已清空（今天不会再投递）" }], details: { file } };
			}

			if (action !== "set") return fail(`未知 action：${action}（set | show | clear）`);
			const text = String(p.text ?? "").trim();
			if (!text) return fail("set 需要 text：今天的补充正文");

			const plan = readPlan();
			const check = checkTodayWrite(plan, scope, ctx.cwd, text, today);
			if (check.needsConfirm) {
				const key = `${scope}\u0000${text}`;
				const until = rt.pendingToday.get(key) ?? 0;
				if (until < Date.now()) {
					rt.pendingToday.set(key, Date.now() + TODAY_CONFIRM_TTL_MS);
					audit({ kind: "today-guard", action: "set", reason: check.reason, scope, cwd: ctx.cwd });
					return fail(
						`已拦截写入：${check.reason}。\n` +
							`本会话 cwd=${ctx.cwd}，默认只能写本项目的今日补充。\n` +
							`确实要这样，就用**完全相同的参数**再调一次 auto_today（10 分钟内有效，第二次直接生效）。`,
					);
				}
				rt.pendingToday.delete(key);
			}

			const hash = todayHash(text, scope);
			let planAfter: PlanFile;
			try {
				planAfter = updatePlan((draft) => {
					draft.today = { date: today, dir: scope, prompt: text, hash, deliveredTo: [] };
				});
			} catch (error) {
				return fail(`写 plan.json 失败：${String(error)}`);
			}
			// 与 CLI 同义：新的补充 = 重新授权，清掉作用域内 enabled 项目当天的 retired
			for (const proj of planAfter.projects) {
				const dir = proj.dir ? resolveDir(proj.dir) : "";
				if (!dir || !proj.enabled) continue;
				if (proj.until && proj.until < today) continue;
				if (scope === "" || dir === scope) unretire(dir);
			}
			audit({ kind: "today-set", scope, len: text.length, confirmed: Boolean(check.needsConfirm), cwd: ctx.cwd });
			return {
				content: [
					{
						type: "text" as const,
						text:
							`今日补充已设置（${today}，明天自动清空）\n` +
							`  作用域：${scope ? scope : "广播：所有 enabled 项目"}\n` +
							`  hash：${hash}\n  正文：${text.length > 200 ? `${text.slice(0, 200)}…` : text}\n` +
							`  plan.json：${file}（daemon 下一 tick 投给作用域内的会话）`,
					},
				],
				details: { file, today: planAfter.today },
			};
		},
	});
}
