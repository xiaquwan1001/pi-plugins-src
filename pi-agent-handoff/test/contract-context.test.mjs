// `pi-agent-handoff/contract` 历史上下文与批内单遍读取回归（ARCH-05）。
// 覆盖：审计是历史轨迹（不是当前认领）、批内每份审计文件只完整读一次、越界/坏行/轮转缺失 fail-open、
// 同会话最新记录优先、旧形状（ts/sessionId/toSessionId/replacementSessionId）与新字段别名兼容、
// 无会话 ID 返回空上下文；只使用临时 stateDir，不读真实 ~/.pi。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	HANDOFF_CONTRACT_API_VERSION,
	annotateHandoffContexts,
	filterActiveHandoffClaims,
	handoffBriefsDir,
	handoffStateRoot,
	isActiveHandoffClaim,
	readHandoffClaim,
	readHandoffDeparture,
	readHandoffPointer,
	readHandoffRoute,
	readHandoffContext,
	readHandoffContexts,
} from "../src/contract.mjs";

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-context-"));
	const env = { PI_CODING_AGENT_DIR: path.join(root, "agent") };
	const stateDir = handoffStateRoot(env);
	const briefsDir = handoffBriefsDir(env);
	fs.mkdirSync(briefsDir, { recursive: true });
	const audit = path.join(stateDir, "audit.log");
	const append = (record, file = audit) => fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-context-outside-"));
	t.after(() => {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	});
	return { root, env, stateDir, briefsDir, audit, append, outside };
}

test("local kickoff pointers require a unique receipt for this recipient and workspace", t => {
	const { root: cwd, env, briefsDir, audit, append, outside } = fixture(t);
	const file = path.join(briefsDir, "mine.md");
	const other = path.join(briefsDir, "other.md");
	const link = path.join(briefsDir, "link.md");
	const external = path.join(outside, "external.md");
	for (const f of [file, other, external]) fs.writeFileSync(f, "fixture");
	fs.symlinkSync(external, link);
	const internal = path.join(briefsDir, "also-mine.md");
	fs.symlinkSync(other, internal);
	const base = { sessionId: "source", cwd, briefFile: file, kickoffMode: "pointer" };
	const hub = { ...base, event: "dispatch", provider: "hub", toSessionId: "recipient", relation: "handoff" };
	const read = sessionId => readHandoffPointer({ sessionId, cwd }, { env });
	for (const [i, patch] of [
		{ event: "refuse" }, { event: "settled" }, { promptFailed: true }, { ok: false }, { reason: "undelivered" },
		{ relation: "spawn" }, { cwd: outside }, { kickoffMode: "full" }, { briefFile: external }, { briefFile: link },
		{ briefFile: "missing" }, { briefFile: internal }, { sessionId: "unknown" }, { provider: "taskboard" },
	].entries()) {
		const toSessionId = "invalid-" + i;
		append({ ...hub, toSessionId, ...patch });
		assert.equal(read(toSessionId), null);
	}
	append(hub, audit + ".1");
	append({ ...base, event: "swapped", replacementSessionId: "tui", briefFile: other });
	assert.equal(read("source"), null);
	assert.equal(read("tui"), fs.realpathSync(other));
	assert.equal(read("recipient"), fs.realpathSync(file));
	append({ ...hub, briefFile: other });
	assert.equal(read("recipient"), null, "do not choose the newest of two different pointers");
});

test("departure requires successful outgoing delivery, exact workspace, source and subscription window", t => {
	const { root, env, audit, append, outside } = fixture(t);
	const now = Date.now();
	const ts = new Date(now).toISOString();
	const query = { sessionId: "old", cwd: root, since: new Date(now - 1000).toISOString() };
	const read = () => readHandoffDeparture(query, { env, now });
	const hub = { event: "dispatch", provider: "hub", ts, cwd: root, sessionId: "old", toSessionId: "new" };
	assert.equal(read(), null);
	fs.writeFileSync(audit, "broken\n");
	for (const patch of [
		{ event: "refuse" }, { event: "settled", aborted: true }, { reason: "rejected" },
		{ promptFailed: true }, { relation: "relay" }, { relation: "fork" }, { relation: "spawn" },
		{ ts: new Date(now - 1001).toISOString() }, { ts: new Date(now + 1).toISOString() },
		{ ts: "invalid" }, { cwd: outside }, { sessionId: "older" }, { toSessionId: "old" },
		{ sessionId: "new", toSessionId: "old" }, { toSessionId: null }, { provider: undefined },
	]) append({ ...hub, ...patch });
	append({ event: "swapped", via: "auto", ts, cwd: root, sessionId: "new", fromSessionId: "old" });
	assert.equal(read(), null);
	assert.equal(readHandoffRoute(query, { env, now }), null);
	append({ ...hub, oldStop: "local-abort-requested" }, audit + ".123");
	assert.deepEqual(read(), { fromSessionId: "old", toSessionId: "new", event: "dispatch", at: ts });
	assert.equal(isActiveHandoffClaim(read()), false);
	assert.equal(readHandoffDeparture({ ...query, since: "invalid" }, { env, now }), null);
	assert.equal(readHandoffDeparture({ ...query, cwd: outside, since: ts }, { env, now })?.toSessionId, "new");
});

test("callback route follows the first confirmed departure per hop in time order across rotations", t => {
	const { root, env, audit, append, outside } = fixture(t);
	const ts = ms => new Date(ms).toISOString();
	const route = (since = 100, now = 500) => readHandoffRoute({ sessionId: "old", cwd: root, since: ts(since) }, { env, now });
	const hub = { event: "dispatch", provider: "hub", cwd: root, sessionId: "old", toSessionId: "next" };
	append({ ...hub, ts: ts(99), toSessionId: "prior" });
	append({ ...hub, ts: ts(110), toSessionId: "../bad" });
	append({ ...hub, ts: ts(150), sessionId: "next", toSessionId: "premature" });
	append({ ...hub, ts: ts(200) }, audit + ".1");
	append({ ...hub, ts: ts(210), sessionId: "next", cwd: outside, toSessionId: "other" });
	append({ ...hub, ts: ts(220), sessionId: "next", relation: "fork", toSessionId: "forked" });
	append({ ...hub, ts: ts(230), sessionId: "next", promptFailed: true, toSessionId: "failed" });
	append({ event: "swapped", cwd: root, ts: ts(300), sessionId: "next", replacementSessionId: "last" });
	append({ ...hub, ts: ts(350), toSessionId: "resumed" });
	append({ ...hub, ts: ts(600), sessionId: "last", toSessionId: "old" });
	assert.equal(route(100, 199), null);
	assert.equal(route(100, 250).sessionId, "next");
	assert.equal(route().sessionId, "last");
	assert.deepEqual(route().departures.map(d => d.event), ["dispatch", "swapped"]);
	assert.equal(route(301).sessionId, "resumed");
	assert.equal(route(351), null);
	assert.equal(route(100, 600).sessionId, null);
	assert.equal(route(100, 600).reason, "handoff-cycle");
});

function assertHistoricalContext(ctx, sessionId) {
	assert.ok(ctx, `expected context for ${sessionId}`);
	assert.equal(ctx.kind, "handoff-history");
	assert.equal(ctx.source, "handoff");
	assert.equal(ctx.historical, true);
	assert.equal(ctx.active, false);
	assert.equal(ctx.activeClaim, false);
	assert.equal(ctx.claimStatus, "historical");
	assert.equal(ctx.sessionId, sessionId);
	assert.equal(typeof ctx.at, "string");
	assert.ok(ctx.at.length > 0);
	assert.ok(["dispatch", "swapped"].includes(ctx.event));
	assert.equal(isActiveHandoffClaim(ctx), false);
	assert.deepEqual(filterActiveHandoffClaims([ctx]), []);
}

test("契约常量与路径仍按 PI_CODING_AGENT_DIR 解析", (t) => {
	const { env, stateDir, briefsDir } = fixture(t);
	assert.equal(HANDOFF_CONTRACT_API_VERSION, 1);
	assert.equal(stateDir, path.join(env.PI_CODING_AGENT_DIR, "state", "agent-handoff"));
	assert.equal(briefsDir, path.join(stateDir, "briefs"));
});

test("30 天前成功 dispatch 没有完成记录：结果是历史上下文，结构上不是当前认领", (t) => {
	const { env, append } = fixture(t);
	const oldTs = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
	append({
		ts: oldTs,
		event: "dispatch",
		via: "tool",
		sessionId: "old-session",
		toSessionId: "sid-30d",
		goal: "30 天前的历史目标",
	});
	const ctx = readHandoffContext({ sessionId: "sid-30d" }, { env, now: Date.now() });
	assertHistoricalContext(ctx, "sid-30d");
	assert.equal(ctx.at, oldTs);
	assert.equal(ctx.event, "dispatch");
	assert.equal(ctx.fromSessionId, "old-session");
	assert.equal(ctx.title, "30 天前的历史目标");
	assert.equal(ctx.goal, "30 天前的历史目标");
	assert.equal(ctx.briefFile, null);
	assert.equal(filterActiveHandoffClaims([ctx]).length, 0);

	// 旧导出继续可用，但明确标注历史/非活跃认领，不得被当成当前认领。
	const legacy = readHandoffClaim({ sessionId: "sid-30d" }, { env, now: Date.now() });
	assert.equal(legacy.source, "handoff");
	assert.equal(legacy.title, "30 天前的历史目标");
	assert.equal(legacy.historical, true);
	assert.equal(legacy.active, false);
	assert.equal(legacy.activeClaim, false);
	assert.equal(legacy.claimStatus, "historical");
	assert.equal(isActiveHandoffClaim(legacy), false);
	assert.deepEqual(filterActiveHandoffClaims([legacy]), []);
});

test("40 个不同会话含大日志批注：每个审计文件只完整读取一次，不触碰临时夹具以外的路径", (t) => {
	const { root, env, stateDir, briefsDir, audit, append } = fixture(t);
	const rotated = path.join(stateDir, "audit.log.1");
	const brief = path.join(briefsDir, "shared.md");
	fs.writeFileSync(brief, "# 共享简报\n");
	const filler = "x".repeat(4000);
	const ids = Array.from({ length: 40 }, (_, i) => `sid-${i}`);
	// 轮转文件旧记录，当前日志新记录；当前日志更大更“重”。
	fs.writeFileSync(rotated, "");
	for (const id of ids) {
		append({ ts: "2026-01-01T00:00:00.000Z", event: "dispatch", sessionId: "origin", toSessionId: id, goal: `旧目标 ${id}`, padding: filler }, rotated);
	}
	for (const id of ids) {
		append({ ts: "2026-12-30T00:00:00.000Z", event: "dispatch", sessionId: "origin", toSessionId: id, goal: `新目标 ${id}`, briefFile: brief, padding: filler }, audit);
	}
	// 确保 mtime 排序：audit.log 比 audit.log.1 新。
	const now = new Date();
	fs.utimesSync(rotated, new Date(now.getTime() - 60_000), new Date(now.getTime() - 60_000));
	fs.utimesSync(audit, now, now);

	const auditNames = new Set(["audit.log", "audit.log.1"]);
	const counts = new Map();
	const readPaths = [];
	const origRead = fs.readFileSync;
	fs.readFileSync = function patchedRead(file, ...rest) {
		const p = typeof file === "string" ? file : String(file);
		readPaths.push(p);
		if (p.startsWith(stateDir) && auditNames.has(path.basename(p))) {
			counts.set(p, (counts.get(p) ?? 0) + 1);
		}
		return origRead.call(this, file, ...rest);
	};
	try {
		const contexts = readHandoffContexts(ids.map((sessionId) => ({ sessionId })), { env, now: Date.now() });
		assert.equal(contexts.size, 40);
		for (const id of ids) {
			const ctx = contexts.get(id);
			assertHistoricalContext(ctx, id);
			assert.equal(ctx.title, `新目标 ${id}`);
			// 最新记录带 brief，briefFile 指向真实文件（不含越界路径）。
			assert.equal(ctx.briefFile, fs.realpathSync(brief));
		}
		assert.equal(counts.get(audit), 1);
		assert.equal(counts.get(rotated), 1);
		assert.ok(readPaths.every((p) => p.startsWith(root)), `unexpected read outside fixture: ${readPaths.find((p) => !p.startsWith(root))}`);

		counts.clear();
		readPaths.length = 0;
		const entries = ids.map((sessionId) => ({ sessionId, pid: 100 }));
		const annotated = annotateHandoffContexts(entries, { env, now: Date.now() });
		assert.equal(annotated.length, 40);
		for (let i = 0; i < ids.length; i += 1) {
			assert.equal(annotated[i].pid, 100);
			assertHistoricalContext(annotated[i].handoffContext, ids[i]);
			assert.equal(annotated[i].handoffContext.title, `新目标 ${ids[i]}`);
		}
		assert.equal(counts.get(audit), 1);
		assert.equal(counts.get(rotated), 1);
	} finally {
		fs.readFileSync = origRead;
	}
});

test("恶意/越界 briefFile、坏 JSON、轮转缺失不泄漏路径也不抛错", (t) => {
	const { env, stateDir, briefsDir, audit, append, outside } = fixture(t);
	const secret = path.join(outside, "secret.md");
	fs.writeFileSync(secret, "# 机密\n");
	const escapeLink = path.join(briefsDir, "escape.md");
	fs.symlinkSync(secret, escapeLink);
	const traversal = path.join(briefsDir, "..", "..", "outside.md");

	fs.appendFileSync(audit, "{not json\n");
	append({ ts: new Date().toISOString(), event: "dispatch", sessionId: "origin", toSessionId: "sid-bad-json" });
	// 无 goal 且 brief 越界/符号链接逃逸 ⇒ 空上下文。
	append({ ts: new Date().toISOString(), event: "dispatch", sessionId: "origin", toSessionId: "sid-abs", briefFile: secret });
	append({ ts: new Date().toISOString(), event: "dispatch", sessionId: "origin", toSessionId: "sid-link", briefFile: escapeLink });
	append({ ts: new Date().toISOString(), event: "dispatch", sessionId: "origin", toSessionId: "sid-trav", briefFile: traversal });
	// 有 goal 的越界记录：仍可给目标，但绝不回传越界路径。
	append({ ts: new Date().toISOString(), event: "dispatch", sessionId: "origin", toSessionId: "sid-evil-goal", goal: "安全目标", briefFile: secret });

	for (const id of ["sid-bad-json", "sid-abs", "sid-link", "sid-trav"]) {
		assert.equal(readHandoffContext({ sessionId: id }, { env }), null);
	}
	const evil = readHandoffContext({ sessionId: "sid-evil-goal" }, { env });
	assertHistoricalContext(evil, "sid-evil-goal");
	assert.equal(evil.title, "安全目标");
	assert.equal(evil.briefFile, null);
	assert.ok(!JSON.stringify(evil).includes(secret));
	assert.ok(!JSON.stringify(evil).includes(stateDir));

	// 轮转文件存在但当前 audit.log 缺失：读轮转，不抛错。
	const onlyRotated = fixture(t);
	const rotated = path.join(onlyRotated.stateDir, "audit.log.1");
	onlyRotated.append({ ts: "2026-12-29T00:00:00.000Z", event: "swapped", sessionId: "old", replacementSessionId: "sid-rot", goal: "轮转目标" }, rotated);
	const fromRotated = readHandoffContext({ sessionId: "sid-rot" }, { env: onlyRotated.env });
	assertHistoricalContext(fromRotated, "sid-rot");
	assert.equal(fromRotated.title, "轮转目标");

	// 不存在的 stateDir / 读失败 ⇒ 空上下文，不抛错。
	assert.equal(readHandoffContext({ sessionId: "sid-rot" }, { env: { PI_CODING_AGENT_DIR: path.join(outside, "missing") } }), null);
	assert.equal(readHandoffContexts([{ sessionId: "sid-rot" }], { env: { PI_CODING_AGENT_DIR: path.join(outside, "missing") } }).size, 0);
});

test("同会话多条记录取最新上下文；旧形状与新字段别名兼容；无会话 ID 返回空上下文", (t) => {
	const { env, stateDir, append } = fixture(t);
	append({ ts: "2026-12-01T00:00:00.000Z", event: "dispatch", sessionId: "old-a", toSessionId: "sid-multi", goal: "旧记录目标" });
	append({ ts: "2026-12-30T00:00:00.000Z", event: "swapped", via: "command", sessionId: "old-b", replacementSessionId: "sid-multi", goal: "新记录目标" });
	// 新字段别名：at/fromSessionId/targetSessionId（无 ts/sessionId/toSessionId）。
	append({ at: "2026-12-30T01:00:00.000Z", event: "dispatch", via: "auto", fromSessionId: "old-c", targetSessionId: "sid-alias", goal: "别名目标" });

	const latest = readHandoffContext({ sessionId: "sid-multi" }, { env });
	assertHistoricalContext(latest, "sid-multi");
	assert.equal(latest.title, "新记录目标");
	assert.equal(latest.event, "swapped");
	assert.equal(latest.at, "2026-12-30T00:00:00.000Z");
	assert.equal(latest.fromSessionId, "old-b");

	const alias = readHandoffContext({ sessionId: "sid-alias" }, { env });
	assertHistoricalContext(alias, "sid-alias");
	assert.equal(alias.title, "别名目标");
	assert.equal(alias.at, "2026-12-30T01:00:00.000Z");
	assert.equal(alias.fromSessionId, "old-c");

	// 无 sessionId：空上下文且不读取审计文件。
	const origRead = fs.readFileSync;
	let reads = 0;
	fs.readFileSync = function patched(...args) {
		reads += 1;
		return origRead.apply(this, args);
	};
	try {
		assert.equal(readHandoffContext({ sessionId: "" }, { env }), null);
		assert.equal(readHandoffContext({}, { env }), null);
		const none = readHandoffContexts(["", "  ", { sessionId: "" }, {}], { env });
		assert.equal(none.size, 0);
		const annotated = annotateHandoffContexts([{ pid: 7 }, { sessionId: "" }], { env });
		assert.equal(annotated.length, 2);
		assert.equal(annotated[0].handoffContext, null);
		assert.equal(annotated[1].handoffContext, null);
		assert.equal(reads, 0);
	} finally {
		fs.readFileSync = origRead;
	}
	assert.ok(fs.existsSync(stateDir));
});
