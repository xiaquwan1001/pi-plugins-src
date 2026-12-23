// reload / 换会话之后的自唤醒（autowake lane，2026-12-08）。
//
// 现象依据（已核实）：`reload_runtime` 是 terminate: true ⇒ 本轮回合结束、不会再有 settle。
// 这里钉住两件事：session_start 后相位对齐到 idle-wait（旧 idle 轻推已移除，不再排定时器），
// 以及 `auto_switch on` 在空闲会话里等于**立即叫醒**（否则 agent 判断不出「到底醒没醒」）。
import assert from "node:assert/strict";
import test from "node:test";

import { createHost, sleep, waitFor } from "./helpers.mjs";

test("session_start + reload + 无等待件 ⇒ 对齐到 idle-wait，不再排 idle 定时器", async () => {
	const h = createHost({ loop: "on" });
	try {
		await h.emit("session_start", { reason: "reload" });
		assert.equal(h.state().idleDueAt ?? null, null, "idle 轻推已移除：reload 后不排定时器");
		assert.equal(h.state().phase, "idle-wait");
		assert.match(h.audit(), /"kind":"skip","reason":"idle-retired"/);
		assert.equal(h.woken().length, 0, "排程不等于立刻唤醒");
	} finally {
		h.cleanup();
	}
});

test("session_start + reason=new|fork ⇒ 同样对齐到 idle-wait（换会话 / 交棒 fork 后上一条线索还在）", async () => {
	const h = createHost({ loop: "on" });
	try {
		for (const reason of ["new", "fork"]) {
			await h.emit("session_start", { reason });
			assert.equal(h.state().idleDueAt ?? null, null, `${reason} 之后不排 idle`);
			assert.equal(h.state().phase, "idle-wait", `${reason} 之后应停在 idle-wait`);
			assert.match(h.audit(), new RegExp(`"kind":"skip","reason":"idle-retired","startReason":"${reason}"`), reason);
		}
		assert.equal(h.woken().length, 0, "排程不等于立刻唤醒");
	} finally {
		h.cleanup();
	}
});

test("session_start + reload + loop 关（默认）⇒ 同样停在 idle-wait，不排 idle", async () => {
	const h = createHost({ loop: "off" });
	try {
		await h.emit("session_start", { reason: "reload" });
		assert.equal(h.state().idleDueAt ?? null, null, "不排 idle");
		assert.equal(h.state().phase, "idle-wait");
		assert.doesNotMatch(h.audit(), /idle-armed/);
		assert.equal(h.woken().length, 0);
	} finally {
		h.cleanup();
	}
});

test("session_start + reason=startup ⇒ 不排程（startup-rearm-skip）", async () => {
	// 人刚开的会话：谁也没在等接续，默认 keepAlive=true，但闲置 5 分钟就被投一条 steer 是惊吓。
	// 只有「换了个实例、上一条线索还在」的启动（reload/new/resume/fork）才对齐 idle-wait。
	const h = createHost();
	try {
		await h.emit("session_start", { reason: "startup" });
		assert.equal(h.state().keepAlive, true, "默认仍是 on");
		assert.ok(!h.state().idleDueAt, "startup 不排 idle");
		assert.match(h.audit(), /"kind":"skip","reason":"startup-rearm-skip"/);
		assert.doesNotMatch(h.audit(), /idle-retired/);
	} finally {
		h.cleanup();
	}
});

test("session_start + 还有计时器 ⇒ 不排 idle，只留 timer-wait 审计", async () => {
	const h = createHost();
	try {
		await h.emit("session_start", { reason: "reload" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		// 第二次启动：等待件还在（计时器是磁盘权威），不能再叠一次 idle
		await h.emit("session_start", { reason: "reload" });
		assert.equal(h.state().idleDueAt, null, "有等待件时不排 idle");
		assert.match(h.audit(), /"kind":"timer-wait"/);
		assert.match(h.audit(), /"timers":1/);
	} finally {
		h.cleanup();
	}
});

test("session_start + 开关关着 ⇒ 不排程（off-after-start）", async () => {
	const h = createHost({ on: false });
	try {
		await h.emit("session_start", { reason: "reload" });
		assert.equal(h.state().keepAlive, false);
		assert.ok(!h.state().idleDueAt, "开关关着就不该排程");
		assert.match(h.audit(), /"kind":"skip","reason":"off-after-start"/);
	} finally {
		h.cleanup();
	}
});

test("auto_switch on 且会话空闲 ⇒ 立即接上一轮（wake 一次，steer）", async () => {
	const h = createHost();
	try {
		await h.emit("session_start", { reason: "reload" });
		const res = await h.callTool("auto_switch", { action: "on" });
		assert.ok(await waitFor(() => h.woken().length === 1), "空闲时 on 必须真的叫醒");
		const msg = h.woken()[0];
		assert.match(msg.text, /开关已开（agent 自唤）/);
		assert.match(msg.text, /接着上一条线索继续/);
		assert.match(msg.text, /auto_switch off/);
		assert.equal(msg.opts.deliverAs, "steer");
		assert.match(res.content[0].text, /已经叫醒了/, "工具返回必须说清走了「立即唤醒」这一支");
		assert.match(h.audit(), /"kind":"on-wake-idle"/);
		await sleep(20);
		assert.equal(h.woken().length, 1, "只叫一次，不重复");
	} finally {
		h.cleanup();
	}
});

test("auto_switch on 但回合进行中 ⇒ 只置位，不唤醒", async () => {
	const h = createHost({ isIdle: () => false });
	try {
		await h.emit("session_start", { reason: "reload" });
		const res = await h.callTool("auto_switch", { action: "on" });
		await sleep(40);
		assert.equal(h.state().keepAlive, true);
		assert.equal(h.woken().length, 0, "回合中不插一条唤醒（settle 会排程）");
		assert.match(res.content[0].text, /回合中/, "工具返回必须说清「只置位」这一支");
	} finally {
		h.cleanup();
	}
});

test("auto_switch off ⇒ 不唤醒（阴性对照）", async () => {
	const h = createHost();
	try {
		await h.emit("session_start", { reason: "reload" });
		const res = await h.callTool("auto_switch", { action: "off" });
		await sleep(40);
		assert.equal(h.state().keepAlive, false);
		assert.equal(h.woken().length, 0);
		assert.ok(!h.state().idleDueAt, "off 后不排 idle");
		assert.match(res.content[0].text, /已收工/);
	} finally {
		h.cleanup();
	}
});
