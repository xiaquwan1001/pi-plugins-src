/**
 * `auto_schedule` 工具：给 pi-auto 预约到点自动开工（直接写 plan.json 的 schedules）。
 *
 * 语义拆分 step 3 从 `extensions/pi-auto.ts` 原样搬出，判据与文案不变。
 */
import fs from "node:fs";
import {
	audit,
	describeSchedule,
	localIso,
	newScheduleId,
	parseWhen,
	planFile,
	readPlan,
	resolveDir,
	scheduleSlackMin,
	updatePlan,
} from "../state.ts";
import type {
	Schedule,
	ScheduleMode,
	WhenResult,
} from "../state.ts";
import type { Runtime } from "./runtime.ts";

export function registerSchedule(rt: Runtime): void {
	// ---------------------------------------------------------------- 预约入口
	rt.pi.registerTool({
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
				const late = when.at.getTime() <= now.getTime() ? `（时点已过，下一 tick 会触发；迟到超过 ${scheduleSlackMin()} 分钟就只记「错过」不跑）` : "";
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
							if (!want) return { ...s, enabled: false };
							// 重新打开：清掉「错过」，并把已过去的一次性条目重新起算（否则一开就又错过）
							const armed =
								(s.mode ?? "once") === "once" && (s.atEpoch ?? 0) * 1000 <= Date.now()
									? { at: localIso(new Date()), atEpoch: Math.floor(Date.now() / 1000), firedAt: null, lastFiredDay: null }
									: {};
							return { ...s, ...armed, enabled: true, missedAt: null };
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
}
