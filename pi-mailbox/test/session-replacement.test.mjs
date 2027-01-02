// 读方语义 7：旧版 Auto 交接一律在认领时隔离。新实例、重启和 GC 回收走同一条路径。
import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { collectInboxGarbage, dropStaleHandoffs } from "../index.ts";
import { drainInbox } from "../src/delivery.ts";

const ctxOf = {
	mode: "tui",
	hasUI: true,
	cwd: "/tmp/project",
	sessionManager: { getSessionId: () => "sid-2", getSessionFile: () => "/tmp/s.jsonl", getCwd: () => "/tmp/project" },
	isIdle: () => true,
	ui: { notify: () => undefined },
};

/** 每例临时根、独立扩展状态、假宿主；禁定时轮询。 */
async function boot(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-session-"));
	const before = process.env;
	process.env = { ...before, HOME: root, PI_MAILBOX_DIR: root, PI_MAILBOX_POLL_MS: "0" };
	const mod = await import(`../index.ts?t=${Math.random()}`);
	const handlers = {};
	const sent = [];
	const pi = {
		on: (event, cb) => ((handlers[event] = cb), undefined),
		getSessionName: () => null,
		sendUserMessage: (text) => {
			sent.push(text);
		},
		registerCommand: () => undefined,
	};
	mod.default(pi);
	t.after(() => {
		handlers.session_shutdown();
		process.env = before;
		rmSync(root, { recursive: true, force: true });
	});
	return { handlers, sent, root, inboxDir: join(root, "inbox", String(process.pid)) };
}

function seed(inboxDir, name, payload) {
	fs.mkdirSync(inboxDir, { recursive: true });
	fs.writeFileSync(join(inboxDir, name), JSON.stringify({ ts: new Date().toISOString(), ...payload }));
}

const handoff = { text: "【pi:auto:handoff】 交接：本会话别再开新活，去写 brief", from: "pi-auto", kind: "handoff", deliverAs: "followUp" };

const timer = { text: "【pi:auto:timer】 到点", from: "pi-auto", kind: "timer" };

for (const [reason, ts] of [["new", undefined], ["fork", "invalid"], ["startup", "2001-01-01"], ["resume", "2099-01-01"], ["reload", null]]) {
	test(`${reason}：旧交接隔离与 ts 无关，普通件和其他来源的 handoff 照投`, async t => {
		const { handlers, sent, root, inboxDir } = await boot(t);
		seed(inboxDir, "1.json", { ...handoff, ts, id: "shared" });
		seed(inboxDir, "2.json", { ...timer, id: "shared" });
		seed(inboxDir, "3.json", { ...handoff, from: "manual", text: "外部交接" });
		seed(inboxDir, "4.json", { from: "pi-auto", text: handoff.text });
		seed(inboxDir, "5.json", { from: "pi-auto", kind: null, text: "bg" });
		await handlers.session_start({ reason }, ctxOf);
		assert.deepEqual(sent, [timer.text, "【pi:mailbox】 外部交接", handoff.text, "【pi:mailbox】 bg"]);
		assert.deepEqual(readdirSync(inboxDir), ["1.json.stale"]);
		assert.equal(JSON.parse(readFileSync(join(inboxDir, "1.json.stale"))).text, handoff.text);
		const row = JSON.parse(readFileSync(join(root, "logs", "dropped.log"), "utf8"));
		assert.equal(row.reason, "legacy-auto-handoff");
		assert.equal(row.file, "1.json");
		assert.equal("text" in row, false);
	});
}

test("关闭注入的 /new 不预扫旧件；重新启用时只扣交接，不误伤同名来源", async t => {
	const { handlers, sent, root, inboxDir } = await boot(t);
	process.env.PI_MAILBOX_INJECT = "off";
	seed(inboxDir, "1.json", handoff);
	seed(inboxDir, "2.json", timer);
	await handlers.session_start({ reason: "new" }, ctxOf);
	assert.deepEqual(readdirSync(inboxDir).sort(), ["1.json", "2.json"]);
	assert.equal(existsSync(join(root, "logs", "dropped.log")), false);
	delete process.env.PI_MAILBOX_INJECT;
	await handlers.session_start({ reason: "resume" }, ctxOf);
	assert.deepEqual(sent, [timer.text]);
	assert.deepEqual(readdirSync(inboxDir), ["1.json.stale"]);
});

test("换实例：错收件人先于过期，其次才是旧交接；本实例普通件不受影响", async t => {
	const { handlers, sent, inboxDir } = await boot(t);
	const expired = { ...handoff, expiresAt: "2000-01-01T00:00:00Z" };
	seed(inboxDir, "1.json", { ...expired, toSessionId: "sid-1" });
	seed(inboxDir, "2.json", { ...expired, toSessionId: "sid-2" });
	seed(inboxDir, "3.json", { ...handoff, toSessionId: "sid-2" });
	seed(inboxDir, "4.json", { ...timer, toSessionId: "sid-2" });
	await handlers.session_start({ reason: "fork" }, ctxOf);
	assert.deepEqual(sent, [timer.text]);
	assert.deepEqual(readdirSync(inboxDir).sort(), ["1.json.wrong-recipient", "2.json.expired", "3.json.stale"]);
});

test("兼容预扫：缺收件箱或解析失败不误删，坏件留给 drainInbox", async t => {
	const { root, inboxDir, handlers, sent } = await boot(t);
	assert.equal(dropStaleHandoffs(inboxDir, "new"), 0);
	seed(inboxDir, "old.json", handoff);
	fs.writeFileSync(join(inboxDir, "broken.json"), "{not json");
	assert.equal(dropStaleHandoffs(inboxDir, "new"), 1);
	assert.deepEqual(readdirSync(inboxDir).sort(), ["broken.json", "old.json.stale"]);
	assert.equal(dropStaleHandoffs(inboxDir, "startup"), 0);
	await handlers.session_start({ reason: "startup" }, ctxOf);
	assert.deepEqual(sent, []);
	assert.ok(existsSync(join(inboxDir, "broken.json.bad")));
	assert.match(readFileSync(join(root, "logs", "error.log"), "utf8"), /parse/);
});

test("关闭实例指纹校验不关闭旧交接隔离", async t => {
	const { handlers, sent, inboxDir } = await boot(t);
	process.env.PI_MAILBOX_INSTANCE_GUARD = "0";
	seed(inboxDir, "1.json", { ...handoff, toSessionId: "sid-1" });
	seed(inboxDir, "2.json", { ...timer, toSessionId: "sid-1" });
	await handlers.session_start({ reason: "resume" }, ctxOf);
	assert.deepEqual(sent, [timer.text]);
	assert.deepEqual(readdirSync(inboxDir), ["1.json.stale"]);
});

// 扣下的件不能被无界堆积：`.stale` 与 .bad/.expired/.dropped 同待遇（同一保留期清理）。
test("收件箱卫生：超过保留期的 .stale 证据文件会被清掉", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-stale-gc-"));
	try {
		const live = join(root, String(process.pid));
		fs.mkdirSync(live, { recursive: true });
		const stale = join(live, "800-pi-auto-handoff.json.stale");
		fs.writeFileSync(stale, "{}");
		const weekAgo = (Date.now() - 8 * 86_400_000) / 1000;
		fs.utimesSync(stale, weekAgo, weekAgo);
		const r = collectInboxGarbage(root, Date.now(), () => true);
		assert.equal(r.removedFiles, 1);
		assert.equal(existsSync(stale), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

for (const suffix of [".delivering", `.${process.pid}.delivering`]) {
	test(`不抢活跃认领，GC 放回 ${suffix} 后旧交接隔离、timer 正常投递`, async t => {
		const { handlers, sent, root, inboxDir } = await boot(t);
		seed(inboxDir, "1.json" + suffix, { ...handoff, ts: undefined });
		seed(inboxDir, "2.json" + suffix, timer);
		await handlers.session_start({ reason: "new" }, ctxOf);
		assert.deepEqual(sent, []);
		assert.deepEqual(readdirSync(inboxDir).sort(), ["1.json" + suffix, "2.json" + suffix]);
		const gc = collectInboxGarbage(join(root, "inbox"), Date.now() + 3600_000, () => true);
		assert.equal(gc.requeued, 2);
		await handlers.session_start({ reason: "resume" }, ctxOf);
		assert.deepEqual(sent, [timer.text]);
		assert.deepEqual(readdirSync(inboxDir), ["1.json.stale"]);
	});
}

test("兼容导出 isHandoffFromBeforeReplacement 仍按旧时间判据：ts 晚于 replacedAt 不算旧件", async () => {
	const { isHandoffFromBeforeReplacement } = await import(`../index.ts?t=${Math.random()}`);
	const replacedAt = "2026-12-06T10:00:00.000Z";
	const before = "2026-12-06T09:59:00.000Z";
	const after = "2026-12-06T10:01:00.000Z";
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, ts: before }, replacedAt), true, "更早 ⇒ 扣");
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, ts: after }, replacedAt), false, "换会话之后写的 ⇒ 放行");
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, ts: before }, undefined), false, "没换过会话 ⇒ 放行");
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, kind: "timer", ts: before }, replacedAt), false, "非 handoff ⇒ 放行");
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, from: "wechat:x", ts: before }, replacedAt), false, "非 pi-auto ⇒ 放行");
	assert.equal(isHandoffFromBeforeReplacement({ ...handoff, ts: undefined }, replacedAt), false, "没有 ts ⇒ 不扣（不误伤）");
});

test("同步失败：旧交接不回队，不阻断失败件及后续同来源普通件按序重试", async t => {
	const { root, inboxDir } = await boot(t);
	seed(inboxDir, "1.json", handoff);
	seed(inboxDir, "2.json", { text: "first", from: "manual" });
	seed(inboxDir, "3.json", timer);
	seed(inboxDir, "4.json", { ...timer, text: "last" });
	const calls = [];
	const drain = () => drainInbox({ inboxDir, root, send(text) {
		calls.push(text);
		if (calls.length === 1) throw new Error("host refused");
	} });
	assert.equal(drain(), 0);
	assert.deepEqual(calls, ["【pi:mailbox】 first"]);
	assert.deepEqual(readdirSync(inboxDir).sort(), ["1.json.stale", "2.json", "3.json", "4.json"]);
	assert.equal(drain(), 3);
	assert.deepEqual(calls.slice(1), ["【pi:mailbox】 first", timer.text, "【pi:mailbox】 last"]);
});

test("隔离改名失败不删原件、不注入；同批正常件照投", async t => {
	const { handlers, sent, root, inboxDir } = await boot(t);
	seed(inboxDir, "1.json", handoff);
	seed(inboxDir, "2.json", timer);
	fs.mkdirSync(join(inboxDir, "1.json.stale"));
	await handlers.session_start({ reason: "fork" }, ctxOf);
	assert.deepEqual(sent, [timer.text]);
	assert.ok(existsSync(join(inboxDir, `1.json.${process.pid}.delivering`)));
	assert.match(readFileSync(join(root, "logs", "error.log"), "utf8"), /legacy-auto-handoff/);
});
