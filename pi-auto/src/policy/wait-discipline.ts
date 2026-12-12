/**
 * 「轮内阻塞等待」探针（纯函数，不读文件、不认识 pi）。
 *
 * 场景（2026-12-12 实测，netease-mini-player 会话）：同一个会话已经用 `auto_bg` 起了长命令
 * （完成通知照样送达），同轮又排 `sleep 240; tail -4 /tmp/ci-verify.log` —— 白占 4 分 43 秒，
 * 一次 abort 就全废。2026-12-05 limbus 那次更极端：113 min 里 110 min 是 `bash sleep 1500`。
 *
 * 判据只认「这条 bash 命令当前要阻塞地睡 ≥60 s」这一件事：脚本内部的短轮询（<60 s，例如等
 * UI 渲染 9–11 s）不拦，那种等待本来就该轮询到条件成立。
 */
export const BLOCKING_SLEEP_MIN_SECONDS = 60;

const SLEEP_STATEMENT = /^\s*(?:timeout\b[^;]*?\s)?sleep\s+(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/i;

/**
 * 从一条 shell 命令里取出最长的一段 `sleep`（秒）；没有独立成句的 `sleep` 就 null。
 * 只认「语句开头就是 sleep」的写法（`;`、`&&`、`||`、`|`、换行切句），所以
 * `echo sleep 300`、`f() { sleep 300; }` 这类嵌在别的内容里的不会被误判成功夫在等。
 */
export function blockingSleepSeconds(command: unknown): number | null {
	if (typeof command !== "string" || !/sleep/i.test(command)) return null;
	let max: number | null = null;
	for (const statement of command.split(/[;\n]|&&|\|\||\|/)) {
		const matched = SLEEP_STATEMENT.exec(statement);
		if (!matched) continue;
		const value = Number(matched[1]);
		if (!Number.isFinite(value)) continue;
		const unit = (matched[2] ?? "s").toLowerCase();
		const seconds =
			unit === "ms" ? value / 1000 : unit === "m" ? value * 60 : unit === "h" ? value * 3600 : unit === "d" ? value * 86_400 : value;
		if (max === null || seconds > max) max = seconds;
	}
	return max;
}

export interface SleepVerdict {
	/** 这条命令里最长的一段 sleep（秒）。 */
	seconds: number;
	/** `true` = 拒绝这次调用（本会话已经有等待件在替它等，等于白等）。 */
	block: boolean;
	text: string;
}

/**
 * 要不要管这次 `bash sleep`：
 *   - `<60 s` 或没有独立成句的 sleep ⇒ null（不管）；
 *   - 本会话**已经有**计时器/后台命令在等 ⇒ block（那条等待件会在结束时叫醒，轮内再睡就是白等）；
 *   - 否则只给一句提醒（可能是脚本里合理的等待，交给人/AI 自己判断要不要换 `auto_timer`）。
 */
export function sleepVerdict(command: unknown, pendingWait: boolean): SleepVerdict | null {
	const seconds = blockingSleepSeconds(command);
	if (seconds === null || seconds < BLOCKING_SLEEP_MIN_SECONDS) return null;
	if (pendingWait) {
		return {
			seconds,
			block: true,
			text:
				`pi-auto：拒绝这次轮内 sleep ${Math.round(seconds)} s ——本会话已经有等待件在替它等，` +
				'睡着也不会更快。现在结束这一轮即可：等命令结束 → `auto_bg`，等时长 → `auto_timer`；' +
				'被叫醒后先 `auto_bg({action:"tail", id})` 看尾巴。',
		};
	}
	return {
		seconds,
		block: false,
		text:
			`pi-auto：轮内 sleep ${Math.round(seconds)} s 会堵住整轮（被 abort 就全废）：` +
			"等命令结束用 `auto_bg`、等几分钟到几小时用 `auto_timer`，调完直接结束这一轮。" +
			"脚本内部的短轮询（<60 s）不受影响。",
	};
}
