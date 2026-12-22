// hub provider：`pi-hub` 的 `GET/POST /v1/handoff` 客户端（契约 hub-handoff-r1）。
//
// 这里用真实 `node:http` 假服务器测传输层（不 spawn 真 hub），钉四件事：
//   1. 端点解析：`PI_HUB_URL` > `listen.json`（0.0.0.0 → 127.0.0.1）> 默认；token 窄令牌 > 主令牌文件；
//   2. 能力探活：200 ⇒ available；404/401/坏 JSON/连不上 ⇒ `undefined`（调用方退回 not-tui，不假装成功）；
//   3. 提交：201/200（dedupe）成功带 parentId/briefHash；错误码映射到本包词表，`old_busy` 可重试；
//   4. provider 接线（spec §8 严格拒收）：`PI_HUB=1` + rpc 会话而 hub 契约（hub-handoff-r1）不支持
//      配置保持 ⇒ capability 报 not-available、submit 拒收 `hub-model-unsupported`（不发 POST、零状态
//      变更）；只有 hub 在 GET 里 additive 广告 `modelControl:true`（提案 hub-handoff-r2）时门才打开、
//      submit 才真的发 POST —— 门是 probe-driven 的，r2 到来时客户端无需改逻辑。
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
import { hubCapability, hubSubmit, relationFor, resolveHubEndpoint } from "../src/providers/hub.ts";
import { clearSwitchEnv, createHost, loadExtension, makeAgentDir } from "./harness.mjs";

const BRIEF =
	"Hand the release notes to a fresh session: read /home/me/pi-agent-handoff/CHANGELOG.md, add the 0.2.0 section, " +
	"then verify with `npm run validate` and report the exit code.";

/** 起一个只回固定路由的假 hub；`handler(req, body)` 返回 `{status, body}`。 */
async function fakeHub(handler) {
	const seen = [];
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
			seen.push({ method: req.method, url: req.url, headers: req.headers, body });
			const out = handler(req, body) ?? { status: 404, body: { error: { code: "not_found" } } };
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

test("提交：201 ⇒ ok 带 parentId/briefHash；200 dedupe；409 old_busy 可重试；400 映射词表", async () => {
	const created = await fakeHub((req, body) => {
		if (req.method !== "POST" || req.url !== "/v1/handoff") return { status: 404, body: { error: { code: "not_found" } } };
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
	});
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

	const replay = await fakeHub(() => ({ status: 200, body: { ok: true, dedupe: true, id: "same", parentId: "old" } }));
	try {
		const res = await hubSubmit({ url: replay.url, token: "", tokenSource: "none" }, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(res.dedupe, true);
	} finally {
		await replay.close();
	}

	// 真实 hub 的错误信封：`{error:{message,code}}`（`pi-hub/src/server.mjs` 统一出口）
	const busy = await fakeHub(() => ({ status: 409, body: { error: { code: "old_busy", message: "busy" } } }));
	try {
		const res = await hubSubmit({ url: busy.url, token: "", tokenSource: "none" }, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(res.ok, false);
		assert.equal(res.reason, "old-busy");
		assert.equal(res.retryable, true, "old_busy 是时序问题，可以错开重试一次");
	} finally {
		await busy.close();
	}

	const short = await fakeHub(() => ({ status: 400, body: { error: { code: "brief_too_short", message: "too short" } } }));
	try {
		const res = await hubSubmit({ url: short.url, token: "", tokenSource: "none" }, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(res.reason, "brief-too-short");
		assert.equal(res.retryable, false);
	} finally {
		await short.close();
	}

	const legacy = await fakeHub(() => ({ status: 400, body: { code: "brief_too_short", message: "legacy flat" } }));
	try {
		const res = await hubSubmit({ url: legacy.url, token: "", tokenSource: "none" }, { from: "old", cwd: "/p", brief: BRIEF });
		assert.equal(res.reason, "brief-too-short", "早期契约的扁平错误体也要认（不静默退化成 http-400）");
		assert.equal(res.message, "legacy flat");
	} finally {
		await legacy.close();
	}

	const broken = await fakeHub(() => ({ status: 500, body: {} }));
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
	}));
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

// 契约 hub-handoff-r1 不带 model/thinking 字段、也无法验证能保持配置（hub spawn 行为在本仓库之外、
// 不可观测）⇒ 按决策 A（R2-Q4/R3-Q1）：**任何** hub 交接在会话替换前被拒收（含纯 inherit-only），
// capability 报同一个 reason 的 not-available —— 这是刻意的 breaking 行为变更（CHANGELOG 由 ticket 07 收口）。
test("hub 严格拒收（r1）：capability 报 not-available；submit 拒收 hub-model-unsupported —— 不发 POST、零状态变更", async () => {
	const hub = await fakeHub((req, body) => {
		if (req.method === "GET") {
			return { status: 200, body: { available: true, provider: "hub", mode: "rpc", minBriefChars: 40, maxBriefBytes: 32768 } };
		}
		return { status: 201, body: { ok: true, dedupe: false, id: "new-id", parentId: body.from, briefHash: "h1", kickoff: "posted", stoppedOld: true } };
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

		// capability 检查路径：同一个 reason 报 not-available —— pi-auto 桥在 capability 检查上就退化到
		// 文档化的「写 brief + off」出口，不浪费一次 submit 往返（它只按 version-mismatch 前缀分支、
		// reason 是不透明字符串，所以兼容）。
		const cap = await provider.capability(host.ctx);
		assert.equal(cap.available, false);
		assert.equal(cap.reason, "hub-model-unsupported");
		assert.equal(cap.mode, "rpc");
		assert.match(cap.message, /auto_switch/, "拒收文案点名 off-switch 收口出口");
		assert.match(cap.message, /TUI/, "拒收文案点名 TUI 会话交棒出口");

		// inherit-only（不带 model/thinking）：同样拒收。
		const inheritOnly = await provider.submit(host.ctx, { kind: "auto", percent: 40, threshold: 35 });
		assert.equal(inheritOnly.ok, false);
		assert.equal(inheritOnly.reason, "hub-model-unsupported");
		assert.match(inheritOnly.message, /auto_switch/);
		assert.match(inheritOnly.message, /TUI/);
		assert.equal(inheritOnly.briefFile, undefined, "拒收不落 brief 文件");

		// explicit-override（运行时携带 model/thinking；ticket 02/04/05 才加类型字段）：门不区分
		// inherit 与 override，同一个 reason。
		const explicit = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF, model: "unsloth/Qwen4-35B-A3B-GGUF", thinking: "high" });
		assert.equal(explicit.ok, false);
		assert.equal(explicit.reason, "hub-model-unsupported");

		// hub submit 保持原子：拒收发生在 POST 之前 —— 一次 POST 都不许发出去。
		assert.ok(hub.seen.every((s) => s.method === "GET"), "拒收的 submit 不得发 POST /v1/handoff");

		// 零状态变更：无 pending、无去抖戳、无归档 brief，审计只有 refuse（无 dispatch）。
		assert.equal(provider.pending(), undefined);
		assert.equal(fs.existsSync(join(agent.dir, "state", "agent-handoff", "last-handoff.json")), false, "拒收不得盖去抖时钟");
		assert.equal(fs.existsSync(join(agent.dir, "state", "agent-handoff", "briefs")), false, "拒收不得落盘 brief");
		const events = fs.readFileSync(auditPath(join(agent.dir, "state", "agent-handoff")), "utf8")
			.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
		assert.equal(events.filter((e) => e.event === "dispatch").length, 0);
		const refuse = events.filter((e) => e.event === "refuse").at(-1);
		assert.equal(refuse.reason, "hub-model-unsupported");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
		for (const [k, v] of Object.entries(saved)) if (process.env[k] !== v) process.env[k] = v;
		for (const k of ["PI_HUB", "PI_HUB_URL", "PI_HUB_TOKEN"]) delete process.env[k];
		await hub.close();
	}
});

test("hub 门先于预算门（spec §6.1：hub 门是最后一道 target 门）：同 cwd 刚盖过去抖戳 ⇒ 报 hub-model-unsupported，不是 debounce", async () => {
	const hub = await fakeHub((req, body) => {
		if (req.method === "GET") {
			return { status: 200, body: { available: true, provider: "hub", mode: "rpc", minBriefChars: 40, maxBriefBytes: 32768 } };
		}
		return { status: 201, body: { ok: true, dedupe: false, id: "new-id", parentId: body.from, briefHash: "h1", kickoff: "posted", stoppedOld: true } };
	});
	const agent = makeAgentDir();
	const saved = { ...process.env };
	try {
		// 可达形状：同 cwd 刚发生过一次交接（比如几秒前的 TUI 换手）⇒ 去抖戳在场，
		// 预算门必触发；hub 代管 rpc 会话再交棒时，§6.1 要求 hub 门（target 门终点）先说话。
		agent.writeLastHandoff(Date.now());
		process.env.PI_HUB = "1";
		process.env.PI_HUB_URL = hub.url;
		process.env.PI_HUB_TOKEN = "narrow";
		const mod = await loadExtension(agent.dir);
		const host = createHost((pi) => mod.default(pi), { mode: "rpc", sessionId: "old-id" });
		const provider = (await import("../src/provider.ts")).lookupHandoffProvider();
		const res = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF });
		assert.equal(res.ok, false);
		assert.equal(res.reason, "hub-model-unsupported", "§6.1: the hub gate is the LAST target gate — it speaks before structural/budget");
		// 拒收零状态：不发 POST（探活 GET 是唯一的 hub 往返）、无 pending、无 dispatch 落账。
		assert.ok(hub.seen.every((s) => s.method === "GET"), "a refused submit must not POST /v1/handoff");
		assert.equal(provider.pending(), undefined);
		const events = fs
			.readFileSync(auditPath(join(agent.dir, "state", "agent-handoff")), "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l));
		assert.equal(events.filter((e) => e.event === "dispatch").length, 0);
		const refuse = events.filter((e) => e.event === "refuse").at(-1);
		assert.equal(refuse.reason, "hub-model-unsupported", "the budget gate must not mask the hub reason");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
		for (const [k, v] of Object.entries(saved)) if (process.env[k] !== v) process.env[k] = v;
		for (const k of ["PI_HUB", "PI_HUB_URL", "PI_HUB_TOKEN"]) delete process.env[k];
		await hub.close();
	}
});

test("hub r2 probe-driven：GET 广告 modelControl:true ⇒ capability 翻转 available、submit 发 POST（门读广告位，客户端无需改逻辑）", async () => {
	const hub = await fakeHub((req, body) => {
		if (req.method === "GET") {
			return { status: 200, body: { available: true, provider: "hub", mode: "rpc", modelControl: true, minBriefChars: 40, maxBriefBytes: 32768 } };
		}
		return { status: 201, body: { ok: true, dedupe: false, id: "new-id", parentId: body.from, briefHash: "h1", kickoff: "posted", stoppedOld: true } };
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

		const cap = await provider.capability(host.ctx);
		assert.equal(cap.available, true, "广告了 modelControl 的 hub 才重新可用");
		assert.equal(cap.provider, "hub");
		assert.equal(cap.mode, "rpc");

		const res = await provider.submit(host.ctx, { kind: "auto", percent: 40, threshold: 35, goal: "把 r6-compat 收口" });
		assert.equal(res.ok, true);
		assert.equal(res.provider, "hub");
		const posted = hub.seen.find((s) => s.method === "POST");
		assert.ok(posted, "门打开后必须真的发 POST /v1/handoff");
		assert.equal(posted.body.from, "old-id");
		assert.equal(posted.body.stopOld, true);
		// 默认指针模式：hub 只收到指针正文（全文由本包落盘），hub 侧 kickoff 前缀仍带 goal。
		assert.match(posted.body.brief, /【交接进度文件】/, "auto brief 由本包合成后落盘，hub 收到的是指针");
		assert.equal(posted.body.brief.includes("40.0%"), false, "读数不进 kickoff（在文件里）");
		const pointerTarget = posted.body.brief.match(/^  (.+)$/m)?.[1];
		assert.ok(pointerTarget, "指针里必须给出 brief 的绝对路径");
		assert.match(fs.readFileSync(pointerTarget, "utf8"), /40\.0%.*≥ 35%/, "被指向的文件里才是全文");

		const events = fs.readFileSync(auditPath(join(agent.dir, "state", "agent-handoff")), "utf8")
			.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
		const dispatch = events.filter((e) => e.event === "dispatch").at(-1);
		assert.equal(dispatch.provider, "hub");
		assert.equal(dispatch.toSessionId, "new-id");
		assert.equal(dispatch.briefHash, "h1");
		assert.equal(dispatch.parentId, "old-id");
		assert.equal(dispatch.goal, "把 r6-compat 收口", "hub 通道也要写 goal（与 links[<id>].goal 对账）");
		assert.equal(posted.body.goal, "把 r6-compat 收口", "同一个值确实发给了 hub");
	} finally {
		agent.cleanup();
		clearSwitchEnv();
		for (const [k, v] of Object.entries(saved)) if (process.env[k] !== v) process.env[k] = v;
		for (const k of ["PI_HUB", "PI_HUB_URL", "PI_HUB_TOKEN"]) delete process.env[k];
		await hub.close();
	}
});

test("hubCapability 解析 additive 的 modelControl：只有 true 翻转；缺失/false/非布尔 ⇒ undefined（r1 仍是 r1）", async () => {
	let advertised = { available: true, provider: "hub", mode: "rpc", minBriefChars: 40, maxBriefBytes: 32768 };
	const hub = await fakeHub(() => ({ status: 200, body: advertised }));
	const endpoint = { url: hub.url, token: "t", tokenSource: "PI_HUB_TOKEN" };
	try {
		assert.equal((await hubCapability(endpoint)).modelControl, undefined, "r1 响应体没有 modelControl");
		advertised = { ...advertised, modelControl: true };
		assert.equal((await hubCapability(endpoint)).modelControl, true, "r2 广告位：只有 true 翻转");
		advertised = { ...advertised, modelControl: false };
		assert.equal((await hubCapability(endpoint)).modelControl, undefined, "false 不翻转");
		advertised = { ...advertised, modelControl: "yes" };
		assert.equal((await hubCapability(endpoint)).modelControl, undefined, "非布尔不翻转");
	} finally {
		await hub.close();
	}
});

test("hubModelControlGate（共享拒收词表的纯门）：r1 ⇒ blocked hub-model-unsupported（文案点名两条收口出口）；modelControl:true ⇒ ok；无探测结果 ⇒ blocked", async () => {
	const { hubModelControlGate, HUB_MODEL_UNSUPPORTED_REASON } = await import("../src/providers/hub.ts");
	const r1 = { available: true, provider: "hub", mode: "rpc" };
	const blocked = hubModelControlGate(r1);
	assert.equal(blocked.ok, false);
	assert.equal(blocked.reason, HUB_MODEL_UNSUPPORTED_REASON);
	assert.equal(HUB_MODEL_UNSUPPORTED_REASON, "hub-model-unsupported", "reason 与 spec §9 词表同名");
	assert.match(blocked.message, /auto_switch/, "文案点名 off-switch 收口出口");
	assert.match(blocked.message, /TUI/, "文案点名 TUI 会话交棒出口");
	assert.equal(hubModelControlGate(undefined).ok, false, "GET 失败/无结果时同样 blocked（不假装有能力）");
	assert.equal(hubModelControlGate({ ...r1, modelControl: true }).ok, true);
});

test("Q8 provider：400/409 即时清 keepAlive；429/5xx 有限退避（≤3 次重试，尊重 retryAfterMs）后也清", async () => {
	const { mkdirSync } = await import("node:fs");
	const savedAuto = process.env.PI_AUTO_AGENT_STATE;
	// 重试用例走 provider 的 hub 路径 ⇒ 假 hub 必须广告 r2 的 `modelControl:true` 才能过严格拒收门
	// （spec §8；门是 probe-driven 的）。重试/退避/keepAlive 口径本身不变，仍在门后验证。
	const capReply = (req) =>
		req.method === "GET"
			? { status: 200, body: { available: true, provider: "hub", mode: "rpc", modelControl: true, minBriefChars: 40, maxBriefBytes: 32768 } }
			: null;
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
		const rejected = await fakeHub((req) => capReply(req) ?? { status: 409, body: { error: { code: "prompt_rejected", message: "busy" }, retryable: false } });
		const agentA = makeAgentDir();
		const fileA = seedKeepAlive(agentA);
		try {
			const { host, provider } = await runCase({ agentDir: agentA.dir, hubUrl: rejected.url });
			const res = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF });
			assert.equal(res.ok, false);
			assert.equal(res.reason, "prompt-rejected");
			assert.equal(rejected.seen.filter((s) => s.method === "POST").length, 1, "409 即时拒绝不重试");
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
		const flaky = await fakeHub((req) => {
			const cap = capReply(req);
			if (cap) return cap;
			count += 1;
			if (count <= 2) return { status: 429, body: { error: { code: "too_many_live", message: "full" }, retryable: true, retryAfterMs: 0 } };
			return { status: 201, body: { ok: true, dedupe: false, id: "new-id", parentId: "old-id", kickoff: "posted", stoppedOld: true } };
		});
		const agentB = makeAgentDir();
		const fileB = seedKeepAlive(agentB);
		try {
			const { host, provider } = await runCase({ agentDir: agentB.dir, hubUrl: flaky.url });
			const res = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF });
			assert.equal(res.ok, true);
			assert.equal(flaky.seen.filter((s) => s.method === "POST").length, 3, "429 退避重试到成功");
			assert.equal(JSON.parse(fs.readFileSync(fileB, "utf8")).keepAlive, true, "成功路径不清 keepAlive");
		} finally {
			await flaky.close();
			agentB.cleanup();
			clearSwitchEnv();
		}

		// C. 5xx 持续 ⇒ 最多 3 次重试（共 4 次 POST）后放弃并清 keepAlive
		const down = await fakeHub((req) => capReply(req) ?? { status: 500, body: { error: { code: "internal", message: "boom" }, retryable: true, retryAfterMs: 0 } });
		const agentC = makeAgentDir();
		const fileC = seedKeepAlive(agentC);
		try {
			const { host, provider } = await runCase({ agentDir: agentC.dir, hubUrl: down.url });
			const res = await provider.submit(host.ctx, { kind: "tool", brief: BRIEF });
			assert.equal(res.ok, false);
			assert.equal(down.seen.filter((s) => s.method === "POST").length, 4, "首次 + 最多 3 次重试");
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
	// 传输层：POST /v1/handoff 载荷里的 relation
	const hub = await fakeHub((req, body) => {
		if (req.method !== "POST") return { status: 404, body: { error: { code: "not_found" } } };
		return {
			status: 201,
			body: { ok: true, dedupe: false, id: "new-id", parentId: body.from, briefHash: "h", kickoff: "posted", stoppedOld: true },
		};
	});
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
			// 同上：relation 透传用例走 provider 的 hub 路径 ⇒ 需要 r2 广告位过门。
			return { status: 200, body: { available: true, provider: "hub", mode: "rpc", modelControl: true, minBriefChars: 40, maxBriefBytes: 32768 } };
		}
		return {
			status: 201,
			body: { ok: true, dedupe: false, id: "new-id", parentId: body.from, briefHash: "h", kickoff: "posted", stoppedOld: true },
		};
	});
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
	assert.equal(seen[0].url, "http://hub.example.test:6768/v1/handoff");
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
