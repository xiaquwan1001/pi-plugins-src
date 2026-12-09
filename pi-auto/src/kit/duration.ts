/**
 * 「多久之后」相对时长解析（`auto_timer` 与 `PI_AUTO_IDLE_NUDGE` 共用一份口径）。
 *
 * 只吃相对时长；绝对时点请用 systemd timer + `mailbox-send`（不要在会话里挂一个跨进程的钟）。
 */

export function parseAfter(raw: string, now = new Date()): Date {
	const s = String(raw ?? "")
		.trim()
		.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
		.replace(/^\+/, "")
		.toLowerCase();
	const m =
		/^(\d+)\s*(毫秒|秒钟|秒|分钟|分|小时|钟头|天|ms|s|sec|secs|second|seconds|min|mins|minute|minutes|m|h|hr|hrs|hour|hours|d|day|days)$/.exec(
			s,
		);
	if (!m) throw new Error(`认不出时长：${raw}（例：25m / 90s / 2h / 150min）`);
	const n = Number(m[1]);
	const u = m[2];
	const ms = /^(ms|毫秒)/.test(u)
		? 1
		: /^(s|sec|second)/.test(u) || /秒/.test(u)
			? 1_000
			: /^(m|min|minute)/.test(u) || /分/.test(u)
				? 60_000
				: /^(h|hr|hour)/.test(u) || /小时|钟头/.test(u)
					? 3_600_000
					: 86_400_000;
	return new Date(now.getTime() + n * ms);
}
