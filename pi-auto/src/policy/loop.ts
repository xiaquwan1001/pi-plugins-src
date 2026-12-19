/**
 * 最简 loop 的**纯策略**（`policy/` 层：只 import kit，零 fs、零 pi 宿主、零状态）。
 *
 * 只给两样东西：一条续轮草稿文案 + 一个开关判据。什么时候补、怎么交给宿主归 `units/session/settle.ts`
 * （`agent_before_settle` 边界追加 `custom_message` 草稿并 `continue: true`，不是 wake/nudge 系统消息）。
 * 不做倒计时、工具、计数上限、独立状态机 —— 开关开着（keepAlive）且这一轮正常干完、没有等待件、
 * 没到交接线，就在 settle 边界立刻补一条续轮草稿。
 */

/** 续轮草稿文案（旧 pi-auto 0.x `continuationText` 的正形）：事实 + 一个下一步（≤2 行）。 */
export function loopText(round: number): string {
	return (
		`【pi-auto 续轮 #${round}】开关仍开，接着推进手头这单；` +
		'还有下一批就 `session_handoff` 交接，只剩人工门或做完了才 `auto_switch({action:"off"})` 收工。'
	);
}

/** `PI_AUTO_LOOP`：`0`/`off`/`false`/`no`（trim+lowercase）关；未设或其它值默认开。 */
export function loopEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = String(env.PI_AUTO_LOOP ?? "").trim().toLowerCase();
	if (!raw) return true;
	return !(raw === "0" || raw === "off" || raw === "false" || raw === "no");
}
