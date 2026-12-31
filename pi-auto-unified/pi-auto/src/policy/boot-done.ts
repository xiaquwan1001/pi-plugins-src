export interface BootDoneInput {
	cwd: string;
	sessionId: string;
	/** 会话开始时刻（ISO）：算「用时」。读不到就省略这一段。 */
	startedAt?: string;
	/** `auto_switch off` 的 note（收工原因/结论）。 */
	note?: string;
	/** `auto_switch off` 的 next（下一批要干什么）。 */
	next?: string;
}
