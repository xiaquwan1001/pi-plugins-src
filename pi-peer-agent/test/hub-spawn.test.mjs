// hub 传输面（PLAN §4 / §7 A1）：假 hub 在 127.0.0.1:0 上记录请求，不碰真 hub。
//
// 当前 hub 主传输是通用会话面（`GET /v1/sessions?live=1` 探活 + `POST /v1/sessions` 创建 +
// `POST /v1/sessions/:id/prompt` 投 kickoff；0.87.0+ 窄令牌放行），旧 hub 才回退 `/v1/handoff`。
// 这里逐条钉住请求形状与错误映射（legacy 回退用例显式标旧 hub）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { spawn } from "../src/spawn-api.mjs";
import { hubSpawn } from "../src/transports/hub.mjs";
import { longBrief, ledgerFiles, makeIsolation, readAudit, startFakeHub } from "./helpers.mjs";

/** 建一个真实存在的目录（realpath 是判定链的 cwd 口径）。 */
function makeCwd(root) {
	const dir = path.join(root, "project");
	fs.mkdirSync(dir, { recursive: true });
	return fs.realpathSync(dir);
}

test("A1 正路（当前 hub + 窄令牌）：GET /v1/sessions → POST /v1/sessions → prompt，不碰 /v1/handoff", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({ generic: true });
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_HUB_TOKEN: "narrow-token" };
		const cwd = makeCwd(iso.root);
		const brief = longBrief("the refactor");
		const result = await spawn(
			{ cwd, kickoff: brief, source: "cli", goal: "ship it" },
			{ env, now: Date.parse("2026-12-13T10:00:00Z") },
		);

		assert.equal(result.ok, true);
		assert.equal(result.transport, "hub");
		assert.equal(result.kickoff, "posted");
		assert.equal(result.sessionId, "sess-1");
		assert.equal(result.reused, false);
		assert.equal(result.dedupe, false);
		assert.equal(result.depth, 1);

		// 顺序：探活 → 建会话 → prompt。没有 legacy /v1/handoff，也没有多余回退请求。
		assert.deepEqual(
			hub.requests.map((request) => `${request.method} ${request.path}`),
			["GET /v1/sessions", "POST /v1/sessions", "POST /v1/sessions/sess-1/prompt"],
		);
		const created = hub.requests[1];
		assert.equal(created.body.cwd, cwd);
		assert.equal(typeof created.body.clientRequestId, "string", "create 带幂等键");
		const posted = hub.requests[2];
		assert.equal(typeof posted.body.clientMessageId, "string", "prompt 带幂等键");
		assert.match(posted.body.text, /^【pi:handoff:kickoff】 # ship it/);
		assert.match(posted.body.text, /【交接进度文件】/, "首轮 kickoff 是文件指针（头由插件拼）");
		assert.equal(posted.body.text.includes(brief), false, "brief 正文不预注入首轮 token");
		const pointer = posted.body.text.match(/^  (.+)$/m)?.[1];
		assert.ok(pointer && fs.existsSync(pointer), "指针必须指向真的文件");
		assert.ok(fs.readFileSync(pointer, "utf8").includes(brief), "全文落盘");
		assert.equal(result.briefFile, pointer);
		assert.equal(result.kickoffMode, "pointer");
		// 窄令牌确实带上了（每个请求都是 Bearer）。
		assert.equal(hub.requests.every((request) => request.auth === "Bearer narrow-token"), true);

		assert.deepEqual(ledgerFiles(env), ["sess-1.json"]);
		const ledger = JSON.parse(
			fs.readFileSync(path.join(env.PI_CODING_AGENT_DIR, "state", "session-spawn", "spawns", "sess-1.json"), "utf8"),
		);
		assert.equal(ledger.cwd, cwd);
		assert.equal(ledger.source, "cli");
		assert.equal(ledger.kickoff, "posted");
		const audit = readAudit(env);
		assert.equal(audit.length, 1);
		assert.equal(audit[0].sessionId, "sess-1");
		assert.equal(audit[0].rc, 0);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A1b kind 映射：auto/handoff ⇒ auto，tool/cli/mailbox ⇒ tool", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		await spawn({ cwd, kickoff: longBrief("a"), source: "auto", allow: true }, { env });
		await spawn({ cwd, kickoff: longBrief("b"), source: "handoff", allow: true }, { env });
		await spawn({ cwd, kickoff: longBrief("c"), source: "mailbox", allow: true }, { env });
		await spawn({ cwd, kickoff: longBrief("d"), source: "tool" }, { env });
		const kinds = hub.requests.filter((request) => request.method === "POST").map((request) => request.body.kind);
		assert.deepEqual(kinds, ["auto", "auto", "tool", "tool"]);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A1c from：显式给才带；404 from_not_found ⇒ 不带 from 重试一次", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({
		handoff: (body) =>
			body.from
				? { status: 404, body: { error: { code: "from_not_found", message: "no such session" } } }
				: { status: 201, body: { id: "sess-unattached" } },
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const result = await spawn(
			{ cwd, kickoff: longBrief("with from"), source: "cli", from: "parent-abc" },
			{ env },
		);
		assert.equal(result.ok, true);
		assert.equal(result.sessionId, "sess-unattached");
		const posts = hub.requests.filter((request) => request.method === "POST");
		assert.equal(posts.length, 2, "from_not_found 只重试一次");
		assert.equal(posts[0].body.from, "parent-abc");
		assert.equal("from" in posts[1].body, false);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A1d old_busy（from 是本会话、正忙）⇒ 不带 from 重试一次，结果显式报 lineage 丢失", async () => {
	// 半实真场景：hub 代管的会话在轮内调 spawn_peer_session ⇒ hub 把 from 当「旧会话」，
	// 而它正在这一轮里 ⇒ 409 old_busy。丢掉 from 才能拉起平级会话（不换手）。
	const iso = makeIsolation();
	const hub = await startFakeHub({
		handoff: (body) =>
			body.from
				? { status: 409, body: { error: { code: "old_busy", message: "old session parent-abc is busy" } } }
				: { status: 201, body: { id: "sess-peer" } },
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const result = await spawn({ cwd, kickoff: longBrief("peer spawn"), source: "tool", from: "parent-abc" }, { env });
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.equal(result.sessionId, "sess-peer");
		assert.equal(result.lineage, "dropped:old_busy");
		const posts = hub.requests.filter((request) => request.method === "POST");
		assert.equal(posts.length, 2, "old_busy 只重试一次");
		assert.equal(posts[0].body.from, "parent-abc");
		assert.equal("from" in posts[1].body, false);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A1e old_busy 持续（对端真忙）⇒ 不无限重试，原码保留且可重试", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({
		handoff: () => ({ status: 409, body: { error: { code: "old_busy", message: "still busy" } } }),
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const result = await spawn({ cwd, kickoff: longBrief("busy peer"), source: "tool", from: "parent-abc" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "old_busy");
		assert.equal(result.retryable, true);
		assert.equal(hub.requests.filter((request) => request.method === "POST").length, 2, "去掉 from 后只再试一次");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A9a 200 命中 hub 幂等 ⇒ dedupe:true 且回同一个 id", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({
		handoff: () => ({ status: 200, body: { id: "sess-same", dedupe: true } }),
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const result = await spawn({ cwd, kickoff: longBrief("again"), source: "cli" }, { env });
		assert.equal(result.ok, true);
		assert.equal(result.sessionId, "sess-same");
		assert.equal(result.dedupe, true);
		assert.equal(result.kickoff, "posted");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A9b 429 too_many_live ⇒ reason + retryable:true", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({
		handoff: () => ({ status: 429, body: { error: { code: "too_many_live", message: "hub is full" } } }),
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const result = await spawn({ cwd, kickoff: longBrief("full"), source: "cli" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "too_many_live");
		assert.equal(result.retryable, true);
		assert.deepEqual(ledgerFiles(env), []);
		assert.deepEqual(readAudit(env), []);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A9c 409 session_locked ⇒ retryable:false（「别抢」）", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({
		handoff: () => ({ status: 409, body: { error: { code: "session_locked", message: "owned by another session" } } }),
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const result = await spawn({ cwd, kickoff: longBrief("locked"), source: "cli" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "session_locked");
		assert.equal(result.retryable, false);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A9d 409 prompt_rejected ⇒ 原码保留且 retryable:true", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({
		handoff: () => ({ status: 409, body: { error: { code: "prompt_rejected", message: "busy" } } }),
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const result = await spawn({ cwd, kickoff: longBrief("busy"), source: "cli" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "prompt_rejected");
		assert.equal(result.retryable, true);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A9e 400 brief_too_short ⇒ invalid_input（不是环境不可用）", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({
		handoff: () => ({ status: 400, body: { error: { code: "brief_too_short", message: "brief must be at least 40 chars" } } }),
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const result = await spawn({ cwd, kickoff: longBrief("short"), source: "cli" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "invalid_input");
		assert.equal(result.retryable, false);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A9f 旧 hub 回退也没有 /v1/handoff（404 端点）⇒ hub_too_old", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({
		handoff: () => ({ status: 404, body: { error: { code: "not_found", message: "no route /v1/handoff" } } }),
	});
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const result = await spawn({ cwd, kickoff: longBrief("old hub"), source: "cli" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "hub_too_old");
		assert.deepEqual(ledgerFiles(env), []);
		assert.deepEqual(readAudit(env), []);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A9g 401 / 坏 JSON ⇒ hub_unreachable", async () => {
	const iso = makeIsolation();
	const unauthorized = await startFakeHub({
		handoff: () => ({ status: 401, body: { error: { code: "unauthorized", message: "bad token" } } }),
	});
	const brokenJson = await startFakeHub({
		nonJson: ({ method, path: p }) => (method === "POST" && p === "/v1/handoff" ? { status: 201, text: "<html>login</html>" } : null),
	});
	try {
		const cwd = makeCwd(iso.root);
		const denied = await spawn(
			{ cwd, kickoff: longBrief("denied"), source: "cli" },
			{ env: { ...iso.env, PI_HUB_URL: unauthorized.url } },
		);
		assert.equal(denied.ok, false);
		assert.equal(denied.reason, "hub_unreachable");

		const garbled = await spawn(
			{ cwd, kickoff: longBrief("garbled"), source: "cli" },
			{ env: { ...iso.env, PI_HUB_URL: brokenJson.url } },
		);
		assert.equal(garbled.ok, false);
		assert.equal(garbled.reason, "hub_unreachable");
	} finally {
		await unauthorized.close();
		await brokenJson.close();
		iso.cleanup();
	}
});

test("hubSpawn 传输收敛：沿用超时信号；成功非 JSON / 401 ⇒ hub_unreachable（可重试）", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "narrow", tokenSource: "PI_HUB_TOKEN" };
	const seen = [];
	const garbled = await hubSpawn(endpoint, {
		cwd: "/p",
		brief: longBrief("garbled"),
		source: "cli",
		fetchImpl: async (url, init) => {
			seen.push({ url, init });
			return { ok: true, status: 201, text: async () => "<html>login</html>" };
		},
	});
	assert.equal(garbled.ok, false);
	assert.equal(garbled.reason, "hub_unreachable");
	assert.equal(garbled.retryable, true);
	assert.equal(seen.length, 1, "非 JSON 成功响应不重试");
	assert.equal(seen[0].url, "http://hub.example.test:6768/v1/sessions");
	assert.equal(seen[0].init.headers.authorization, "Bearer narrow");
	assert.equal(seen[0].init.headers["content-type"], "application/json");
	assert.equal(seen[0].init.signal instanceof AbortSignal, true, "HUB_TIMEOUT_MS 必须继续挂 AbortSignal");

	const denied = await hubSpawn(endpoint, {
		cwd: "/p",
		brief: longBrief("denied"),
		source: "cli",
		fetchImpl: async () => ({
			ok: false,
			status: 401,
			text: async () => JSON.stringify({ error: { code: "unauthorized", message: "bad token" } }),
		}),
	});
	assert.equal(denied.ok, false);
	assert.equal(denied.reason, "hub_unreachable");
	assert.equal(denied.retryable, true);
});

test("brief 短于 hub 的 40 字符下限 ⇒ invalid_input 且不 POST", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const result = await spawn({ cwd, kickoff: "too short", source: "cli" }, { env });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "invalid_input");
		assert.match(result.message, /40/);
		assert.deepEqual(
			hub.requests.map((request) => `${request.method} ${request.path}`),
			["GET /v1/handoff"],
			"探活照发，但绝不 POST 一条 hub 一定会 400 的 brief",
		);
		assert.deepEqual(ledgerFiles(env), []);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});


test("通用传输（当前 hub + 窄令牌）：GET /v1/sessions 探活 + POST /v1/sessions → POST /v1/sessions/:id/prompt", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({ generic: true });
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_HUB_TOKEN: "narrow-token" };
		const cwd = makeCwd(iso.root);
		const brief = longBrief("generic path");
		const result = await spawn({ cwd, kickoff: brief, source: "cli", goal: "go generic" }, { env });
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.equal(result.sessionId, "sess-1");
		assert.equal(result.kickoff, "posted");
		assert.deepEqual(
			hub.requests.map((r) => `${r.method} ${r.path}`),
			["GET /v1/sessions", "POST /v1/sessions", "POST /v1/sessions/sess-1/prompt"],
			"新路径只走通用 sessions API，不把 GET /v1/handoff 当唯一探活",
		);
		const create = hub.requests[1];
		assert.equal(create.body.cwd, cwd);
		assert.equal(typeof create.body.clientRequestId, "string", "create 带幂等键");
		const prompt = hub.requests[2];
		assert.match(prompt.body.text, /^【pi:handoff:kickoff】 # go generic/, "kickoff 文本与旧 hub 同形");
		assert.match(prompt.body.text, /【交接进度文件】/, "首轮正文是文件指针");
		assert.equal(prompt.body.text.includes(brief), false, "brief 正文不预注入");
		const pointer = prompt.body.text.match(/^  (.+)$/m)?.[1];
		assert.ok(pointer && fs.existsSync(pointer), "指针文件在盘上");
		assert.ok(fs.readFileSync(pointer, "utf8").includes(brief));
		assert.equal(typeof prompt.body.clientMessageId, "string", "prompt 带幂等键");
		assert.equal(hub.requests.every((r) => r.auth === "Bearer narrow-token"), true);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("旧 hub 回退（显式）：GET/POST 通用端点 404 ⇒ 回退 GET/POST /v1/handoff", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "narrow", tokenSource: "PI_HUB_TOKEN" };
	const { hubProbe } = await import("../src/transports/hub.mjs");
	const seenProbe = [];
	const probe = await hubProbe(endpoint, async (url) => {
		seenProbe.push(url);
		if (url.endsWith("/v1/sessions?live=1")) {
			return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: "not_found" } }) };
		}
		return { ok: true, status: 200, text: async () => JSON.stringify({ available: true, provider: "hub", mode: "rpc" }) };
	});
	assert.equal(probe.available, true);
	assert.equal(probe.legacy, true);
	assert.deepEqual(seenProbe, [
		"http://hub.example.test:6768/v1/sessions?live=1",
		"http://hub.example.test:6768/v1/handoff",
	]);

	const seenSpawn = [];
	const res = await hubSpawn(endpoint, {
		cwd: "/p",
		brief: longBrief("legacy fallback"),
		source: "cli",
		fetchImpl: async (url) => {
			seenSpawn.push(url);
			if (url.endsWith("/v1/sessions")) {
				return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: "not_found" } }) };
			}
			return { ok: true, status: 201, text: async () => JSON.stringify({ id: "legacy-1" }) };
		},
	});
	assert.equal(res.ok, true);
	assert.equal(res.sessionId, "legacy-1");
	assert.deepEqual(seenSpawn, [
		"http://hub.example.test:6768/v1/sessions",
		"http://hub.example.test:6768/v1/handoff",
	]);
});

test("通用传输错误映射：prompt 409 prompt_rejected ⇒ 可重试；create 400 cwd_missing ⇒ cwd_missing", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "t", tokenSource: "PI_HUB_TOKEN" };
	const rej = await hubSpawn(endpoint, {
		cwd: "/p",
		brief: longBrief("rejected"),
		source: "cli",
		fetchImpl: async (url) => {
			if (url.endsWith("/v1/sessions")) return { ok: true, status: 201, text: async () => JSON.stringify({ session: { id: "s1" } }) };
			return { ok: false, status: 409, text: async () => JSON.stringify({ error: { code: "prompt_rejected", message: "busy" } }) };
		},
	});
	assert.equal(rej.ok, false);
	assert.equal(rej.reason, "prompt_rejected");
	assert.equal(rej.retryable, true);

	const noCwd = await hubSpawn(endpoint, {
		cwd: "/nope",
		brief: longBrief("no cwd"),
		source: "cli",
		fetchImpl: async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: { code: "cwd_missing", message: "gone" } }) }),
	});
	assert.equal(noCwd.ok, false);
	assert.equal(noCwd.reason, "cwd_missing");
	assert.equal(noCwd.retryable, false);
});

test("当前 hub 窄令牌被 403 且 /v1/handoff 已删除（404）：以主端点 403 报错，不假装 hub_too_old 或当前可用面", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "narrow", tokenSource: "PI_HUB_TOKEN" };
	const seenProbe = [];
	const probe = await (await import("../src/transports/hub.mjs")).hubProbe(endpoint, async (url) => {
		seenProbe.push(url);
		if (url.endsWith("/v1/sessions?live=1")) {
			return { ok: false, status: 403, text: async () => JSON.stringify({ error: { code: "session_token_forbidden", message: "denied" } }) };
		}
		return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: "not_found", message: "no route /v1/handoff" } }) };
	});
	assert.equal(probe.available, false);
	assert.equal(probe.reason, "hub_unreachable", "403 权限拒绝不得被 legacy 缺失说成 hub_too_old");
	assert.match(probe.message, /GET \/v1\/sessions returned 403/);
	assert.deepEqual(seenProbe, [
		"http://hub.example.test:6768/v1/sessions?live=1",
		"http://hub.example.test:6768/v1/handoff",
	]);

	const seenSpawn = [];
	const res = await hubSpawn(endpoint, {
		cwd: "/p",
		brief: longBrief("current hub denied"),
		source: "cli",
		fetchImpl: async (url) => {
			seenSpawn.push(url);
			if (url.endsWith("/v1/sessions")) {
				return { ok: false, status: 403, text: async () => JSON.stringify({ error: { code: "session_token_forbidden", message: "denied" } }) };
			}
			return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: "not_found", message: "no route" } }) };
		},
	});
	assert.equal(res.ok, false);
	assert.equal(res.reason, "hub_unreachable");
	assert.match(res.message, /POST \/v1\/sessions returned 403/);
	assert.deepEqual(seenSpawn, [
		"http://hub.example.test:6768/v1/sessions",
		"http://hub.example.test:6768/v1/handoff",
	]);
});


test("A1 稳定操作键：同操作重试复用同一 key；改 cwd/goal/brief 均换新 key", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "t", tokenSource: "PI_HUB_TOKEN" };
	const seen = [];
	const fetchImpl = async (url, init) => {
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? {});
		seen.push({ url, body });
		if (url.endsWith("/v1/sessions")) {
			return { ok: true, status: 201, text: async () => JSON.stringify({ session: { id: "s1" }, dedupe: false }) };
		}
		return { ok: true, status: 200, text: async () => JSON.stringify({ disposition: "steered", dedupe: false }) };
	};
	const base = { cwd: "/tmp/proj-a", brief: longBrief("op key"), goal: "g", source: "cli" };
	for (const input of [
		base,
		{ ...base },
		{ ...base, cwd: "/tmp/proj-b" },
		{ ...base, goal: "g2" },
		{ ...base, brief: longBrief("op key v2") },
	]) {
		const res = await hubSpawn(endpoint, { ...input, fetchImpl });
		assert.equal(res.ok, true, JSON.stringify(res));
	}
	const creates = seen.filter((r) => r.url.endsWith("/v1/sessions")).map((r) => r.body.clientRequestId);
	const prompts = seen.filter((r) => r.url.endsWith("/prompt")).map((r) => r.body.clientMessageId);
	assert.equal(creates[0], creates[1], "同操作重试 create key 必须稳定");
	assert.equal(prompts[0], prompts[1], "同操作重试 prompt key 必须稳定");
	assert.equal(creates[0], prompts[0], "create/prompt 使用同一稳定操作键");
	assert.notEqual(creates[0], creates[2], "改 cwd 必须换键");
	assert.notEqual(creates[0], creates[3], "改 goal 必须换键");
	assert.notEqual(creates[0], creates[4], "改 brief 必须换键");
});

test("A1 create 成功 prompt 失败：结果区分已建会话与未投递；重试 prompt 复用 clientMessageId 不再建会话", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "t", tokenSource: "PI_HUB_TOKEN" };
	const seen = [];
	let promptAttempts = 0;
	const fetchImpl = async (url, init) => {
		seen.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? {}) });
		if (url.endsWith("/v1/sessions")) {
			return { ok: true, status: 201, text: async () => JSON.stringify({ session: { id: "sess-created" }, dedupe: false }) };
		}
		promptAttempts += 1;
		if (promptAttempts === 1) {
			return { ok: false, status: 503, text: async () => JSON.stringify({ error: { code: "internal", message: "prompt down" } }) };
		}
		return { ok: true, status: 200, text: async () => JSON.stringify({ disposition: "steered", dedupe: false }) };
	};
	const input = { cwd: "/tmp/proj-a", brief: longBrief("prompt retry"), goal: "g", source: "cli" };
	const first = await hubSpawn(endpoint, { ...input, fetchImpl });
	assert.equal(first.ok, false);
	assert.equal(first.sessionCreated, true, "必须明确告知 session 已创建");
	assert.equal(first.promptFailed, true, "必须明确告知 prompt 未投递");
	assert.equal(first.sessionId, "sess-created");
	assert.ok(first.operationKey);
	const retry = await hubSpawn(endpoint, { ...input, existingSessionId: "sess-created", fetchImpl });
	assert.equal(retry.ok, true, JSON.stringify(retry));
	const createCalls = seen.filter((r) => r.url.endsWith("/v1/sessions"));
	const promptCalls = seen.filter((r) => r.url.endsWith("/prompt"));
	assert.equal(createCalls.length, 1, "重试 prompt 绝不能再创建会话");
	assert.equal(promptCalls.length, 2);
	assert.equal(promptCalls[0].body.clientMessageId, promptCalls[1].body.clientMessageId, "重试 prompt 使用同一 clientMessageId");
	assert.equal(promptCalls[1].body.clientMessageId, first.operationKey);
});

test("A1 重放反馈：create/prompt 分别读 dedupe；只有 create 命中不算整个操作重放；旧端无字段不猜命中", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "t", tokenSource: "PI_HUB_TOKEN" };
	const run = async (createBody, promptBody) => {
		const fetchImpl = async (url) => {
			if (url.endsWith("/v1/sessions")) {
				return { ok: true, status: createBody.dedupe === true ? 200 : 201, text: async () => JSON.stringify(createBody) };
			}
			return { ok: true, status: 200, text: async () => JSON.stringify(promptBody) };
		};
		return hubSpawn(endpoint, { cwd: "/tmp/proj-a", brief: longBrief("dedupe split"), source: "cli", fetchImpl });
	};
	const both = await run({ session: { id: "s1" }, dedupe: true }, { dedupe: true });
	assert.equal(both.ok, true);
	assert.equal(both.createDedupe, true);
	assert.equal(both.promptDedupe, true);
	assert.equal(both.dedupe, true, "两阶段都命中才报整操作重放");
	const onlyCreate = await run({ session: { id: "s1" }, dedupe: true }, { dedupe: false });
	assert.equal(onlyCreate.createDedupe, true);
	assert.equal(onlyCreate.promptDedupe, false);
	assert.equal(onlyCreate.dedupe, false, "建会话命中不等于首条消息已投递");
	const oldServer = await run({ session: { id: "s1" } }, {});
	assert.equal(oldServer.createDedupe, false, "旧端缺重放字段不得猜命中");
	assert.equal(oldServer.promptDedupe, false);
	assert.equal(oldServer.dedupe, false);
});
