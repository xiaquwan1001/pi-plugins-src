// 两个公开入口走同一会话运行时；宿主、等待队列投递端和 BG 现场均为本地夹具。
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { bgIndexPath, getAutoControl, getSharedWaker, getWaitingUnit, nextMarkerPath, timersPath, writeJsonAtomic } from "pi-auto-core";
import { writeNextMarker } from "../src/units/session/marker.ts";
import { createHost } from "./helpers.mjs";

function audit(h) {
	return h.audit().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function invoke(h, by, action) {
	const count = h.notifies.length;
	if (by === "agent") {
		const result = await h.callTool("auto_switch", { action });
		assert.equal(h.notifies.length, count);
		assert.deepEqual(Object.keys(result.details).sort(), ["cleared", "marker", "markerCleared", "resumed", "state"]);
		return { text: result.content[0].text, details: result.details };
	}
	assert.equal(await h.commands.auto.handler(` ${action} `, h.ctx), undefined);
	assert.equal(h.notifies.length, count + 1);
	assert.equal(h.notifies.at(-1).level, "info");
	return { text: h.notifies.at(-1).text };
}

for (const by of ["agent", "command"]) {
	for (const idle of [true, false]) {
		test(`${by} on：销 marker，${idle ? "空闲立即唤醒一次" : "忙时只置位"}`, async (t) => {
			const h = createHost({ on: false, isIdle: () => idle, wakeMs: "5000" });
			t.after(() => h.cleanup());
			await h.boot();
			const { cwd, phase } = h.state();
			writeNextMarker({ cwd, sessionId: "previous", next: "旧批次" });
			const { text, details } = await invoke(h, by, "on");
			assert.equal(h.state().keepAlive, true);
			assert.equal(h.state().phase, idle ? "idle-wait" : phase);
			assert.equal(fs.existsSync(nextMarkerPath(cwd)), false);
			assert.equal(getSharedWaker().flush(), idle ? 1 : 0);
			assert.equal(h.woken().length, idle ? 1 : 0);
			if (idle) assert.equal(h.woken()[0].opts.deliverAs, "steer");
			assert.match(text, idle ? /叫醒/ : /只置/);
			if (by === "agent") {
				assert.equal(details.resumed, idle);
				assert.equal(details.cleared, null);
				assert.equal(details.state.keepAlive, true);
			}
			assert.equal(audit(h).find((e) => e.kind === "on").by, by);
			assert.doesNotMatch(h.audit(), /boot-done-broadcast/);
		});
	}

	test(`${by} off：先清场，保留 shared 和 BG 现场，再清本人 marker、提交播报，不唤醒`, async (t) => {
		const h = createHost({ wakeMs: "5000" });
		t.after(() => h.cleanup());
		await h.boot();
		const { cwd, sessionId, pid, procStart, startedAt } = h.state();
		writeNextMarker({ cwd, sessionId, next: "旧批次" });
		for (const shared of [false, true]) {
			await h.callTool("auto_timer", { action: "set", after: "1h", stack: true, shared });
		}
		// 只模拟索引和日志，不拉进程。用本测试进程作存活占位，直接装载轮询。
		const log = join(h.dir, "out.log");
		fs.writeFileSync(log, "running");
		const job = { id: "fixture", command: "fixture", pid, cwd, sessionId, origin: "session", startedAt, log, rcFile: join(h.dir, "rc") };
		assert.ok(writeJsonAtomic(bgIndexPath(pid), { v: 2, pid, procStart, entries: [job] }));
		getWaitingUnit("bg").refresh();
		getSharedWaker().wake({ cwd, text: "旧唤醒" });
		const { text, details } = await invoke(h, by, "off");
		assert.equal(h.state().keepAlive, false);
		assert.equal(getSharedWaker().flush(), 0);
		assert.deepEqual(h.woken(), []);
		assert.deepEqual(JSON.parse(fs.readFileSync(timersPath(pid), "utf8")).entries.map((t) => t.origin), ["shared"]);
		assert.deepEqual(JSON.parse(fs.readFileSync(bgIndexPath(pid), "utf8")).entries, [job]);
		assert.equal(fs.readFileSync(log, "utf8"), "running");
		assert.equal(fs.existsSync(nextMarkerPath(cwd)), false);
		const events = audit(h);
		const expected = ["bg-poll-stopped", "off-cleared", "off", "next-marker-clear", "boot-done-broadcast skip"];
		assert.deepEqual(events.map((e) => e.kind).filter((kind) => expected.includes(kind)), expected);
		assert.equal(events.find((e) => e.kind === "off").by, by);
		assert.match(text, /保留 1 条显式共享等待件/);
		if (by === "agent") {
			assert.deepEqual(details.cleared, { timers: 1, files: 1, keptShared: 1, jobs: 1 });
			assert.equal(details.markerCleared, true);
			assert.equal(details.resumed, false);
			assert.match(text, /进程照跑/);
		} else {
			assert.match(text, /撤 1 个计时器 \/ 扣 1 条消息.*停 1 条后台命令的唤醒/);
		}
	});

	test(`${by} 裸 off 不删另一会话的同 cwd marker`, async (t) => {
		const h = createHost();
		t.after(() => h.cleanup());
		await h.boot();
		const { cwd } = h.state();
		const old = writeNextMarker({ cwd, sessionId: "other", next: "其他会话" });
		await invoke(h, by, "off");
		assert.deepEqual(JSON.parse(fs.readFileSync(nextMarkerPath(cwd), "utf8")), old);
	});
}

test("status：工具返回 state，命令默认只通知；都不触发开关副作用", async (t) => {
	const h = createHost();
	t.after(() => h.cleanup());
	await h.boot();
	const result = await h.callTool("auto_switch", { action: "status" });
	assert.deepEqual(result.details, { state: h.state() });
	await h.commands.auto.handler("", h.ctx);
	assert.deepEqual(h.notifies.at(-1), { text: result.content[0].text, level: "info" });
	assert.equal(audit(h).some((e) => ["on", "off", "on-wake-idle"].includes(e.kind)), false);
	assert.doesNotMatch(h.audit(), /boot-done-broadcast/);
});

test("空白 next 仍是裸 off：清本人旧 marker，低上下文显示收工读数", async (t) => {
	const h = createHost();
	t.after(() => h.cleanup());
	await h.boot();
	h.setPercent(2);
	const { cwd, sessionId } = h.state();
	writeNextMarker({ cwd, sessionId, next: "旧批次" });
	const { details, content } = await h.callTool("auto_switch", { action: "off", next: "  " });
	assert.equal(details.markerCleared, true);
	assert.equal(fs.existsSync(nextMarkerPath(cwd)), false);
	assert.match(content[0].text, /上下文实测 2\.0%/);
});

test("off + next 写入失败仍收工，但绝不当裸 off 删本人旧 marker 或显示早收工提示", async (t) => {
	const h = createHost();
	t.after(() => h.cleanup());
	await h.boot();
	h.setPercent(2);
	const { cwd, sessionId } = h.state();
	const old = writeNextMarker({ cwd, sessionId, next: "旧批次" });
	const file = nextMarkerPath(cwd);
	const rename = fs.renameSync;
	t.mock.method(fs, "renameSync", (from, to) => {
		if (to === file) throw new Error("模拟 marker 写入失败");
		return rename(from, to);
	});
	const { details, content } = await h.callTool("auto_switch", { action: "off", next: " 新批次 " });
	assert.equal(details.state.keepAlive, false);
	assert.equal(details.marker, null);
	assert.equal(details.markerCleared, false);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), old);
	assert.equal(audit(h).filter((e) => e.kind === "next-marker-write").at(-1).ok, false);
	assert.doesNotMatch(content[0].text, /上下文实测/);
});

test("交接拒收内部清开关不是显式 off：不清本人 marker，不提交播报", async (t) => {
	const h = createHost();
	t.after(() => h.cleanup());
	await h.boot();
	const { cwd, sessionId } = h.state();
	writeNextMarker({ cwd, sessionId, next: "仍要接手" });
	assert.equal(getAutoControl().clearKeepAlive(h.ctx, "handoff-refused"), true);
	assert.equal(h.state().keepAlive, false);
	assert.equal(fs.existsSync(nextMarkerPath(cwd)), true);
	assert.doesNotMatch(h.audit(), /boot-done-broadcast/);
});
