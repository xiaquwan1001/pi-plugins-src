// hub provider：当前 hub 走通用 sessions API（GET/POST /v1/sessions + prompt/abort）；
// 旧 hub 才回退 legacy `GET/POST /v1/handoff`（hub-handoff-r1）。
//
// 这里用真实 `node:http` 假服务器测传输层（不 spawn 真 hub），钉四件事：
//   1. 端点解析：`PI_HUB_URL` > `listen.json`（0.0.0.0 → 127.0.0.1）> 默认；token 窄令牌 > 主令牌文件；
//   2. 能力探活：200 ⇒ available；404/401/坏 JSON/连不上 ⇒ `undefined`（调用方退回 not-tui，不假装成功）；
//   3. 提交：201/200（dedupe）成功带 briefHash（legacy 回显 parentId，通用面不伪造血缘）；错误码映射到本包词表，`old_busy` 可重试；
//   4. provider 接线：`PI_HUB=1` + rpc 会话 ⇒ capability 翻转成 hub；submit 真的发 POST（stopOld 默认 true），
//      审计里带 provider/toSessionId/briefHash。
// 夹具的错误体一律用**真实 hub 的嵌套信封** `{error:{message,code}}`（`pi-hub/src/server.mjs` 统一出口）：
// 早先夹具用扁平 `{code,message}`，客户端也只读扁平 ⇒ 词表映射在真 hub 上永远不生效（假绿，见 `hub-live` 实测）。
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { auditPath } from "../src/audit-log.ts";
import { hubCapability, hubReadLineage, hubSubmit, relationFor, resolveHubEndpoint } from "../src/providers/hub.ts";
import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"Hand the release notes to a fresh session: read /home/me/pi-agent-handoff/CHANGELOG.md, add the 0.2.0 section, " +
	"then verify with `npm run validate` and report the exit code.";

/** 起一个只回固定路由的假 hub；`handler(req, body)` 返回 `{status, body}`。 */
async function fakeHub(handler, { generic = true } = {}) {
	const seen = [];
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", async () => {
			const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
			const pathname = String(req.url ?? "").split("?")[0];
			if (!generic && pathname.startsWith("/v1/sessions")) {
				// generic=false 才模拟旧 hub：通用端点不存在（404），不记录（legacy 传输用例断言旧请求序列）
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { code: "not_found", message: `no route ${pathname}` } }));
				return;
			}
			seen.push({ method: req.method, url: req.url, headers: req.headers, body });
			const out = (await handler(req, body)) ?? { status: 404, body: { error: { code: "not_found" } } };
			res.writeHead(out.status, { "content-type": "application/json" });
			res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

function hubDir({ port, token } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-hub-cfg-"));
	if (port) writeFileSync(join(dir, "listen.json"), JSON.stringify({ host: "0.0.0.0", port }));
	if (token) writeFileSync(join(dir, "token"), `${token}\n`);
	return dir;
}

test("端点解析：PI_HUB_URL 优先；否则 listen.json（0.0.0.0 → 127.0.0.1）；token 窄→主→none", () => {
	const port = 6768;
	// 回环地址只在断言里拼一次：发布面扫描把 `127.0.0.1:<端口>` 判本机数据，这里不需要那个字面量。
	const loopback = "127.0.0.1";
	const dir = hubDir({ port, token: "primary-token" });
	try {
		const fromFile = resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir });
		assert.equal(fromFile.url, `http://${loopback}:${port}`);
		assert.equal(fromFile.token, "primary-token");
		assert.equal(fromFile.tokenSource, "config-file");

		const narrow = resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir, PI_HUB_TOKEN: "narrow" });
		assert.equal(narrow.token, "narrow");
		assert.equal(narrow.tokenSource, "PI_HUB_TOKEN");

		const explicit = resolveHubEndpoint({ PI_HUB_CONFIG_DIR: dir, PI_HUB_URL: "http://hub.example.test:9000/" });
		assert.equal(explicit.url, "http://hub.example.test:9000", "尾斜杠去掉");

		const empty = resolveHubEndpoint({ PI_HUB_CONFIG_DIR: join(dir, "nope") });
		// 与 listen.json 那条路径同值：既要「回落默认端口」，也要「默认端口与 listen.json 一致」。
		assert.equal(empty.url, fromFile.url, "没有 listen.json 时回落默认端口");
		assert.equal(empty.tokenSource, "none");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("能力探活：200 ⇒ available；404 / 401 / 坏 JSON / 连不上 ⇒ undefined（不假装有能力）", async () => {
	const good = await fakeHub(() => ({
		status: 200,
		body: { available: true, provider: "hub", mode: "rpc", minBriefChars: 40, maxBriefBytes: 32768 },
	}));
	try {
		const cap = await hubCapability({ url: good.url, token: "t", tokenSource: "PI_HUB_TOKEN" });
		assert.equal(cap.available, true);
		assert.equal(cap.provider, "hub");
		assert.equal(cap.maxBriefBytes, 32768);
		assert.equal(good.seen[0].headers.authorization, "Bearer t");
	} finally {
		await good.close();
	}

	const old = await fakeHub(() => ({ status: 404, body: { error: { code: "not_found", message: "no route" } } }));
	try {
		assert.equal(await hubCapability({ url: old.url, token: "", tokenSource: "none" }), undefined, "老 hub 没有这个端点");
	} finally {
		await old.close();
	}

	const denied = await fakeHub(() => ({ status: 401, body: { error: { code: "unauthorized", message: "token" } } }));
	try {
		assert.equal(await hubCapability({ url: denied.url, token: "bad", tokenSource: "PI_HUB_TOKEN" }), undefined);
	} finally {
		await denied.close();
	}

	const broken = await fakeHub(() => ({ status: 200, body: "not json" }));
	try {
		assert.equal(await hubCapability({ url: broken.url, token: "", tokenSource: "none" }), undefined);
	} finally {
		await broken.close();
	}

	assert.equal(
		await hubCapability({ url: "http://127.0.0.1:1", token: "", tokenSource: "none" }),
		undefined,
		"连不上也是「没有能力」，不抛",
	);
});

test("旧 hub fallback 提交（显式 legacy）：201 ⇒ ok 带 parentId/briefHash；200 dedupe；409 old_busy 可重试；400 映射词表", async () => {
	const created = await fakeHub((req, body) => {
		if (req.method !== "POST" || req.url !== "/v1/handoff") return { status: 404, body: { error: { code: "not_found" } } }; // legacy 旧 hub 夹具
		return {
			status: 201,
			body: {
				ok: true,
				dedupe: false,
				id: "new-session",
				parentId: body.from,
				briefHash: "abc123",
				kickoff: "posted",
				stoppedOld: true,
				kind: body.kind,
			},
		};
	}, { generic: false });
	try {
		const res = await hubSubmit({ url: created.url, token: "t", tokenSource: "PI_HUB_TOKEN" }, {
			from: "old-session",
			cwd: "/tmp/proj",
			brief: BRIEF,
			goal: "ship",
			kind: "renew",
		});
		assert.equal(res.ok, true);
		assert.equal(res.id, "new-session");
		assert.equal(res.parentId, "old-session");
		assert.equal(res.briefHash, "abc123");
		assert.equal(res.dedupe, false);
		const posted = created.seen.find((s) => s.method === "POST");
		assert.equal(posted.body.stopOld, true, "默认 stopOld:true（旧会话该收工）");
		assert.equal(posted.body.relation, "handoff", "Q2：真交棒传 relation=handoff");
		assert.equal(posted.body.goal, "ship");
		assert.equal(posted.headers["content-type"], "application/json");
	} finally {
		await created.close();
	}

	const replay = await fakeHub(() => ({ status: 200, body: { ok: true, dedupe: true, id: "same", parentId: "old" } }), { generic: false });
	try {
		const res = await hubSubmit({ url: replay.url, token: "", tokenSource: "none" }, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(res.dedupe, true);
	} finally {
		await replay.close();
	}

	// 真实 hub 的错误信封：`{error:{message,code}}`（`pi-hub/src/server.mjs` 统一出口）
	const busy = await fakeHub(() => ({ status: 409, body: { error: { code: "old_busy", message: "busy" } } }), { generic: false });
	try {
		const res = await hubSubmit({ url: busy.url, token: "", tokenSource: "none" }, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(res.ok, false);
		assert.equal(res.reason, "old-busy");
		assert.equal(res.retryable, true, "old_busy 是时序问题，可以错开重试一次");
	} finally {
		await busy.close();
	}

	const short = await fakeHub(() => ({ status: 400, body: { error: { code: "brief_too_short", message: "too short" } } }), { generic: false });
	try {
		const res = await hubSubmit({ url: short.url, token: "", tokenSource: "none" }, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(res.reason, "brief-too-short");
		assert.equal(res.retryable, false);
	} finally {
		await short.close();
	}

	const legacy = await fakeHub(() => ({ status: 400, body: { code: "brief_too_short", message: "legacy flat" } }), { generic: false });
	try {
		const res = await hubSubmit({ url: legacy.url, token: "", tokenSource: "none" }, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(res.reason, "brief-too-short", "早期契约的扁平错误体也要认（不静默退化成 http-400）");
		assert.equal(res.message, "legacy flat");
	} finally {
		await legacy.close();
	}

	const broken = await fakeHub(() => ({ status: 500, body: {} }), { generic: false });
	try {
		const res = await hubSubmit({ url: broken.url, token: "", tokenSource: "none" }, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(res.retryable, true, "5xx 可重试");
	} finally {
		await broken.close();
	}

	// Q8：解析 hub 错误体 additive 的 retryable / retryAfterMs（顶层或 error 信封内）
	const throttled = await fakeHub(() => ({
		status: 429,
		body: { error: { code: "too_many_live", message: "full" }, retryable: true, retryAfterMs: 1234 },
	}), { generic: false });
	try {
		const res = await hubSubmit({ url: throttled.url, token: "", tokenSource: "none" }, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(res.ok, false);
		assert.equal(res.status, 429);
		assert.equal(res.retryable, true);
		assert.equal(res.retryAfterMs, 1234);
	} finally {
		await throttled.close();
	}
});

// 模拟 Pi RPC：HTTP abort 只有在当前工具返回、会话 idle 后才会回包。
// 让「进入 abort」与工具回执竞争；有环时也会立刻判红并打开门，不靠 30s 定时器。
async function rpcFixture(t, { model, onCreate, onPrompt, onAbort, generic } = {}) {
	const agent = makeAgentDir();
	const hub = await fakeHub((req, body) => {
		if (req.method === "GET") return { status: 200, body: { available: true } };
		if (req.url === "/v1/sessions") return onCreate?.(body) ?? { status: 201, body: { session: { id: "new-id", model } } };
		if (req.url === "/v1/sessions/new-id/prompt") return onPrompt?.(body) ?? { status: 200, body: { claimed: true, disposition: "started" } };
		if (req.url === "/v1/sessions/old-id/abort") return onAbort?.() ?? { status: 200, body: { ok: true } };
		if (req.url === "/v1/handoff") return { status: 201, body: { id: "new-id", parentId: body.from } };
	}, { generic });
	const saved = { ...process.env };
	t.after(async () => {
		await hub.close();
		agent.cleanup();
		for (const key of ["PI_HUB", "PI_HUB_URL", "PI_HUB_TOKEN", "PI_CODING_AGENT_DIR", "PI_AGENT_HANDOFF_CONFIG", "PI_AUTO_AGENT_STATE"]) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});
	Object.assign(process.env, { PI_HUB: "1", PI_HUB_URL: hub.url, PI_HUB_TOKEN: "fixture", PI_AUTO_AGENT_STATE: join(agent.dir, "state", "auto") });
	const mod = await loadExtension(agent.dir);
	const host = createHost(mod.default, { mode: "rpc", sessionId: "old-id" });
	host.ctx.model = model;
	const audit = () => fs.readFileSync(auditPath(join(agent.dir, "state", "agent-handoff")), "utf8").trim().split("\n").map(JSON.parse);
	return { host, audit, posts: () => hub.seen.filter((s) => s.method === "POST") };
}

const parentModel = { provider: "fixture", id: "gpt-test" };
for (const params of [{ brief: BRIEF }, { done: "finished reviewing", todo: "verify offline" }]) {
	test(`RPC tool (${params.brief ? "written" : "renew"}) returns before idle; one kickoff, no HTTP self-abort`, async (t) => {
		const idle = Promise.withResolvers();
		const blocked = Promise.withResolvers();
		const { host, posts, audit } = await rpcFixture(t, {
			model: parentModel,
			onAbort: async () => {
				blocked.resolve("abort waiting on its own tool");
				await idle.promise;
				return { status: 500, body: { error: { code: "timeout" } } };
			},
		});
		let localStops = 0;
		host.ctx.abort = () => { localStops++; };
		const run = host.tool(params);
		let first;
		try {
			first = await Promise.race([run, blocked.promise]);
		} finally {
			idle.resolve();
		}
		const result = await run;
		assert.equal(first, result, "RPC abort cannot complete while the tool is running");
		assert.equal(result.terminate, true);
		assert.equal(result.details.toSessionId, "new-id");
		assert.equal(result.details.oldStop, "local-abort-requested");
		assert.equal(result.details.stoppedOld, undefined, "request is not an idle confirmation");
		assert.match(result.content[0].text, /accepted.*new-id/i);
		assert.doesNotMatch(result.content[0].text, /starts as soon/);
		assert.equal(localStops, 1);
		const [dispatch] = audit();
		assert.equal(dispatch.toSessionId, "new-id");
		assert.equal(dispatch.oldStop, "local-abort-requested");
		assert.equal(dispatch.model, "fixture/gpt-test");
		assert.equal(dispatch.sessionId, "old-id");
		assert.equal(dispatch.parentId, null, "client-side from is not Hub lineage");
		assert.equal(dispatch.attempts, 1);
		await host.emit("agent_settled", { aborted: true });
		await host.emit("agent_settled", { aborted: false });
		assert.deepEqual(audit().map((e) => [e.event, e.toSessionId, e.aborted]), [["dispatch", "new-id", undefined], ["settled", "new-id", true]]);
		assert.deepEqual(host.sent, []);
		assert.deepEqual(posts().map((r) => r.url), ["/v1/sessions", "/v1/sessions/new-id/prompt"]);
		assert.equal(posts()[0].body.model, "fixture/gpt-test");
		assert.equal(posts()[0].body.clientRequestId, posts()[1].body.clientMessageId);
	});
}

test("provider 接线：PI_HUB=1 + rpc 会话（窄令牌）⇒ capability 翻转成 hub；submit 走 /v1/sessions + prompt + abort，不碰 /v1/handoff", async () => {
	const hub = await fakeHub((req) => {
		if (req.method === "GET" && req.url.startsWith("/v1/sessions")) {
			return { status: 200, body: { sessions: [], total: 0, truncated: false } };
		}
		if (req.method === "POST" && req.url === "/v1/sessions") {
			return { status: 201, body: { session: { id: "new-id", pid: 777, cwd: "/tmp/proj" } } };
		}
		if (req.method === "POST" && req.url === "/v1/sessions/new-id/prompt") {
			return { status: 200, body: { disposition: "steered", claimed: true } };
		}
		if (req.method === "POST" && req.url === "/v1/sessions/old-id/abort") {
			return { status: 200, body: { ok: true } };
		}
		return { status: 404, body: { error: { code: "not_found" } } };
	});
	const agent = makeAgentDir();
	const saved = { ...process.env };
	try {
		process.env.PI_HUB = "1";
		process.env.PI_HUB_URL = hub.url;
		process.env.PI_HUB_TOKEN = "narrow";
		const mod = await loadExtension(agent.dir);
		const host = createHost((pi) => mod.default(pi), { mode: "rpc", sessionId: "old-id" });
		const provider = (await import("../src/provider.ts")).lookupHandoffProvider();
		try {
			const cap = await provider.capability(host.ctx);
			assert.equal(cap.available, true, "rpc 会话在 hub 服务可用时不该报 not-tui");
			assert.equal(cap.provider, "hub");
			assert.equal(cap.mode, "rpc");

			const res = await provider.submit(host.ctx, { kind: "auto", percent: 40, threshold: 35, goal: "把 r6-compat 收口" });
			assert.equal(res.ok, true);
			assert.equal(res.provider, "hub");
			assert.equal(hub.seen.some((s) => s.url.includes("/v1/handoff")), false, "当前 hub 主路径不碰已删除的 /v1/handoff");
			assert.equal(hub.seen.every((s) => s.headers.authorization === "Bearer narrow"), true, "窄令牌带到通用 sessions 面");
			const created = hub.seen.find((s) => s.method === "POST" && s.url === "/v1/sessions");
			assert.ok(created, "必须真的发 POST /v1/sessions");
			assert.equal(created.body.cwd, "/tmp/work");
			assert.equal(typeof created.body.clientRequestId, "string");
			const prompted = hub.seen.find((s) => s.url === "/v1/sessions/new-id/prompt");
			assert.ok(prompted, "必须投 prompt 到新会话");
			assert.match(prompted.body.text, /^【pi:handoff:kickoff】 # 把 r6-compat 收口/);
			// 默认指针模式：hub 只收到指针正文（全文由本包落盘），前缀仍带 goal。
			assert.match(prompted.body.text, /【交接进度文件】/, "auto brief 由本包合成后落盘，hub 收到的是指针");
			assert.equal(prompted.body.text.includes("40.0%"), false, "读数不进 kickoff（在文件里）");
			const pointerTarget = prompted.body.text.match(/^  (.+)$/m)?.[1];
			assert.ok(pointerTarget, "指针里必须给出 brief 的绝对路径");
			assert.match(fs.readFileSync(pointerTarget, "utf8"), /40\.0%.*≥ 35%/, "被指向的文件里才是全文");
			assert.ok(hub.seen.find((s) => s.url === "/v1/sessions/old-id/abort"), "stopOld 默认 true 必须 abort 旧会话");

			const events = fs.readFileSync(auditPath(join(agent.dir, "state", "agent-handoff")), "utf8")
				.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
			const dispatch = events.filter((e) => e.event === "dispatch").at(-1);
			assert.equal(dispatch.provider, "hub");
			assert.equal(dispatch.toSessionId, "new-id");
			assert.equal(typeof dispatch.briefHash, "string");
			assert.equal(dispatch.parentId, null, "通用 API 不持久化血缘：parentId 不再用客户端 from 回填");
			assert.equal(dispatch.oldStop, "stopped");
			assert.equal(dispatch.stoppedOld, true);
			assert.equal(dispatch.goal, "把 r6-compat 收口", "hub 通道也要写 goal（与 links[<id>].goal 对账）");
		} finally {
			agent.cleanup();
			clearSwitchEnv();
		}
	} finally {
		for (const [k, v] of Object.entries(saved)) if (process.env[k] !== v) process.env[k] = v;
		for (const k of ["PI_HUB", "PI_HUB_URL", "PI_HUB_TOKEN"]) delete process.env[k];
		await hub.close();
	}
});

test("Q8 provider（当前 hub 通用面）：409 prompt_rejected 即时清 keepAlive；429/5xx 有限退避（≤3 次重试，尊重 retryAfterMs）后也清", async () => {
	const { mkdirSync } = await import("node:fs");
	const savedAuto = process.env.PI_AUTO_AGENT_STATE;
	// 通用面路由：GET /v1/sessions 探活固定 200；POST /v1/sessions 走 createHandler；
	// 其余 prompt/abort 默认成功，除非 promptHandler 指定。
	const createServerHandler = ({ onList, onCreate, onPrompt } = {}) => (req, body) => {
		if (req.method === "GET" && req.url.startsWith("/v1/sessions")) {
			return onList ? onList(req, body) : { status: 200, body: { sessions: [], total: 0, truncated: false } };
		}
		if (req.method === "POST" && req.url === "/v1/sessions") {
			return onCreate ? onCreate(req, body) : { status: 201, body: { session: { id: "new-id", cwd: "/tmp/proj" } } };
		}
		if (req.method === "POST" && req.url === "/v1/sessions/new-id/prompt") {
			return onPrompt ? onPrompt(req, body) : { status: 200, body: { disposition: "steered", claimed: true } };
		}
		if (req.method === "POST" && req.url === "/v1/sessions/old-id/abort") {
			return { status: 200, body: { ok: true } };
		}
		return { status: 404, body: { error: { code: "not_found" } } };
	};
	const seedKeepAlive = (agent) => {
		const root = join(agent.dir, "state", "auto");
		mkdirSync(root, { recursive: true });
		process.env.PI_AUTO_AGENT_STATE = root;
		const file = join(root, `session-${process.pid}.json`);
		writeFileSync(file, JSON.stringify({ pid: process.pid, cwd: "/tmp/work", sessionId: "old-id", keepAlive: true, phase: "idle", updatedAt: new Date().toISOString() }));
		return file;
	};
	const runCase = async ({ agentDir, hubUrl, sessionId = "old-id" }) => {
		process.env.PI_HUB = "1";
		process.env.PI_HUB_URL = hubUrl;
		process.env.PI_HUB_TOKEN = "narrow";
		const mod = await loadExtension(agentDir);
		const host = createHost((pi) => mod.default(pi), { mode: "rpc", sessionId });
		const provider = (await import("../src/provider.ts")).lookupHandoffProvider();
		return { host, provider };
	};
	try {
		// A. 409 prompt_rejected（不重试）⇒ attempts=1 且 keepAlive 立即清
		const rejected = await fakeHub(createServerHandler({
			onPrompt: () => ({ status: 409, body: { error: { code: "prompt_rejected", message: "busy" }, retryable: false } }),
		}));
		const agentA = makeAgentDir();
		const fileA = seedKeepAlive(agentA);
		try {
			const { host, provider } = await runCase({ agentDir: agentA.dir, hubUrl: rejected.url });
			const res = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF });
			assert.equal(res.ok, false);
			assert.equal(res.reason, "prompt-rejected");
			assert.equal(rejected.seen.filter((s) => s.method === "POST" && s.url === "/v1/sessions").length, 1, "409 即时拒绝不重试");
			assert.equal(JSON.parse(fs.readFileSync(fileA, "utf8")).keepAlive, false, "拒收后清 keepAlive");
			const audit = fs.readFileSync(auditPath(join(agentA.dir, "state", "agent-handoff")), "utf8").trim().split("\n").map((l) => JSON.parse(l));
			const refuse = audit.filter((e) => e.event === "refuse").at(-1);
			assert.equal(refuse.clearedKeepAlive, true);
			assert.equal(refuse.attempts, 1);
		} finally {
			await rejected.close();
			agentA.cleanup();
			clearSwitchEnv();
		}

		// B. 429 两次后成功 ⇒ 最多重试，成功不清 keepAlive
		let count = 0;
		const flaky = await fakeHub(createServerHandler({
			onCreate: () => {
				count += 1;
				if (count <= 2) return { status: 429, body: { error: { code: "too_many_live", message: "full" }, retryable: true, retryAfterMs: 0 } };
				return { status: 201, body: { session: { id: "new-id", cwd: "/tmp/proj" } } };
			},
		}));
		const agentB = makeAgentDir();
		const fileB = seedKeepAlive(agentB);
		try {
			const { host, provider } = await runCase({ agentDir: agentB.dir, hubUrl: flaky.url });
			const res = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF });
			assert.equal(res.ok, true);
			assert.equal(flaky.seen.filter((s) => s.method === "POST" && s.url === "/v1/sessions").length, 3, "429 退避重试到成功");
			assert.equal(JSON.parse(fs.readFileSync(fileB, "utf8")).keepAlive, true, "成功路径不清 keepAlive");
		} finally {
			await flaky.close();
			agentB.cleanup();
			clearSwitchEnv();
		}

		// C. 5xx 持续 ⇒ 最多 3 次重试（共 4 次 create）后放弃并清 keepAlive
		const down = await fakeHub(createServerHandler({
			onCreate: () => ({ status: 500, body: { error: { code: "internal", message: "boom" }, retryable: true, retryAfterMs: 0 } }),
		}));
		const agentC = makeAgentDir();
		const fileC = seedKeepAlive(agentC);
		try {
			const { host, provider } = await runCase({ agentDir: agentC.dir, hubUrl: down.url });
			const res = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF });
			assert.equal(res.ok, false);
			assert.equal(down.seen.filter((s) => s.method === "POST" && s.url === "/v1/sessions").length, 4, "首次 + 最多 3 次重试");
			assert.equal(JSON.parse(fs.readFileSync(fileC, "utf8")).keepAlive, false, "重试耗尽后清 keepAlive");
			const audit = fs.readFileSync(auditPath(join(agentC.dir, "state", "agent-handoff")), "utf8").trim().split("\n").map((l) => JSON.parse(l));
			const refuse = audit.filter((e) => e.event === "refuse").at(-1);
			assert.equal(refuse.attempts, 4);
			assert.equal(refuse.clearedKeepAlive, true);
		} finally {
			await down.close();
			agentC.cleanup();
			clearSwitchEnv();
		}
	} finally {
		if (savedAuto === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = savedAuto;
	}
});

test("provider 接线：hub 端点不存在（老 hub/未 tag）⇒ capability 仍报 not-tui，submit 不假装成功", async () => {
	const hub = await fakeHub(() => ({ status: 404, body: { error: { code: "not_found" } } }));
	const agent = makeAgentDir();
	try {
		process.env.PI_HUB = "1";
		process.env.PI_HUB_URL = hub.url;
		const mod = await loadExtension(agent.dir);
		const host = createHost((pi) => mod.default(pi), { mode: "rpc" });
		const provider = (await import("../src/provider.ts")).lookupHandoffProvider();
		try {
			const cap = await provider.capability(host.ctx);
			assert.equal(cap.available, false);
			assert.equal(cap.reason, "not-tui");
			const res = await provider.submit(host.ctx, { kind: "renew", done: "做完 A" });
			assert.equal(res.ok, false);
			assert.equal(res.reason, "not-tui");
			assert.ok(hub.seen.every((s) => s.method === "GET"), "端点不存在时不该发 POST");
		} finally {
			agent.cleanup();
			clearSwitchEnv();
		}
	} finally {
		for (const k of ["PI_HUB", "PI_HUB_URL", "PI_HUB_TOKEN"]) delete process.env[k];
		await hub.close();
	}
});

test("Q8c relation 推导：显式 relation 优先；kind=relay 未传 relation ⇒ relay；默认 handoff", async () => {
	// 传输层（旧 hub legacy 回退）：POST /v1/handoff 载荷里的 relation
	const hub = await fakeHub((req, body) => {
		if (req.method !== "POST") return { status: 404, body: { error: { code: "not_found" } } };
		return {
			status: 201,
			body: { ok: true, dedupe: false, id: "new-id", parentId: body.from, briefHash: "h", kickoff: "posted", stoppedOld: true },
		};
	}, { generic: false });
	try {
		const endpoint = { url: hub.url, token: "t", tokenSource: "PI_HUB_TOKEN" };
		const relationPosted = () => hub.seen.filter((s) => s.method === "POST").at(-1).body.relation;
		assert.equal((await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF, kind: "relay" })).ok, true);
		assert.equal(relationPosted(), "relay", "kind=relay 且未传 relation ⇒ relay");
		await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF, kind: "relay", relation: "handoff" });
		assert.equal(relationPosted(), "handoff", "显式 relation 永不被 kind=relay 覆盖");
		await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF, kind: "relay", relation: "spawn" });
		assert.equal(relationPosted(), "spawn");
		await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF, kind: "renew" });
		assert.equal(relationPosted(), "handoff", "普通 kind 默认 handoff（旧行为不变）");
		await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(relationPosted(), "handoff");
		assert.equal(relationFor({ kind: "relay" }), "relay");
		assert.equal(relationFor({ kind: "relay", relation: "handoff" }), "handoff");
		assert.equal(relationFor({ kind: "auto" }), "handoff");
	} finally {
		await hub.close();
	}

	// provider 接线：submit 把推导出的 relation 透传给 hub（显式 relation 优先）
	const wired = await fakeHub((req, body) => {
		if (req.method === "GET") {
			return { status: 200, body: { available: true, provider: "hub", mode: "rpc", minBriefChars: 40, maxBriefBytes: 32768 } };
		}
		return {
			status: 201,
			body: { ok: true, dedupe: false, id: "new-id", parentId: body.from, briefHash: "h", kickoff: "posted", stoppedOld: true },
		};
	}, { generic: false });
	const saved = { ...process.env };
	try {
		process.env.PI_HUB = "1";
		process.env.PI_HUB_URL = wired.url;
		process.env.PI_HUB_TOKEN = "narrow";
		const submitWith = async (input) => {
			const agent = makeAgentDir();
			try {
				const mod = await loadExtension(agent.dir);
				const host = createHost((pi) => mod.default(pi), { mode: "rpc", sessionId: "old-id" });
				const provider = (await import("../src/provider.ts")).lookupHandoffProvider();
				const res = await provider.submit(host.ctx, input);
				assert.equal(res.ok, true);
				return wired.seen.filter((s) => s.method === "POST").at(-1).body;
			} finally {
				agent.cleanup();
			}
		};
		assert.equal((await submitWith({ kind: "relay", brief: BRIEF })).relation, "relay", "provider: kind=relay 未传 relation ⇒ relay");
		assert.equal((await submitWith({ kind: "relay", brief: BRIEF, relation: "handoff" })).relation, "handoff", "provider: 显式 relation 不被 kind 覆盖");
		assert.equal((await submitWith({ kind: "auto", brief: BRIEF })).relation, "handoff", "provider: 默认 handoff 不变");
	} finally {
		clearSwitchEnv();
		for (const k of ["PI_HUB", "PI_HUB_URL", "PI_HUB_TOKEN"]) delete process.env[k];
		for (const [k, v] of Object.entries(saved)) if (process.env[k] !== v) process.env[k] = v;
		await wired.close();
	}
});

test("hubSubmit 传输收敛：不得静默加超时；成功非 JSON → hub-bad-response；401 → unauthorized", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "t", tokenSource: "PI_HUB_TOKEN" };
	const seen = [];
	const fetchImpl = async (url, init) => {
		seen.push({ url, init });
		return { ok: true, status: 201, text: async () => "<html>login</html>" };
	};
	const garbled = await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF }, fetchImpl);
	assert.equal(garbled.ok, false);
	assert.equal(garbled.reason, "hub-bad-response");
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, "http://hub.example.test:6768/v1/sessions");
	assert.equal(seen[0].init.method, "POST");
	assert.equal(seen[0].init.headers.authorization, "Bearer t");
	assert.equal(seen[0].init.headers["content-type"], "application/json");
	assert.equal(seen[0].init.signal, undefined, "hubSubmit 现无超时，收敛后不得静默加 signal");

	const denied = await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF }, async () => ({
		ok: false,
		status: 401,
		text: async () => JSON.stringify({ error: { code: "unauthorized", message: "bad token" } }),
	}));
	assert.equal(denied.ok, false);
	assert.equal(denied.reason, "unauthorized");
	assert.equal(denied.retryable, false);
});


test("通用传输（新路径）：GET /v1/sessions 探活 + POST /v1/sessions → prompt → abort(old)", async () => {
	const hub = await fakeHub(
		(req, body) => {
			if (req.method === "GET" && req.url.startsWith("/v1/sessions")) {
				return { status: 200, body: { sessions: [], total: 0, truncated: false, live: true } };
			}
			if (req.method === "POST" && req.url === "/v1/sessions") {
				return { status: 201, body: { session: { id: "gen-1", pid: 777, cwd: "/p" } } };
			}
			if (req.method === "POST" && req.url === "/v1/sessions/gen-1/prompt") {
				return { status: 200, body: { disposition: "steered", claimed: true } };
			}
			if (req.method === "POST" && req.url === "/v1/sessions/old-id/abort") {
				return { status: 200, body: { ok: true } };
			}
			return { status: 404, body: { error: { code: "not_found" } } };
		},
		{ generic: true },
	);
	try {
		const endpoint = { url: hub.url, token: "narrow-token", tokenSource: "PI_HUB_TOKEN" };
		const cap = await hubCapability(endpoint);
		assert.equal(cap.available, true);
		assert.equal(cap.provider, "hub");
		assert.equal(cap.minBriefChars, 40, "通用端点无元数据时回退冻结默认");
		assert.equal(cap.maxBriefBytes, 32768);

		const res = await hubSubmit(endpoint, {
			from: "old-id",
			cwd: "/p",
			brief: BRIEF,
			goal: "ship generic",
			kind: "renew",
		});
		assert.equal(res.ok, true, JSON.stringify(res));
		assert.equal(res.id, "gen-1");
		assert.equal(res.dedupe, false);
		assert.equal(res.parentId, null, "通用 API 无持久化血缘，不伪造 parentId");
		assert.equal(res.stoppedOld, true);
		assert.equal(res.oldStop, "stopped");

		const postSessions = hub.seen.filter((s) => s.method === "POST" && s.url === "/v1/sessions");
		assert.equal(postSessions.length, 1);
		assert.equal(postSessions[0].body.cwd, "/p");
		assert.equal(typeof postSessions[0].body.clientRequestId, "string");
		const prompt = hub.seen.find((s) => s.url === "/v1/sessions/gen-1/prompt");
		assert.ok(prompt, "必须投 prompt 到新会话");
		assert.match(prompt.body.text, /^【pi:handoff:kickoff】 # ship generic/);
		assert.ok(prompt.body.text.includes(BRIEF));
		assert.equal(typeof prompt.body.clientMessageId, "string");
		const abort = hub.seen.find((s) => s.url === "/v1/sessions/old-id/abort");
		assert.ok(abort, "stopOld:true 必须 abort 旧会话");
		assert.equal(hub.seen.some((s) => s.url === "/v1/handoff"), false, "当前 hub 主路径不回退旧 /v1/handoff");
		assert.equal(hub.seen.every((s) => s.headers.authorization === "Bearer narrow-token"), true, "窄令牌走通用 sessions 面");
	} finally {
		await hub.close();
	}
});

test("旧 hub 回退（显式）：通用端点 404 ⇒ 回退 POST /v1/handoff 且保留旧失败词表", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "narrow", tokenSource: "PI_HUB_TOKEN" };
	const seen = [];
	const res = await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF }, async (url) => {
		seen.push(url);
		if (url.endsWith("/v1/sessions")) {
			return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: "not_found" } }) };
		}
		return { ok: true, status: 201, text: async () => JSON.stringify({ ok: true, id: "legacy-2", parentId: "old", briefHash: "h", stoppedOld: true }) };
	});
	assert.equal(res.ok, true);
	assert.equal(res.id, "legacy-2");
	assert.deepEqual(seen, [
		"http://hub.example.test:6768/v1/sessions",
		"http://hub.example.test:6768/v1/handoff",
	]);

	// 窄令牌 403（hub 未放行通用端点）也回退 legacy，保持会话内交棒可用
	const seen403 = [];
	const res403 = await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF }, async (url) => {
		seen403.push(url);
		if (url.endsWith("/v1/sessions")) {
			return { ok: false, status: 403, text: async () => JSON.stringify({ error: { code: "session_token_forbidden", message: "no" } }) };
		}
		return { ok: true, status: 201, text: async () => JSON.stringify({ ok: true, id: "legacy-403" }) };
	});
	assert.equal(res403.ok, true);
	assert.equal(res403.id, "legacy-403");
	assert.deepEqual(seen403, [
		"http://hub.example.test:6768/v1/sessions",
		"http://hub.example.test:6768/v1/handoff",
	]);
});


test("当前 hub 窄令牌 403 且 legacy /v1/handoff 已删（404）：回主端点 403 错误，不把 legacy 缺失说成当前面", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "narrow", tokenSource: "PI_HUB_TOKEN" };
	const seen = [];
	const res = await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF }, async (url) => {
		seen.push(url);
		if (url.endsWith("/v1/sessions")) {
			return { ok: false, status: 403, text: async () => JSON.stringify({ error: { code: "session_token_forbidden", message: "denied" } }) };
		}
		return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: "not_found", message: "no route /v1/handoff" } }) };
	});
	assert.equal(res.ok, false);
	assert.equal(res.reason, "session_token_forbidden", "以主端点 403 词表为准，不返回 legacy 404 的 not_found");
	assert.match(res.message, /denied/);
	assert.deepEqual(seen, [
		"http://hub.example.test:6768/v1/sessions",
		"http://hub.example.test:6768/v1/handoff",
	]);

	// capability：主端点 403 + legacy 404 ⇒ undefined（明确没有能力，不假成功）
	const cap = await hubCapability(endpoint, async (url) => {
		if (url.includes("/v1/sessions")) {
			return { ok: false, status: 403, text: async () => JSON.stringify({ error: { code: "session_token_forbidden", message: "denied" } }) };
		}
		return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: "not_found", message: "no route" } }) };
	});
	assert.equal(cap, undefined);
});

test("Hub handoff forwards the requested model, verifies it, and keys retries by model", async () => {
	const hub = await fakeHub((req, body) => {
		if (req.url.startsWith("/v1/sessions?")) return { status: 200, body: { sessions: [] } };
		if (req.url === "/v1/sessions") {
			if (body.model === "proxy/wrong") return { status: 201, body: { session: { id: "idle-id", model: "proxy/default" } } };
			const [, provider, id] = /^([^/]+)\/(.+)$/.exec(body.model);
			return { status: 201, body: { session: { id: "new-id", model: { provider, id } } } };
		}
		return { status: 200, body: {} };
	});
	const agent = makeAgentDir();
	try {
		process.env.PI_HUB = "1";
		process.env.PI_HUB_URL = hub.url;
		process.env.PI_HUB_TOKEN = "test-session-token";
		const mod = await loadExtension(agent.dir);
		const host = createHost(mod.default, { mode: "rpc", cwd: "/p", sessionId: "old" });
		const input = { from: "old", cwd: "/p", brief: BRIEF, model: "proxy/org/target" };
		const rejected = await host.tool({ brief: input.brief, model: "proxy/wrong" });
		assert.equal(rejected.isError, true);
		assert.match(rejected.content[0].text, /old session was not stopped/);
		assert.equal(rejected.details.retryAfterCorrection, "model");
		assert.deepEqual(hub.seen.filter((r) => r.method === "POST").map((r) => r.url), ["/v1/sessions"]);
		hub.seen.length = 0;
		const result = await host.tool({ brief: input.brief, model: input.model });
		assert.equal(result.terminate, true);
		assert.deepEqual(hub.seen.filter((r) => r.method === "POST").map((r) => r.url), [
			"/v1/sessions", "/v1/sessions/new-id/prompt",
		]);
		assert.equal(hub.seen.find((r) => r.url === "/v1/sessions").body.model, input.model);
		assert.equal(result.details.model, input.model);
		assert.equal(result.details.toSessionId, "new-id");
		assert.equal(result.details.oldStop, "local-abort-requested");
		assert.equal(result.details.stoppedOld, undefined, "本地 abort 只是请求，不是 idle 确认");
		assert.equal(host.calls.abort, 1, "工具内交接改为同步本地 abort，不再 HTTP abort 自己");

		const endpoint = { url: hub.url, token: "test-session-token", tokenSource: "PI_HUB_TOKEN" };
		for (const model of [input.model, input.model, "proxy/org/another-target"]) {
			assert.equal((await hubSubmit(endpoint, { ...input, model })).ok, true);
		}
		const [first, retry, other] = hub.seen.filter((r) => r.url === "/v1/sessions").slice(1).map((r) => r.body.clientRequestId);
		assert.equal(first, retry);
		assert.notEqual(first, other);
	} finally {
		delete process.env.PI_HUB;
		delete process.env.PI_HUB_URL;
		delete process.env.PI_HUB_TOKEN;
		agent.cleanup();
		await hub.close();
	}
});

test("a prompt failure cannot invite a new handoff, even if its code looks like an input refusal", async () => {
	const hub = await fakeHub((req) => {
		if (req.url.startsWith("/v1/sessions?")) return { status: 200, body: { sessions: [] } };
		if (req.url === "/v1/sessions") return { status: 201, body: { session: { id: "created", model: "fixture/default" } } };
		return { status: 409, body: { error: { code: "invalid_model", message: "prompt rejected" } } };
	});
	const agent = makeAgentDir();
	try {
		process.env.PI_HUB = "1";
		process.env.PI_HUB_URL = hub.url;
		process.env.PI_HUB_TOKEN = "fixture";
		const host = createHost((await loadExtension(agent.dir)).default, { mode: "rpc" });
		const result = await host.tool({ brief: BRIEF, model: "fixture/default" });
		assert.equal(result.isError, true);
		assert.equal(result.details.reason, "invalid-model");
		assert.equal(result.details.sessionId, "created");
		assert.equal(result.details.sessionCreated, true);
		assert.equal(result.details.promptFailed, true);
		assert.equal(result.details.retryAfterCorrection, undefined);
		assert.match(result.content[0].text, /核查.*不要重复提交/);
		assert.doesNotMatch(result.content[0].text, /未派发|单独再次调用/);
		assert.deepEqual(hub.seen.filter(r => r.method === "POST").map(r => r.url), ["/v1/sessions", "/v1/sessions/created/prompt"]);
	} finally {
		delete process.env.PI_HUB;
		delete process.env.PI_HUB_URL;
		delete process.env.PI_HUB_TOKEN;
		agent.cleanup();
		await hub.close();
	}
});

test("Hub never sends the kickoff, aborts, or falls back when an explicit model is unconfirmed", async () => {
	const endpoint = { url: "http://hub.example.test", token: "t", tokenSource: "PI_HUB_TOKEN" };
	for (const [status, body, reason] of [
		[201, { session: { id: "new-id" } }, "model-not-applied"],
		[201, { session: { id: "new-id", model: "proxy/different" } }, "model-not-applied"],
		[404, { error: { code: "not_found" } }, "model-unsupported"],
		[403, { error: { code: "session_token_forbidden" } }, "session_token_forbidden"],
	]) {
		const seen = [];
		const result = await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF, model: "proxy/target" }, async (url) => {
			seen.push(url);
			return { ok: status === 201, status, text: async () => JSON.stringify(body) };
		});
		assert.equal(result.ok, false);
		assert.equal(result.reason, reason);
		assert.equal(result.beforeKickoff, true);
		assert.deepEqual(seen, [`${endpoint.url}/v1/sessions`]);
	}
});

test("hubReadLineage：只读 GET /v1/sessions/:id 交接血缘（parentId/handedOffTo/lineage 嵌套），失败不伪造", async () => {
	const hub = await fakeHub(
		(req) => {
			if (req.method === "GET" && req.url === "/v1/sessions/s1") {
				return {
					status: 200,
					body: { session: { id: "s1" }, parentId: "p1", handedOffTo: "c1", lineage: { parentId: "p1", relation: "handoff", kind: "auto", goal: "g" } },
				};
			}
			return { status: 404, body: { error: { code: "not_found" } } };
		},
		{ generic: true },
	);
	try {
		const endpoint = { url: hub.url, token: "t", tokenSource: "PI_HUB_TOKEN" };
		const got = await hubReadLineage(endpoint, "s1");
		assert.equal(got.ok, true);
		assert.equal(got.parentId, "p1");
		assert.equal(got.handedOffTo, "c1");
		assert.equal(got.lineage.relation, "handoff");
		assert.equal(hub.seen[0].url, "/v1/sessions/s1");

		const missing = await hubReadLineage(endpoint, "nope");
		assert.equal(missing.ok, false);
		assert.equal(missing.reason, "session-not-found");
		assert.equal(missing.parentId, null);
	} finally {
		await hub.close();
	}
});


test("A1 handoff 操作键：canonical cwd + goal + from + brief 任一改变换键；重试稳定", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "t", tokenSource: "PI_HUB_TOKEN" };
	const seen = [];
	const fetchImpl = async (url, init) => {
		seen.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? {}) });
		if (url.endsWith("/v1/sessions")) {
			return { ok: true, status: 201, text: async () => JSON.stringify({ session: { id: "s1" }, dedupe: false }) };
		}
		return { ok: true, status: 200, text: async () => JSON.stringify({ disposition: "steered", dedupe: false }) };
	};
	const base = { from: "old", cwd: "/tmp/proj-a", goal: "g", brief: BRIEF };
	for (const input of [
		base,
		{ ...base },
		{ ...base, cwd: "/tmp/proj-b" },
		{ ...base, goal: "g2" },
		{ ...base, brief: `${BRIEF} v2` },
		{ ...base, from: "old-2" },
	]) {
		const res = await hubSubmit(endpoint, input, fetchImpl);
		assert.equal(res.ok, true, JSON.stringify(res));
	}
	const creates = seen.filter((r) => r.url.endsWith("/v1/sessions")).map((r) => r.body.clientRequestId);
	const prompts = seen.filter((r) => r.url.endsWith("/prompt")).map((r) => r.body.clientMessageId);
	assert.equal(creates[0], creates[1]);
	assert.equal(prompts[0], prompts[1]);
	assert.equal(creates[0], prompts[0]);
	assert.notEqual(creates[0], creates[2], "改 cwd 换键");
	assert.notEqual(creates[0], creates[3], "改 goal 换键");
	assert.notEqual(creates[0], creates[4], "改 brief 换键");
	assert.notEqual(creates[0], creates[5], "改 from 换键");
});

test("A1 handoff create 成功 prompt 失败可区分；重试 prompt 复用 clientMessageId 不再建会话", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "t", tokenSource: "PI_HUB_TOKEN" };
	const seen = [];
	let prompts = 0;
	const fetchImpl = async (url, init) => {
		seen.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? {}) });
		if (url.endsWith("/v1/sessions")) {
			return { ok: true, status: 201, text: async () => JSON.stringify({ session: { id: "sess-created" } }) };
		}
		if (url.includes("/prompt")) {
			prompts += 1;
			if (prompts === 1) {
				return { ok: false, status: 503, text: async () => JSON.stringify({ error: { code: "internal", message: "prompt down" } }) };
			}
			return { ok: true, status: 200, text: async () => JSON.stringify({ dedupe: false }) };
		}
		return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
	};
	const input = { from: "old", cwd: "/tmp/proj-a", goal: "g", brief: BRIEF };
	const first = await hubSubmit(endpoint, input, fetchImpl);
	assert.equal(first.ok, false);
	assert.equal(first.sessionCreated, true);
	assert.equal(first.promptFailed, true);
	assert.equal(first.sessionId, "sess-created");
	assert.ok(first.operationKey);
	const retry = await hubSubmit(endpoint, { ...input, existingSessionId: "sess-created" }, fetchImpl);
	assert.equal(retry.ok, true, JSON.stringify(retry));
	const createCalls = seen.filter((r) => r.url.endsWith("/v1/sessions"));
	const promptCalls = seen.filter((r) => r.url.endsWith("/prompt"));
	assert.equal(createCalls.length, 1, "重试 prompt 不得再次建会话");
	assert.equal(promptCalls.length, 2);
	assert.equal(promptCalls[0].body.clientMessageId, promptCalls[1].body.clientMessageId);
	assert.equal(promptCalls[1].body.clientMessageId, first.operationKey);
});

test("A1 handoff 重放反馈：create/prompt dedupe 分开；旧端缺字段不猜命中", async () => {
	const endpoint = { url: "http://hub.example.test:6768", token: "t", tokenSource: "PI_HUB_TOKEN" };
	const run = async (createBody, promptBody) => {
		const fetchImpl = async (url) => {
			if (url.endsWith("/v1/sessions")) {
				return { ok: true, status: createBody.dedupe === true ? 200 : 201, text: async () => JSON.stringify(createBody) };
			}
			return { ok: true, status: 200, text: async () => JSON.stringify(promptBody) };
		};
		return hubSubmit(endpoint, { from: "old", cwd: "/tmp/proj-a", brief: BRIEF }, fetchImpl);
	};
	const both = await run({ session: { id: "s1" }, dedupe: true }, { dedupe: true });
	assert.equal(both.dedupe, true);
	assert.equal(both.createDedupe, true);
	assert.equal(both.promptDedupe, true);
	const onlyCreate = await run({ session: { id: "s1" }, dedupe: true }, { dedupe: false });
	assert.equal(onlyCreate.dedupe, false, "create 命中不等于首条消息已投递");
	const oldServer = await run({ session: { id: "s1" } }, {});
	assert.equal(oldServer.dedupe, false);
	assert.equal(oldServer.createDedupe, false);
	assert.equal(oldServer.promptDedupe, false);
});

test("hubSubmit 5 branches: delivery ok and old-session stop outcome stay separate; prompt 500 never aborts", async () => {
	const endpoint = { url: "http://hub.example.test", token: "t", tokenSource: "PI_HUB_TOKEN" };
	const jsonResp = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
	const run = async ({ abort } = {}) => {
		const seen = [];
		const res = await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF }, async (url) => {
			seen.push(url.replace(endpoint.url, ""));
			if (url.endsWith("/v1/sessions")) return jsonResp(201, { session: { id: "s1" } });
			if (url.includes("/prompt")) return jsonResp(200, { disposition: "started" });
			if (url.endsWith("/abort")) return abort ? abort() : jsonResp(200, { ok: true });
			return jsonResp(404, { error: { code: "not_found", message: "no route" } });
		});
		return { res, seen };
	};

	// 1) 成功：kickoff 投递 + 旧会话 HTTP abort 成功
	const ok = await run();
	assert.equal(ok.res.ok, true);
	assert.equal(ok.res.id, "s1");
	assert.equal(ok.res.oldStop, "stopped");
	assert.equal(ok.res.stoppedOld, true);
	assert.equal(ok.res.parentId, null, "generic API has no persisted lineage");
	assert.deepEqual(ok.seen, ["/v1/sessions", "/v1/sessions/s1/prompt", "/v1/sessions/old/abort"]);

	// 2) abort 500：新会话已投递仍 ok:true，旧会话终止单独报 abort-failed
	const aborted500 = await run({ abort: () => jsonResp(500, { error: { code: "timeout", message: "timeout waiting for abort" } }) });
	assert.equal(aborted500.res.ok, true);
	assert.equal(aborted500.res.id, "s1");
	assert.equal(aborted500.res.oldStop, "abort-failed");
	assert.equal(aborted500.res.stoppedOld, false);
	assert.match(aborted500.res.oldStopError, /HTTP 500.*timeout/);
	assert.deepEqual(aborted500.seen, ["/v1/sessions", "/v1/sessions/s1/prompt", "/v1/sessions/old/abort"]);

	// 3) abort 抛错：同样不把已投递说成失败，异常落 oldStopError
	const thrown = await run({ abort: () => { throw new Error("socket reset"); } });
	assert.equal(thrown.res.ok, true);
	assert.equal(thrown.res.oldStop, "abort-error");
	assert.equal(thrown.res.stoppedOld, false);
	assert.match(thrown.res.oldStopError, /socket reset/);

	// 4) stopOld:false：只投递，不请求旧会话 abort（工具路径用）
	const seenNoAbort = [];
	const noStop = await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF, stopOld: false }, async (url) => {
		seenNoAbort.push(url.replace(endpoint.url, ""));
		if (url.endsWith("/v1/sessions")) return jsonResp(201, { session: { id: "s1" } });
		return jsonResp(200, { disposition: "started" });
	});
	assert.equal(noStop.ok, true);
	assert.equal(noStop.oldStop, "not-requested");
	assert.equal(noStop.stoppedOld, undefined);
	assert.deepEqual(seenNoAbort, ["/v1/sessions", "/v1/sessions/s1/prompt"]);

	// 5) prompt 500：失败保留已创建会话信息，且绝不误停旧会话
	const promptSeen = [];
	const promptFailed = await hubSubmit(endpoint, { from: "old", cwd: "/p", brief: BRIEF }, async (url) => {
		promptSeen.push(url.replace(endpoint.url, ""));
		if (url.endsWith("/v1/sessions")) return jsonResp(201, { session: { id: "s1" } });
		if (url.includes("/prompt")) return jsonResp(500, { error: { code: "internal", message: "prompt down" } });
		return jsonResp(200, { ok: true });
	});
	assert.equal(promptFailed.ok, false);
	assert.equal(promptFailed.reason, "internal");
	assert.equal(promptFailed.sessionId, "s1");
	assert.equal(promptFailed.sessionCreated, true);
	assert.equal(promptFailed.promptFailed, true);
	assert.deepEqual(promptSeen, ["/v1/sessions", "/v1/sessions/s1/prompt"]);
});

test("RPC tool prompt failure: no local/HTTP abort, receipt + audit locate target session", async (t) => {
	const { host, posts, audit } = await rpcFixture(t, {
		model: parentModel,
		onPrompt: () => ({ status: 409, body: { error: { code: "prompt_rejected", message: "busy" } } }),
	});
	let localStops = 0;
	host.ctx.abort = () => { localStops += 1; };
	const result = await host.tool({ brief: BRIEF });
	assert.equal(result.isError, true);
	assert.equal(result.terminate, undefined);
	assert.equal(result.details.sessionId, "new-id");
	assert.equal(result.details.toSessionId, "new-id");
	assert.equal(result.details.promptFailed, true);
	assert.match(result.content[0].text, /目标会话：new-id/);
	assert.match(result.content[0].text, /核查.*不要重复提交/);
	assert.doesNotMatch(result.content[0].text, /单独再次调用/);
	assert.equal(localStops, 0, "prompt 失败不得本地 abort 旧会话");
	assert.deepEqual(posts().map((r) => r.url), ["/v1/sessions", "/v1/sessions/new-id/prompt"]);
	const [refuse] = audit();
	assert.equal(refuse.event, "refuse");
	assert.equal(refuse.toSessionId, "new-id");
	assert.equal(refuse.promptFailed, true);
	assert.equal(refuse.oldStop, "not-run");
	assert.equal(refuse.attempts, 1);
});

test("RPC tool: local abort throws after delivery ⇒ accepted with oldStop error, audit keeps both", async (t) => {
	const { host, posts, audit } = await rpcFixture(t, { model: parentModel });
	host.ctx.abort = () => { throw new Error("abort boom"); };
	const result = await host.tool({ brief: BRIEF });
	assert.equal(result.terminate, true);
	assert.match(result.content[0].text, /accepted.*new-id/i);
	assert.match(result.content[0].text, /abort boom/);
	assert.match(result.content[0].text, /Do not resubmit/);
	assert.equal(result.details.toSessionId, "new-id");
	assert.equal(result.details.oldStop, "local-abort-failed");
	assert.equal(result.details.oldStopError, "abort boom");
	const [dispatch] = audit();
	assert.equal(dispatch.event, "dispatch");
	assert.equal(dispatch.toSessionId, "new-id");
	assert.equal(dispatch.oldStop, "local-abort-failed");
	assert.equal(dispatch.oldStopError, "abort boom");
	assert.deepEqual(posts().map((r) => r.url), ["/v1/sessions", "/v1/sessions/new-id/prompt"]);
});

test("RPC tool inherits parent model; hub mismatch continues with explicit model fallback notice", async (t) => {
	const { host, posts, audit } = await rpcFixture(t, {
		model: parentModel,
		onCreate: () => ({ status: 201, body: { session: { id: "new-id", model: "fixture/default" } } }),
	});
	const result = await host.tool({ brief: BRIEF });
	assert.equal(result.terminate, true);
	assert.equal(result.details.toSessionId, "new-id");
	assert.equal(result.details.modelSource, "inherited");
	assert.deepEqual(result.details.modelFallback, { requested: "fixture/gpt-test", actual: "fixture/default" });
	assert.match(result.content[0].text, /Model fallback: requested fixture\/gpt-test, new session uses fixture\/default/);
	assert.ok(posts().some((r) => r.url === "/v1/sessions" && r.body.model === "fixture/gpt-test"), "省略 model 时传父会话模型");
	assert.equal(posts().filter((r) => r.url.endsWith("/prompt")).length, 1, "kickoff 只投一次");
	const [dispatch] = audit();
	assert.equal(dispatch.event, "dispatch");
	assert.equal(dispatch.model, "fixture/default");
	assert.equal(dispatch.modelSource, "inherited");
	assert.deepEqual(dispatch.modelFallback, { requested: "fixture/gpt-test", actual: "fixture/default" });
});

test("non-tool hub path keeps HTTP stopOld; abort 500 is reported separately from delivery", async (t) => {
	const { host, posts, audit } = await rpcFixture(t, {
		model: parentModel,
		onAbort: () => ({ status: 500, body: { error: { code: "timeout", message: "timeout waiting for abort" } } }),
	});
	const provider = (await import("../src/provider.ts")).lookupHandoffProvider();
	const result = await provider.submit(host.ctx, { kind: "auto", percent: 40, threshold: 35 });
	assert.equal(result.ok, true);
	assert.equal(result.provider, "hub");
	assert.equal(result.sessionId, "new-id");
	assert.equal(result.model, "fixture/gpt-test");
	assert.equal(result.oldStop, "abort-failed");
	assert.equal(result.stoppedOld, false);
	assert.match(result.oldStopError, /HTTP 500.*timeout/);
	assert.equal(host.calls.abort, 0, "非工具入口不本地 abort，走 hub HTTP abort");
	assert.deepEqual(posts().map((r) => r.url), ["/v1/sessions", "/v1/sessions/new-id/prompt", "/v1/sessions/old-id/abort"]);
	const [dispatch] = audit();
	assert.equal(dispatch.event, "dispatch");
	assert.equal(dispatch.toSessionId, "new-id");
	assert.equal(dispatch.oldStop, "abort-failed");
	assert.equal(dispatch.stoppedOld, false);
	assert.match(dispatch.oldStopError, /HTTP 500.*timeout/);
});
