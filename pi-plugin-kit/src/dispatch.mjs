/**
 * settle 派发仲裁：**同一个 settle 周期最多一个派发者**。
 *
 * 为什么需要（2026-12-12 审计的债）：`agent_settled` 当时有四个 handler（pi-auto 轻推、pi-agent-handoff 派
 * `/handoff-new`、pi-reload-queue 派 `/reload-later`、pi-session-integrity 心跳），其中三个会在
 * settle 后 `pi.sendUserMessage`。宿主把这些消息塞进同一条 deferred 队列、按调用顺序执行，顺序取决于
 * 扩展注册顺序且没有任何测试 —— 两个命令撞在同一周期时，一个会吃掉另一个的 settle 语义。
 * 现状（2026-12-24）：pi-auto 的 idle 轻推已删、pi-reload-queue 已退役（不再加载）；仍在派发前领仲裁的
 * 只剩 pi-agent-handoff（退役包里的 pi-reload-queue 源码保留同口径调用，若重新启用仍与之互斥）。
 *
 * 契约：派发方在 `sendUserMessage` **之前**调本函数；拿到 `ok:false` 就**本次不派发**，把自己的
 * pending 原样留着（不清、不 take），下一个 settle 周期重新尝试。最坏情况是「晚一个周期」，
 * 不会「丢一次」，也不会「两个一起发」。
 *
 * 周期判据：宿主对同一次 settle 的**所有 handler 传同一个 event 对象**
 * （`pi-coding-agent` 的 `extensionRunner.emit()` 是 `for (handler of handlers) await handler(event, ctx)`），
 * 所以这里直接用 event 的引用相等当周期 ID —— 不需要时间窗、不需要时钟，也不受 handler 顺序影响。
 *
 * 状态放在 `globalThis[Symbol.for("pi.settleDispatch.v1")]` 而不是模块级变量：从 npm 装的每个插件各带
 * 一份 kit 副本（monorepo 里是软链、装上包就是各一份），模块级变量在那种情况下**不共享**，仲裁会失效。
 * 这是本文件唯一一处进程级状态，只存一个 event 引用，活到下一次 settle。
 */
const SETTLE_DISPATCH_KEY = Symbol.for("pi.settleDispatch.v1");

/**
 * @param {object} cycle 宿主给的 settle 事件对象（同一个 settle 的 handler 拿到的是同一个引用）
 * @param {string} owner 派发方标识，只用于解释「谁赢了」（如 `handoff` / `reload-queue`）
 * @returns {{ ok: true, owner: string } | { ok: false, owner: string, winner: string }}
 */
export function claimSettleDispatch(cycle, owner) {
	const name = String(owner ?? "").trim();
	if (!name) throw new Error("claimSettleDispatch: owner 不能为空");
	if (!cycle || typeof cycle !== "object") throw new Error("claimSettleDispatch: cycle 必须是宿主事件对象");
	const slot = (globalThis[SETTLE_DISPATCH_KEY] ??= { cycle: null, owner: "" });
	if (slot.cycle === cycle) return { ok: false, owner: name, winner: slot.owner };
	slot.cycle = cycle;
	slot.owner = name;
	return { ok: true, owner: name };
}
