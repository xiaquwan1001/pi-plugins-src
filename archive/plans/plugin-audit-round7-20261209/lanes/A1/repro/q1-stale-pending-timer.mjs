// A1 / Q1 复跑：stale armPendingTimeout 清掉「刚置位」的 pendingHandoff ⇒ 交棒被静默吞掉。
// 用法（任意目录）：node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q1-stale-pending-timer.mjs
// 相对本文件解析（不写死家目录/checkout 位置）。
import { createHost, sleep, waitFor } from "../../../../../../pi-auto/test/helpers.mjs";

const h = createHost();
try {
	process.env.PI_AUTO_HANDOFF = "auto";
	process.env.PI_AUTO_HANDOFF_AT = "20";
	process.env.PI_AUTO_HANDOFF_PENDING_MS = "400"; // 兜底窗口 0.4s（生产 60s）
	process.env.PI_AUTO_HANDOFF_CONFIRM_MS = "100"; // 换手确认窗口 0.1s（生产 15s）
	await h.boot();
	h.setPercent(30);

	// ① settle 置位 pending（auto）→ armPendingTimeout 挂 handle#1（T0+400）
	await h.settle("completed");
	// ② settled 派发并清 pending（handle#1 没人撤，仍在飞）
	await h.settled(false);
	const firstHandoffs = h.sent.filter((m) => m.text.startsWith("/handoff-new")).length;
	console.log("after settle#1/settled  /handoff-new 次数 =", firstHandoffs);

	// ③ 100ms 后 agent 显式再交棒（switch 只置位、不挂兜底）—— 这是「新鲜的 pending」
	await sleep(100);
	await h.callTool("auto_switch", { action: "handoff", done: "做完 A" });
	console.log("pending 置位后 state.phase =", h.state().phase);

	// ④ T0+400：①挂的 handle#1 到点，看到 pending 还在（其实是新的那条）⇒ 清掉 + handoff-pending-lost
	await waitFor(() => /handoff-pending-lost/.test(h.audit()), { timeoutMs: 2000 });
	await h.settled(false);
	const allHandoffs = h.sent.filter((m) => m.text.startsWith("/handoff-new")).length;
	console.log("handoff-pending-lost 条数 =", (h.audit().match(/handoff-pending-lost/g) || []).length);
	console.log("/handoff-new 总次数 =", allHandoffs, "（期望 2：第 2 次被 stale 兜底吞掉 ⇒ 只有 1）");
	console.log("最终 state.phase =", h.state().phase, " idleDueAt =", h.state().idleDueAt ?? null);
} finally {
	h.cleanup();
}
