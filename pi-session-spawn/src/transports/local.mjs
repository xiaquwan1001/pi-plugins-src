/**
 * transports/local.mjs —— 本地传输的 **P2 占位**（PLAN §4/§10：v1 不做）。
 *
 * 为什么留一个空实现而不是删掉这个文件：`capability()` 要如实报出「本地传输未实现」，
 * CLI 的失败文案才有出处。**绝不在 P2 之前偷偷 spawn 裸 `pi --mode rpc`**（那就是第二套会话主人）。
 */
export const localTransport = {
	id: "local",
	/**
	 * @returns {{available:false, reason:"not-implemented", message:string}}
	 */
	probe() {
		return { available: false, reason: "not-implemented", message: "本地传输未实现，请起 hub" };
	},
	/**
	 * @returns {Promise<{ok:false, reason:"no-transport", message:string, retryable:false}>}
	 */
	async spawn() {
		return { ok: false, reason: "no-transport", message: "本地传输未实现，请起 hub", retryable: false };
	},
};
