// A1 / Q1 复跑：`beforeSettle(outcome!=completed)` 支 clearIdle 后没有任何兜底 ——
// 若宿主只走 beforeSettle 不到 agent_settled（settle.ts:54-58 自己写的 P2-4 前提），会话零排程。
// 用法（任意目录）：node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q1-abort-no-arm.mjs
// 相对本文件解析（不写死家目录/checkout 位置）。
import { createHost, sleep } from "../../../../../../pi-auto/test/helpers.mjs";

const h = createHost();
try {
	await h.boot();
	h.setPercent(10);
	await h.settle("completed"); // 正常排一次 idle
	console.log("settle(completed) 后 idleDueAt =", h.state().idleDueAt ?? null);
	const before = h.audit().length;
	await h.settle("aborted"); // 宿主 abort：只走 before_settle，不走 agent_settled
	await sleep(50);
	const after = h.audit().slice(before);
	const s = h.state();
	console.log("settle(aborted) 后  idleDueAt =", s.idleDueAt ?? null, " phase =", s.phase, " keepAlive =", s.keepAlive);
	console.log("之后的排程：", { idleDueAt: s.idleDueAt ?? null, timers: h.state().phase });
	console.log("settle(aborted) 之后新增的 audit 行：", JSON.stringify(after.trim() || "(无)"));
	console.log("新增兜底/排程事件：", /idle-armed|nudge-scheduled|handoff-pending-lost/.test(after));
	console.log("⇒ idleDueAt=null 且无计时器/兜底事件 = 零排程（只有下一次外部消息能救）");
} finally {
	h.cleanup();
}
