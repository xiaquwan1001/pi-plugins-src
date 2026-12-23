/**
 * 夜间提醒的 **clock driver**：只做「什么时候求值」和「到点后按 hit 通道投递」。
 *
 * 判据与文案在 `policy/reminder.ts` 的 `evaluateNight`（纯函数）；这里不判条件，
 * 只负责：排下一个到点句柄（跨天重排）、凑 `ReminderInput`、落审计、把命中交给 waker。
 *
 * 只给**还开着**的会话提醒（keepAlive 从 `session-<pid>.json` 现读）：不写状态、不杀会话、不当门禁。
 * `PI_AUTO_NIGHT_REMIND`：`HH:MM`；**默认关**（未设/空/`off`/`none`/`0` 都不排程），显式给时刻才开。
 */
import { audit, formatLocal } from "pi-auto-core";
import { cancel, once } from "pi-auto-core";
import { readState } from "pi-auto-core";
import type { WakeMessage } from "pi-auto-core";
import { evaluateNight, nightMinute, nextNightAt, reminderInput, todayKey } from "../policy/reminder.ts";

/** 从 env 读夜间提醒时刻：未设/空 ⇒ null（默认关）；显式 HH:MM 才返回分钟数。 */
export function nightReminderMinutes(env: NodeJS.ProcessEnv = process.env): number | null {
	const raw = String(env.PI_AUTO_NIGHT_REMIND ?? "").trim();
	if (!raw) return null;
	return nightMinute(raw);
}

export interface NightUnit {
	/** 武装/重排夜间提醒（幂等：重复调用只保留一个句柄）。 */
	arm(): void;
	dispose(): void;
}

export function createNightUnit(wake: (m: WakeMessage) => void): NightUnit {
	let handle: ReturnType<typeof setTimeout> | undefined;
	/** 内存里的「已响过的日期键」：`/new` 换实例后按当天重算（与 1.x 语义一致）。 */
	let lastDayKey: string | null = null;

	const arm = (): void => {
		if (handle) {
			cancel(handle);
			handle = undefined;
		}
		// 默认不武装：只有显式给了 PI_AUTO_NIGHT_REMIND=HH:MM 才排夜间提醒。
		const minutes = nightReminderMinutes(process.env);
		if (minutes === null) return;
		const now = new Date();
		const due = nextNightAt(now, minutes);
		handle = once(Math.max(0, due.getTime() - now.getTime()), () => {
			handle = undefined;
			const at = new Date();
			const cur = readState(process.pid);
			const key = todayKey(at);
			const outcome = evaluateNight(
				reminderInput({
					now: at,
					keepAlive: Boolean(cur?.keepAlive),
					cwd: cur?.cwd ?? "",
					nightDayKey: lastDayKey,
				}),
			);
			if (outcome.hit && cur) {
				lastDayKey = key;
				wake({ text: outcome.hit.text, cwd: cur.cwd, kind: "night", dedupeKey: outcome.hit.dedupeKey });
				audit({ kind: "night-remind", cwd: cur.cwd, at: formatLocal(at) });
			}
			// 跨天：给下一个晚上重新武装
			arm();
		});
	};

	return {
		arm,
		dispose() {
			if (handle) {
				cancel(handle);
				handle = undefined;
			}
		},
	};
}
