/**
 * 条件触发提醒的统一判据层（纯函数：不读文件、不写审计、不发消息、不认识 pi / 不认识 unit）。
 *
 * 统一的是「条件求值 → 命中」这个形状，**不是驱动器**。两类提醒的条件来源与可求值时机不同，
 * driver 必须分开 —— 这是抽这一层时唯一的硬约束：
 *
 *   night    clock   时钟条件（自持，不依赖任何外部读数）
 *   handoff  settle  上下文阈值（只有 settle 事件里拿得到 `ctx`，定时轮询无读数可读）
 *
 * 调用方只做三件事：凑齐 `ReminderInput` → 调对应的 `evaluateNight` / `evaluateHandoff` → 按 `hit.hint` 选通道：
 *   `notify`  只提示，不注入消息、不起新一轮（手开会话时用）
 *   `wake`    注入本会话（走 `kit/wake.ts` 的 waker）
 *
 * 这里**没有**注册表：此前的「提醒数组 + 按 driver 过滤求值」只是给两类提醒做了一次过滤 —— 两个 driver
 * 调用点各自直接调自己的求值函数即可。注册表没有第三个消费方，留着只会让「新增提醒」看起来像一条不用改
 * 代码的路径（实际仍要写 driver 与通道选择）。现在 `evaluateNight` / `evaluateHandoff` 就是全部入口。
 *
 * 不在这里的：交接的 `auto` 分支（拼 brief + 派 `/handoff-new`）。它本质是「换会话」而不是「提醒」，
 * 且要求 beforeSettle 排 → afterSettled 派的两阶段状态，留在 `units/session/settle.ts`。
 */
import { formatLocal, localDate } from "pi-auto-core";
import { notifyTag } from "pi-plugin-kit";
import {
	HANDOFF_COOLDOWN_MS,
	HANDOFF_DEFAULT_AT,
	handoffCoolingDown,
	handoffMode,
	handoffNudgeText,
	handoffNotifyText,
	handoffThresholds,
} from "./handoff-policy.ts";
import type { HandoffMode } from "./handoff-policy.ts";

export type ReminderId = "night" | "handoff";

/** 一次求值需要的事实。缺什么就给 null/default —— 判据不猜。 */
export interface ReminderInput {
	now: Date;
	/** 本会话开关：关着时夜间提醒不响、交接只 notify 不注入。 */
	keepAlive: boolean;
	cwd: string;
	/** 上下文百分比；null = 拿不到读数（不猜，一律不命中）。 */
	percent: number | null;
	/** 交接模式：`off` 时 handoff 提醒整体不参与。 */
	handoffMode: HandoffMode;
	/** 主阈值（`handoffThreshold()` 的同值；无 `handoffThresholds` 时按它单档求值）。 */
	handoffThreshold: number;
	/** 阈值档位（默认 `[35, 45, 60]`；`PI_AUTO_HANDOFF_AT` 时是单元素自定义阈值）。 */
	handoffThresholds: number[];
	/** 已提醒过的阈值集合（持久化在 `AutoState.handoffFired`；同一会话每个阈值只提醒一次）。 */
	handoffFired: number[];
	/** 交接线状态（`AutoState` 字段，driver 负责读 + 用 `patch` 回写）。 */
	handoffStage: number;
	handoffReminders: number;
	lastHandoffAt: string | null;
	handoffCooldownMs: number;
	/** 夜间提醒：driver 记的「已响过的日期键」（内存，不落盘）。 */
	nightDayKey: string | null;
}

/** 回写 `AutoState` 的补丁（夜间提醒不落盘，所以只有交接线用）。 */
export interface ReminderPatch {
	handoffStage?: number;
	handoffReminders?: number;
	handoffFired?: number[];
	lastHandoffAt?: string | null;
}

export interface ReminderAudit {
	kind: string;
	detail?: Record<string, string | number | boolean | null>;
}

export interface ReminderHit {
	id: ReminderId;
	/** 注入/提示正文。 */
	text: string;
	/** 通道：notify = 只提示；wake = 注入本会话。 */
	hint: "notify" | "wake";
	/** 同一 key 的待投递消息就地替换（wake 通道用）。 */
	dedupeKey?: string;
	/** 审计口径（stage / percent / threshold 之类）。 */
	detail?: Record<string, string | number | boolean | null>;
}

/** 求值结果：`hit` 才会响；只有 `patch` 也要回写（交接线掉回阈值以下 ⇒ 重新武装）。 */
export interface ReminderOutcome {
	patch?: ReminderPatch;
	hit?: ReminderHit;
	/** 需要落审计的事件（policy 只声明，写盘归 driver）。 */
	audit?: ReminderAudit;
}

/** 补默认值：driver 只写自己知道的那几个字段。 */
export function reminderInput(patch: Partial<ReminderInput> & { now: Date }): ReminderInput {
	const thresholds =
		patch.handoffThresholds ??
		(patch.handoffThreshold !== undefined ? [patch.handoffThreshold] : handoffThresholds());
	return {
		keepAlive: false,
		cwd: "",
		percent: null,
		handoffMode: handoffMode(),
		handoffThreshold: patch.handoffThreshold ?? thresholds[0] ?? HANDOFF_DEFAULT_AT,
		handoffThresholds: thresholds,
		handoffFired: [],
		handoffStage: 0,
		handoffReminders: 0,
		lastHandoffAt: null,
		handoffCooldownMs: HANDOFF_COOLDOWN_MS,
		nightDayKey: null,
		...patch,
	};
}

// ---------------------------------------------------------------- 夜间提醒（clock）

/** 解析 `HH:MM`，返回当日分钟数；关掉时返回 null。 */
export function nightMinute(raw: string): number | null {
	const s = raw.trim().toLowerCase();
	if (!s || s === "off" || s === "none" || s === "0" || s === "no") return null;
	const m = /^(\d{1,2}):(\d{2})$/.exec(s);
	if (!m) return null;
	const h = Number(m[1]);
	const min = Number(m[2]);
	if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return null;
	return h * 60 + min;
}

/** 下一个到点时刻（今天没到就今天，过了就明天）。 */
export function nextNightAt(now: Date, minutes: number): Date {
	const at = new Date(now);
	at.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
	if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
	return at;
}

/** 夜间提醒正文（纯函数，便于离线自测）。 */
export function nightText(now = new Date()): string {
	return (
		`${notifyTag("auto", "nightly")} 夜间提醒 ${formatLocal(now)}：有进展先落盘；还有能自主推进的就继续，只剩人工门就 \`auto_switch({action:"off", note:"夜间收盘"})\`。`
	);
}

/** 日期键：同一晚只响一次（driver 内存里记，`/new` 后按当天重算）。 */
export function todayKey(now: Date): string {
	return localDate(now);
}

export function evaluateNight(input: ReminderInput): ReminderOutcome {
	if (!input.keepAlive) return {};
	const key = todayKey(input.now);
	if (input.nightDayKey === key) return {};
	return {
		hit: {
			id: "night",
			hint: "wake",
			text: nightText(input.now),
			dedupeKey: `night:${input.cwd}:${key}`,
			detail: { dayKey: key },
		},
	};
}

// ---------------------------------------------------------------- 交接线（settle）

export function evaluateHandoff(input: ReminderInput): ReminderOutcome {
	if (input.handoffMode === "off") return {};
	const pct = input.percent;
	if (pct === null || !Number.isFinite(pct)) return {};
	const thresholds = (input.handoffThresholds?.length ? input.handoffThresholds : [input.handoffThreshold])
		.filter((n) => Number.isFinite(n) && n > 0)
		.slice()
		.sort((a, b) => a - b);
	if (thresholds.length === 0) return {};
	const reminded = input.handoffReminders ?? 0;
	const stage0 = input.handoffStage ?? 0;

	// 已提醒集合：新状态用 `handoffFired`；旧状态（没有该字段但 stage/reminders > 0）按「第一档已发」迁移。
	const persisted = Array.isArray(input.handoffFired) ? input.handoffFired.filter((n) => Number.isFinite(n)) : [];
	const legacy = persisted.length === 0 && (stage0 > 0 || reminded > 0) ? [thresholds[0]] : [];
	const fired = new Set([...persisted, ...legacy].map(Number));
	const crossed = thresholds.filter((t) => pct >= t && !fired.has(t));
	if (crossed.length === 0) return {};

	// 一次跨过多档时只发最高那一档，并把所有已越过的档位一并记为已发（同一会话每个阈值只提醒一次）。
	const at = crossed[crossed.length - 1];
	const nextFired = [...new Set([...fired, ...thresholds.filter((t) => pct >= t)])].sort((a, b) => a - b);
	const patch = { handoffFired: nextFired, handoffStage: 1, handoffReminders: reminded + 1 };

	// 手开会话（开关关着）：默认只在首次到线时提一句，不注入消息、不起新一轮。
	// `manual` 模式例外：默认那一条只有 UI 能看见，agent 永远不知道该交接（2026-12-10 现场：35.4% 提醒只上了 footer）——
	// 这里改成递进本会话（wake，steer 插入），但仍然**不**排 idle、**不**改开关：交不交接还是人/agent 自己定。
	if (!input.keepAlive) {
		const manual = input.handoffMode === "manual";
		return {
			patch,
			hit: {
				id: "handoff",
				hint: manual ? "wake" : "notify",
				text: manual ? handoffNudgeText(pct, at, 1) : handoffNotifyText(pct, at),
				detail: { percent: pct, threshold: at, stage: 1 },
			},
			audit: {
				kind: manual ? "handoff-nudge" : "handoff-notify",
				detail: { percent: pct, threshold: at, mode: input.handoffMode },
			},
		};
	}

	// 刚交接完（同一进程换会话）别再提醒一次
	if (handoffCoolingDown(input.lastHandoffAt, input.now.getTime(), input.handoffCooldownMs)) {
		return {
			audit: { kind: "handoff-cooldown", detail: { percent: pct, threshold: at, lastHandoffAt: input.lastHandoffAt ?? null } },
		};
	}

	return {
		patch: { ...patch, lastHandoffAt: input.now.toISOString() },
		hit: {
			id: "handoff",
			hint: "wake",
			text: handoffNudgeText(pct, at, 1),
			detail: { percent: pct, threshold: at, stage: 1 },
		},
		audit: { kind: "handoff-nudge", detail: { percent: pct, threshold: at, stage: 1, mode: input.handoffMode } },
	};
}
