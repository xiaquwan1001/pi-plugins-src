// 最简 loop 回归（旧 loop 正形，非 nudge）：settle 在 keepAlive + completed + 无等待件 + 未到交接线时，
// 在 `agent_before_settle` 边界追加一条 `custom_message` 续轮草稿并 `continue:true`，不排 idle、不发 wake。
// 阴性：auto_switch off / 有等待件（auto_timer set）/ PI_AUTO_LOOP=off / outcome!=completed 都不续轮。
import assert from "node:assert/strict";
import test from "node:test";

import { createHost, sleep } from "./helpers.mjs";
import { loopEnabled, loopText } from "../src/policy/loop.ts";

test("policy：loopEnabled 默认关，仅 PI_AUTO_LOOP=on/1/true/yes 开；loopText 是普通续轮草稿（无 nudge 标签）", () => {
	assert.equal(loopEnabled({}), false);
	assert.equal(loopEnabled({ PI_AUTO_LOOP: "on" }), true);
	assert.equal(loopEnabled({ PI_AUTO_LOOP: "1" }), true);
	for (const off of ["0", "off", "false", "no", " OFF ", "False", "whatever"]) {
		assert.equal(loopEnabled({ PI_AUTO_LOOP: off }), false, `PI_AUTO_LOOP=${JSON.stringify(off)} 应关闭 loop`);
	}
	const text = loopText(3);
	assert.ok(!text.includes("【pi:auto:"), `草稿不得带 nudge 系统消息标签：${text}`);
	assert.ok(!text.includes("【pi:auto:loop】"), `不得残留旧 loop 标签：${text}`);
	assert.ok(text.split("\n").length <= 2, "文案 ≤2 行");
	assert.match(text, /续轮 #3/, "带续轮轮次");
	assert.match(text, /auto_switch\(\{action:"off"\}\)/, "要指出 off 收工");
	assert.match(text, /session_handoff/, "要指出 session_handoff 交接");
});

test("loop on + keepAlive + settle completed 无等待件 ⇒ custom_message 续轮草稿 + continue:true（不发 wake 消息）", async () => {
	const h = createHost({ loop: "on" });
	try {
		await h.boot();
		const [res] = await h.settle("completed");
		assert.ok(res, "settle 应返回边界结果");
		assert.equal(res.continue, true, "必须 continue:true");
		const draft = res.entries.at(-1);
		assert.equal(draft.type, "custom_message", "草稿类型是 custom_message");
		assert.equal(draft.customType, "pi-auto-continuation", "customType 机读标识");
		assert.equal(draft.display, true, "草稿要 display");
		assert.match(String(draft.content), /续轮/, "草稿带续轮文案");
		assert.equal(h.woken().length, 0, "不走 wake/sendUserMessage，不产生系统消息");
		assert.equal(h.state().phase, "continue", "状态进 continue");
		assert.equal(h.state().idleDueAt ?? null, null, "continue 分支不排 idle");
		assert.match(h.audit(), /"kind":"continue"/, "落 continue 审计");
		assert.doesNotMatch(h.audit(), /"kind":"loop[^"]*"/, "不得再有旧 loop 唤醒类审计");
		await sleep(60);
		assert.equal(h.woken().length, 0, "等一个合并窗口也不该有 wake 消息");
	} finally {
		h.cleanup();
	}
});

test("连续续轮后，已排队的显式交接优先于 loop 和到线自动交接", async () => {
	let pending;
	const h = createHost({ loop: "on", handoff: "auto", provider: { pending: () => pending } });
	try {
		await h.boot();
		for (const round of [1, 2]) {
			const [res] = await h.settle();
			assert.equal(res.continue, true);
			assert.equal(res.entries.at(-1).content, loopText(round));
		}
		pending = { cwd: h.ctx.cwd };
		for (const percent of [10, 70]) {
			h.setPercent(percent);
			assert.equal((await h.settle())[0], undefined);
			assert.equal(h.state().phase, "handoff");
		}
		assert.equal(h.providerCalls.submit.length, 0);
		assert.equal(h.sent.length, 0);
		assert.equal(h.state().rounds, 2);
		assert.match(h.audit(), /handoff-pending/);
	} finally {
		h.cleanup();
	}
});

test("阴性：auto_switch off ⇒ 不 loop（无 continue 结果、无 custom_message、无 continue 审计）", async () => {
	const h = createHost({ loop: "on" });
	try {
		await h.boot();
		await h.callTool("auto_switch", { action: "off" });
		const [res] = await h.settle("completed");
		assert.equal(res, undefined, "收工后不返回 continue 结果");
		assert.equal(h.woken().length, 0, "收工后不许再续轮");
		assert.doesNotMatch(h.audit(), /"kind":"continue"/, "不落 continue 审计");
	} finally {
		h.cleanup();
	}
});

test("阴性：有等待件（auto_timer set，计时器）⇒ 走 timer-wait、不 loop", async () => {
	const h = createHost({ loop: "on" });
	try {
		await h.boot();
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		const [res] = await h.settle("completed");
		assert.equal(res, undefined, "有等待件不返回 continue 结果");
		assert.match(h.audit(), /"kind":"timer-wait"/, "有等待件走 timer-wait");
		assert.doesNotMatch(h.audit(), /"kind":"continue"/, "有等待件不落 continue 审计");
		assert.equal(h.woken().length, 0, "有等待件不叠 loop 消息");
		assert.equal(h.state().idleDueAt ?? null, null, "有等待件也不排 idle");
	} finally {
		h.cleanup();
	}
});

test("阴性：PI_AUTO_LOOP=off ⇒ 不 loop，停在 idle-wait（不排 idle 定时器）", async () => {
	const h = createHost({ loop: "off" });
	try {
		await h.boot();
		const [res] = await h.settle("completed");
		assert.equal(res, undefined, "loop 关时不返回 continue 结果");
		assert.equal(h.woken().length, 0, "loop 关时不发消息");
		assert.doesNotMatch(h.audit(), /"kind":"continue"/, "不落 continue 审计");
		assert.equal(h.state().idleDueAt ?? null, null, "不排 idle 定时器");
		assert.doesNotMatch(h.audit(), /"kind":"idle-armed"/);
		assert.equal(h.state().phase, "idle-wait");
	} finally {
		h.cleanup();
	}
});

test("默认值：env 未设 PI_AUTO_LOOP ⇒ 默认关，settle completed 不 continue", async () => {
	const h = createHost({ loop: null });
	try {
		assert.equal(process.env.PI_AUTO_LOOP, undefined, "夹具确实没设 PI_AUTO_LOOP");
		await h.boot();
		const [res] = await h.settle("completed");
		assert.equal(res, undefined, "默认关不返回边界结果");
		assert.doesNotMatch(h.audit(), /"kind":"continue"/, "默认关不落 continue 审计");
		assert.equal(h.woken().length, 0);
	} finally {
		h.cleanup();
	}
});

test("阴性：outcome!=completed（aborted/error）不得产生 continue 草稿", async () => {
	for (const outcome of ["aborted", "error"]) {
		const h = createHost({ loop: "on" });
		try {
			await h.boot();
			const [res] = await h.settle(outcome);
			assert.equal(res, undefined, `${outcome} 不返回 continue 草稿`);
			assert.doesNotMatch(h.audit(), /"kind":"continue"/, `${outcome} 不落 continue 审计`);
			assert.equal(h.woken().length, 0, `${outcome} 不走 loop 消息`);
		} finally {
			h.cleanup();
		}
	}
});
