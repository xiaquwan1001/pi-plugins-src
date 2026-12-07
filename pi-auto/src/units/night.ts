/**
 * 夜间提醒（会话内版本）：到点（默认 23:30）给**本会话**递一条「该收盘了」。
 *
 * 只有还开着的会话才需要被提醒，所以每个会话自己武装一个到点计时器即可 —— 不写状态、不杀会话、不当门禁。
 * 开关键直接读 `session-<pid>.json`（本单元不认识 session 单元的闭包）。
 * `PI_AUTO_NIGHT_REMIND`：`HH:MM`；空/`off`/`none`/`0` = 关。
 */
import { audit, formatLocal } from "../kit/paths.ts";
import type { WakeMessage } from "../kit/wake.ts";
import { readState } from "../kit/state.ts";

export interface NightUnit {
	/** 武装/重排夜间提醒（幂等：重复调用只保留一个句柄）。 */
	arm(): void;
	dispose(): void;
}

const DEFAULT_AT = "23:30";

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
		`【pi-auto 夜间提醒】${formatLocal(now)}：到收盘时间了。` +
		"有进展就先落盘（提交/写 TODO 指针），只剩人工门就 `auto_switch({action:\"off\", note:\"夜间收盘\"})`；" +
		"还有可自主推进的活就继续，别为了提醒硬停。"
	);
}

export function createNightUnit(wake: (m: WakeMessage) => void): NightUnit {
	let handle: ReturnType<typeof setTimeout> | undefined;

	const arm = (): void => {
		if (handle) {
			clearTimeout(handle);
			handle = undefined;
		}
		const minutes = nightMinute(process.env.PI_AUTO_NIGHT_REMIND ?? DEFAULT_AT);
		if (minutes === null) return;
		const now = new Date();
		const due = nextNightAt(now, minutes);
		const dayKey = `${due.getFullYear()}-${due.getMonth() + 1}-${due.getDate()}`;
		handle = setTimeout(() => {
			handle = undefined;
			const cur = readState(process.pid);
			if (cur?.keepAlive) {
				wake({ text: nightText(), cwd: cur.cwd, kind: "night", dedupeKey: `night:${cur.cwd}:${dayKey}` });
				audit({ kind: "night-remind", cwd: cur.cwd, at: formatLocal(new Date()) });
			}
			// 跨天：给下一个晚上重新武装
			arm();
		}, Math.max(0, due.getTime() - now.getTime()));
		(handle as unknown as { unref?: () => void }).unref?.();
	};

	return {
		arm,
		dispose() {
			if (handle) {
				clearTimeout(handle);
				handle = undefined;
			}
		},
	};
}
