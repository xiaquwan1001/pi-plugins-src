/**
 * 交棒**通道**判据：`/handoff-new` 在这个会话里能不能真的换会话（纯函数，不读文件、不发消息）。
 *
 * 为什么单独一条判据：pi 的会话替换只有 TUI 支持（`ctx.mode === "tui"`）。print / json / **rpc** 会话里
 * `/handoff-new` 一律以 `reason=not-tui` 拒收（现场：`~/.pi/agent/state/agent-handoff/audit.log`，
 * 2026-12-10 早上 PiliPlus-apk 那两次）。派发点有两个（`switch.ts` 显式交棒、`settle.ts` 到线自动交接），
 * 判据放在这里让两处说同一句话——漏一处就回到「派了但换不了手」的空转：
 * 60 s 后 `renew-handoff-unconfirmed`、叫醒重试一次、再派一次、再拒收。
 *
 * hub（`pi-hub` / pi-web）拉起的会话永远是 `pi --mode rpc`（`pi-hub/src/pi-args.mjs`），所以
 * **开机/自动化会话现在没有交棒通道**：这不是 brief 的问题，也不是去抖/同会话窗，别在那两条上排查。
 */
export type HandoffChannel = { ok: true; mode: string } | { ok: false; mode: string; reason: "not-tui" };

/** `mode` 直接来自 `ctx.mode`（宿主给的运行模式）。 */
export function handoffChannel(mode: string | undefined): HandoffChannel {
	const m = String(mode ?? "").trim() || "unknown";
	return m === "tui" ? { ok: true, mode: m } : { ok: false, mode: m, reason: "not-tui" };
}

/**
 * 通道不可用时给 agent / 人的同一句话：说清「为什么」+「现在该怎么收口」。
 * 只说不做——写 brief、收工仍是调用方的决定（`auto_switch off` 的语义不能被静默执行）。
 */
export function handoffChannelUnavailableText(mode: string): string {
	return (
		`pi-auto：本会话运行在 ${mode} 模式（非 TUI），host 只允许 TUI 换会话 ⇒ \`/handoff-new\` 会被 ` +
		`reason=not-tui 拒收，交棒发不出去（与 brief 内容无关）。\n` +
		"  换法：把 brief 写进项目里（如 `.pi/plans/HANDOFF-<日期>.md`，自包含：背景与已定决策、绝对路径、待办、验收判据），" +
		`然后 auto_switch({action:"off", note:"交棒通道不可用：${mode}"}) 收工，由 TUI 会话按这份 brief 接手。\n` +
		"  （hub / pi-web 拉起的会话一律是 rpc 模式：自动化交接只能在 TUI 会话里做。）"
	);
}
