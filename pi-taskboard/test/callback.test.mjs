import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

import { cli, tempBoard } from "./helpers.mjs";
import { openDb, showTask } from "../src/core.mjs";
import {
	CALLBACK_SCHEMA,
	deliveryIdFor,
	drainCallbackOutbox,
	mapCallbackEvent,
	parseCallbacks,
	signPayload,
} from "../src/core/callback.mjs";

// 假回调接收端（独立子进程）：同步 HTTP 客户端用 spawnSync 阻塞父进程，所以服务端必须另起进程。
// 行为由 cfg 文件按请求读取（status/delayMs/failFirst/dedupe），每次请求把 headers+原始 body 追加到 JSONL 日志。
const SERVER_SOURCE = `
import http from "node:http";
import fs from "node:fs";
const portFile = process.env.FAKE_CB_PORT_FILE;
const logFile = process.env.FAKE_CB_LOG;
const cfgFile = process.env.FAKE_CB_CFG;
const stateFile = process.env.FAKE_CB_STATE;
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}
const server = http.createServer((req, res) => {
  req.on("error", () => {});
  res.on("error", () => {});
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const cfg = readJson(cfgFile, {});
    const state = readJson(stateFile, { failFirst: 0, seen: [] });
    const headers = req.headers;
    const delivery = headers["x-taskboard-delivery"];
    const entry = { method: req.method, url: req.url, headers, body, status: null, duplicate: false };
    if (cfg.dedupe && delivery && Array.isArray(state.seen) && state.seen.includes(delivery)) {
      entry.status = 200;
      entry.duplicate = true;
      fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, duplicate: true }));
      return;
    }
    if (cfg.delayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, cfg.delayMs);
    let status = cfg.status ?? 200;
    if ((state.failFirst ?? 0) > 0) {
      state.failFirst -= 1;
      status = cfg.failStatus ?? 500;
    } else if (cfg.dedupe && delivery) {
      state.seen = [...(state.seen ?? []), delivery];
    }
    entry.status = status;
    try { fs.writeFileSync(stateFile, JSON.stringify(state)); } catch {}
    fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: status >= 200 && status < 300 }));
  });
});
server.on("clientError", () => {});
server.listen(0, "127.0.0.1", () => {
  fs.writeFileSync(portFile, String(server.address().port));
});
`;

function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function startCallbackServer(t, dir, cfg = {}) {
	const portFile = path.join(dir, "cb-port");
	const logFile = path.join(dir, "cb-log.jsonl");
	const cfgFile = path.join(dir, "cb-cfg.json");
	const stateFile = path.join(dir, "cb-state.json");
	const currentCfg = { status: 200, ...cfg };
	fs.writeFileSync(cfgFile, JSON.stringify(currentCfg));
	fs.writeFileSync(stateFile, JSON.stringify({ failFirst: cfg.failFirst ?? 0, seen: [] }));
	const child = spawn(process.execPath, ["--input-type=module", "-e", SERVER_SOURCE], {
		env: { ...process.env, FAKE_CB_PORT_FILE: portFile, FAKE_CB_LOG: logFile, FAKE_CB_CFG: cfgFile, FAKE_CB_STATE: stateFile },
		stdio: "ignore",
	});
	t.after(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			/* ignore */
		}
	});
	const deadline = Date.now() + 5000;
	let port = 0;
	while (Date.now() < deadline) {
		if (fs.existsSync(portFile)) {
			const text = fs.readFileSync(portFile, "utf8").trim();
			if (text) {
				port = Number(text);
				break;
			}
		}
		sleepSync(20);
	}
	if (!port) throw new Error("fake callback server did not start");
	return {
		url: `http://127.0.0.1:${port}/hook`,
		calls: () => {
			if (!fs.existsSync(logFile)) return [];
			return fs
				.readFileSync(logFile, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
		},
		setConfig: (patch) => {
			Object.assign(currentCfg, patch);
			fs.writeFileSync(cfgFile, JSON.stringify(currentCfg));
		},
	};
}

function setCallbackEnv(env, url, overrides = {}) {
	// 投递已移出写调用返回路径：测试显式 flush outbox，保证调用顺序与断言确定。
	env.PI_TASKBOARD_CALLBACK_WAKE = "0";
	env.PI_TASKBOARD_CALLBACKS = JSON.stringify([
		{
			id: "hook-1",
			url,
			secret: "s3cret",
			token: "tok-1",
			events: ["*"],
			timeoutMs: 2000,
			maxAttempts: 1,
			retryBackoffMs: 0,
			...overrides,
		},
	]);
}

function flushCallbacks(env) {
	const db = openDb({ env });
	try {
		return drainCallbackOutbox(db, { env, wait: true });
	} finally {
		db.close();
	}
}

function verifySignature(call, secret) {
	const timestamp = call.headers["x-taskboard-timestamp"];
	assert.ok(timestamp, "must send X-Taskboard-Timestamp");
	const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${call.body}`).digest("hex");
	assert.equal(call.headers["x-taskboard-signature"], `sha256=${expected}`);
}

test("callback: pure contract helpers (event map, config parse, signature, delivery id)", () => {
	assert.equal(mapCallbackEvent("create"), "task.created");
	assert.equal(mapCallbackEvent("claim"), "task.claimed");
	assert.equal(mapCallbackEvent("progress"), "task.progressed");
	assert.equal(mapCallbackEvent("done"), "task.done");
	assert.equal(mapCallbackEvent("failed"), "task.failed");
	assert.equal(mapCallbackEvent("blocked"), "task.blocked");
	assert.equal(mapCallbackEvent("cancelled"), "task.cancelled");
	assert.equal(mapCallbackEvent("lease.reaped.blocked"), "task.blocked");
	assert.equal(mapCallbackEvent("update"), null);
	assert.equal(mapCallbackEvent("notify.sent"), null);

	const parsed = parseCallbacks({ PI_TASKBOARD_CALLBACKS: JSON.stringify([{ url: "http://127.0.0.1:1/hook", events: "task.done, task.claimed" }]) });
	assert.equal(parsed.errors.length, 0);
	assert.equal(parsed.targets.length, 1);
	assert.deepEqual(parsed.targets[0].events, ["task.done", "task.claimed"]);
	assert.equal(parsed.targets[0].maxAttempts, 2);
	assert.equal(parsed.targets[0].timeoutMs, 5000);

	const fallback = parseCallbacks({
		PI_TASKBOARD_CALLBACK_URL: "https://example.test/hook",
		PI_TASKBOARD_CALLBACK_SECRET: "abc",
		PI_TASKBOARD_CALLBACK_TOKEN: "tkn",
		PI_TASKBOARD_CALLBACK_TIMEOUT_MS: "250",
		PI_TASKBOARD_CALLBACK_MAX_ATTEMPTS: "3",
	});
	assert.equal(fallback.errors.length, 0);
	assert.equal(fallback.targets[0].secret, "abc");
	assert.equal(fallback.targets[0].token, "tkn");
	assert.equal(fallback.targets[0].timeoutMs, 250);
	assert.equal(fallback.targets[0].maxAttempts, 3);

	const badJson = parseCallbacks({ PI_TASKBOARD_CALLBACKS: "{not-json" });
	assert.equal(badJson.targets.length, 0);
	assert.match(badJson.errors[0], /not valid JSON/);

	const badUrl = parseCallbacks({ PI_TASKBOARD_CALLBACKS: JSON.stringify([{ url: "ftp://nope" }]) });
	assert.match(badUrl.errors[0], /url must be http/);

	assert.equal(parseCallbacks({}).targets.length, 0);
	assert.equal(signPayload("s", "1700000000000", "{\"a\":1}"), crypto.createHmac("sha256", "s").update("1700000000000.{\"a\":1}").digest("hex"));
	assert.equal(deliveryIdFor({ taskId: "t-1", rawEvent: "done", attempt: 2, eventId: 9 }), "tb:t-1:done:2:e9");
});

test("callback: create/claim/progress/done/fail/block deliver signed payloads and audit callback.sent; done replay does not resend", (t) => {
	const g = tempBoard("cb-ok-");
	t.after(() => g.cleanup());
	const srv = startCallbackServer(t, g.dir, { status: 200 });
	setCallbackEnv(g.env, srv.url);

	// 正控：create → claim → progress → done
	const created = cli(g.env, ["create", "cb task", "--cwd", g.cwd, "--json"]);
	assert.equal(created.code, 0, created.stderr);
	const id = created.json.task.id;
	const claimed = cli(g.env, ["claim", id, "--json"]);
	assert.equal(claimed.code, 0, claimed.stderr);
	const token = claimed.json.token;
	const progressed = cli(g.env, ["progress", id, "--token", token, "--percent", "40", "--note", "half way", "--json"]);
	assert.equal(progressed.code, 0, progressed.stderr);
	const done = cli(g.env, ["done", id, "--token", token, "--summary", "all green", "--json"]);
	assert.equal(done.code, 0, done.stderr);
	assert.equal(done.json.task.state, "done");
	flushCallbacks(g.env);

	let calls = srv.calls();
	assert.equal(calls.length, 4, "one callback per state change");
	assert.deepEqual(
		calls.map((c) => c.headers["x-taskboard-event"]),
		["task.created", "task.claimed", "task.progressed", "task.done"],
	);
	for (const call of calls) {
		assert.equal(call.method, "POST");
		assert.equal(call.url, "/hook");
		assert.equal(call.headers["x-taskboard-token"], "tok-1");
		assert.ok(call.headers["x-taskboard-delivery"], "must carry delivery id");
		assert.equal(call.headers["x-taskboard-event"], JSON.parse(call.body).event);
		verifySignature(call, "s3cret");
		const body = JSON.parse(call.body);
		assert.equal(body.schema, CALLBACK_SCHEMA);
		assert.equal(body.id, call.headers["x-taskboard-delivery"]);
		assert.equal(body.task.id, id);
		assert.equal(typeof body.emittedAt, "string");
	}
	const doneBody = JSON.parse(calls[3].body);
	assert.equal(doneBody.task.state, "done");
	assert.equal(doneBody.detail.summary, "all green");
	assert.equal(JSON.parse(calls[0].body).task.state, "todo");

	const audit = showTask(id, { env: g.env }).events.filter((e) => e.event.startsWith("callback."));
	assert.equal(audit.filter((e) => e.event === "callback.sent").length, 4);
	assert.equal(audit.filter((e) => e.event === "callback.failed").length, 0);

	// 阴控：done 幂等重放不产生新 event ⇒ 不重复投递
	const replay = cli(g.env, ["done", id, "--token", token, "--summary", "all green", "--json"]);
	assert.equal(replay.code, 0, replay.stderr);
	assert.equal(replay.json.idempotent_replay, true);
	assert.equal(srv.calls().length, 4, "idempotent replay must not redeliver");
	assert.equal(showTask(id, { env: g.env }).events.filter((e) => e.event === "callback.sent").length, 4);

	// fail / block 两类事件也映射到契约事件
	const b = cli(g.env, ["create", "cb fail", "--cwd", g.cwd, "--json"]).json.task;
	const cb = cli(g.env, ["claim", b.id, "--json"]).json;
	assert.equal(cli(g.env, ["fail", b.id, "--token", cb.token, "--error", "boom", "--json"]).code, 0);
	const c = cli(g.env, ["create", "cb block", "--cwd", g.cwd, "--json"]).json.task;
	const cc = cli(g.env, ["claim", c.id, "--json"]).json;
	assert.equal(cli(g.env, ["block", c.id, "--token", cc.token, "--needs", "human", "--json"]).code, 0);
	flushCallbacks(g.env);
	calls = srv.calls();
	assert.deepEqual(calls.slice(4).map((x) => x.headers["x-taskboard-event"]), [
		"task.created",
		"task.claimed",
		"task.failed",
		"task.created",
		"task.claimed",
		"task.blocked",
	]);
});

test("callback: failure isolation + retry reuses delivery id + receiver-side idempotent dedupe", async (t) => {
	const g = tempBoard("cb-retry-");
	t.after(() => g.cleanup());
	const srv = startCallbackServer(t, g.dir, { status: 200, failFirst: 1, dedupe: true });
	setCallbackEnv(g.env, srv.url, { maxAttempts: 3, retryBackoffMs: 10 });

	const created = cli(g.env, ["create", "cb retry", "--cwd", g.cwd, "--json"]);
	assert.equal(created.code, 0, "callback failure must not flip create result/exit code");
	const id = created.json.task.id;
	assert.equal(created.json.task.state, "todo");
	flushCallbacks(g.env);

	const calls = srv.calls();
	assert.equal(calls.length, 2, "first attempt 500 then one retry");
	assert.equal(calls[0].status, 500);
	assert.equal(calls[1].status, 200);
	assert.equal(calls[0].duplicate, false);
	assert.equal(calls[1].duplicate, false);
	assert.equal(calls[0].headers["x-taskboard-delivery"], calls[1].headers["x-taskboard-delivery"], "retry must reuse delivery id");
	assert.equal(calls[0].body, calls[1].body, "retry must resend identical payload");
	verifySignature(calls[0], "s3cret");
	verifySignature(calls[1], "s3cret");

	const events = showTask(id, { env: g.env }).events;
	const retryEv = events.filter((e) => e.event === "callback.retry");
	assert.equal(retryEv.length, 1);
	assert.equal(retryEv[0].detail.attempt, 1);
	assert.equal(retryEv[0].detail.status, 500);
	const sentEv = events.filter((e) => e.event === "callback.sent");
	assert.equal(sentEv.length, 1);
	assert.equal(sentEv[0].detail.attempts, 2);
	assert.equal(events.filter((e) => e.event === "callback.failed").length, 0);

	// 重放同一 delivery（模拟接收端重复收到）：接收端按 X-Taskboard-Delivery 幂等去重，不重复接收
	const dup = await fetch(srv.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-taskboard-delivery": calls[1].headers["x-taskboard-delivery"],
			"x-taskboard-event": calls[1].headers["x-taskboard-event"],
		},
		body: calls[1].body,
	});
	const dupJson = await dup.json();
	assert.equal(dup.status, 200);
	assert.equal(dupJson.duplicate, true, "receiver must see duplicate delivery id");
	const afterDup = srv.calls();
	assert.equal(afterDup.length, 3);
	assert.equal(afterDup[2].duplicate, true);
});

test("callback: timeout is fail-soft and audited; main flow create/claim/done still succeeds", (t) => {
	const g = tempBoard("cb-timeout-");
	t.after(() => g.cleanup());
	const srv = startCallbackServer(t, g.dir, { status: 200, delayMs: 800 });
	setCallbackEnv(g.env, srv.url, { timeoutMs: 150, maxAttempts: 1, retryBackoffMs: 0 });

	const started = Date.now();
	const created = cli(g.env, ["create", "cb timeout", "--cwd", g.cwd, "--json"]);
	assert.equal(created.code, 0, created.stderr);
	const id = created.json.task.id;
	const claimed = cli(g.env, ["claim", id, "--json"]);
	assert.equal(claimed.code, 0, claimed.stderr);
	const done = cli(g.env, ["done", id, "--token", claimed.json.token, "--summary", "ok", "--json"]);
	assert.equal(done.code, 0, done.stderr);
	assert.equal(done.json.task.state, "done");
	assert.ok(Date.now() - started < 1000, "writes must return before callback timeout completes");
	flushCallbacks(g.env);
	assert.ok(Date.now() - started < 5000, "timeout must be bounded, not hang the write path");

	const events = showTask(id, { env: g.env }).events;
	const failed = events.filter((e) => e.event === "callback.failed");
	assert.equal(failed.length, 3, "create/claim/done each audit a timeout failure");
	for (const f of failed) {
		assert.equal(f.detail.reason, "timeout");
		assert.equal(f.detail.attempts, 1);
	}
	assert.equal(events.filter((e) => e.event === "callback.sent").length, 0);
});

test("callback: non-retryable 4xx is not retried; invalid config is audited without blocking; no config/no match are silent controls", (t) => {
	// 4xx 不重试
	const g1 = tempBoard("cb-4xx-");
	t.after(() => g1.cleanup());
	const srv1 = startCallbackServer(t, g1.dir, { status: 400 });
	setCallbackEnv(g1.env, srv1.url, { maxAttempts: 3, retryBackoffMs: 0 });
	const c1 = cli(g1.env, ["create", "cb 400", "--cwd", g1.cwd, "--json"]);
	assert.equal(c1.code, 0, c1.stderr);
	flushCallbacks(g1.env);
	assert.equal(srv1.calls().length, 1, "4xx must not retry");
	const f1 = showTask(c1.json.task.id, { env: g1.env }).events.filter((e) => e.event === "callback.failed");
	assert.equal(f1.length, 1);
	assert.equal(f1[0].detail.reason, "http-status");
	assert.equal(f1[0].detail.status, 400);
	assert.equal(f1[0].detail.attempts, 1);
	assert.equal(showTask(c1.json.task.id, { env: g1.env }).events.filter((e) => e.event === "callback.retry").length, 0);

	// 非法配置：不阻断，审计 callback.failed(invalid-config)
	const g2 = tempBoard("cb-badcfg-");
	t.after(() => g2.cleanup());
	g2.env.PI_TASKBOARD_CALLBACKS = "{not-json";
	const c2 = cli(g2.env, ["create", "cb badcfg", "--cwd", g2.cwd, "--json"]);
	assert.equal(c2.code, 0, c2.stderr);
	assert.equal(c2.json.task.state, "todo");
	const f2 = showTask(c2.json.task.id, { env: g2.env }).events.filter((e) => e.event === "callback.failed");
	assert.equal(f2.length, 1);
	assert.equal(f2[0].detail.reason, "invalid-config");

	// 阴控：未配置回调 ⇒ 零请求、零 callback.* 审计
	const g3 = tempBoard("cb-none-");
	t.after(() => g3.cleanup());
	const srv3 = startCallbackServer(t, g3.dir, { status: 200 });
	g3.env.PI_TASKBOARD_CALLBACK_URL = "";
	const a3 = cli(g3.env, ["create", "cb none", "--cwd", g3.cwd, "--json"]).json.task;
	const cl3 = cli(g3.env, ["claim", a3.id, "--json"]).json;
	assert.equal(cli(g3.env, ["done", a3.id, "--token", cl3.token, "--summary", "ok", "--json"]).code, 0);
	assert.equal(srv3.calls().length, 0);
	assert.equal(showTask(a3.id, { env: g3.env }).events.filter((e) => e.event.startsWith("callback.")).length, 0);

	// 阴控：事件过滤只投递匹配事件
	const g4 = tempBoard("cb-filter-");
	t.after(() => g4.cleanup());
	const srv4 = startCallbackServer(t, g4.dir, { status: 200 });
	setCallbackEnv(g4.env, srv4.url, { events: ["task.done"] });
	const a4 = cli(g4.env, ["create", "cb filter", "--cwd", g4.cwd, "--json"]).json.task;
	const cl4 = cli(g4.env, ["claim", a4.id, "--json"]).json;
	assert.equal(srv4.calls().length, 0, "created/claimed filtered out");
	assert.equal(cli(g4.env, ["done", a4.id, "--token", cl4.token, "--summary", "ok", "--json"]).code, 0);
	flushCallbacks(g4.env);
	const calls4 = srv4.calls();
	assert.equal(calls4.length, 1);
	assert.equal(calls4[0].headers["x-taskboard-event"], "task.done");

	// 阴控：board 过滤不匹配 ⇒ 零投递
	const g5 = tempBoard("cb-board-");
	t.after(() => g5.cleanup());
	const srv5 = startCallbackServer(t, g5.dir, { status: 200 });
	setCallbackEnv(g5.env, srv5.url, { board: "other-board" });
	const a5 = cli(g5.env, ["create", "cb board", "--cwd", g5.cwd, "--json"]).json.task;
	const cl5 = cli(g5.env, ["claim", a5.id, "--json"]).json;
	assert.equal(cli(g5.env, ["done", a5.id, "--token", cl5.token, "--summary", "ok", "--json"]).code, 0);
	flushCallbacks(g5.env);
	assert.equal(srv5.calls().length, 0);
});
