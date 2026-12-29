// 等待件心跳（lease）：hub 代管会话里有活跃等待件时周期续活（suite-triage-r1 D lane）。
//
// 背景：hub 每 60s 按 lastActivity 回收空闲会话（IDLE_MS=600s / EVICT_IDLE_MS=30s），而 auto_bg /
// auto_timer 的唤醒是进程内的 —— 会话被停 ⇒ 唤醒丢失、命令照跑。这里用本地 fake HTTP server 钉住口径：
//   - 有活跃 bg 等待件 + PI_HUB 环境 ⇒ 收到 POST /v1/sessions/<sessionId>/lease，Authorization = Bearer <PI_HUB_TOKEN>；
//   - 等待件结束 / auto_switch off 后不再发（阴性控制）；
//   - 缺 PI_HUB_TOKEN 或 PI_HUB ⇒ 0 请求、不抛（非 hub 会话行为零变化）；
//   - hub 500 / 拒连 ⇒ 静默不抛、不阻断等待件唤醒。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createHost, sleep, waitFor } from "./helper.mjs";
import { removeWaitingEntries, writeWaitingEntry } from "../../pi-auto-core/index.mjs";
import { MAX_TIMEOUT_MS } from "pi-auto-core";
import { DEFAULT_LEASE_MS, MIN_LEASE_MS, leaseIntervalMs, leaseUrl, resolveLeaseEndpoint } from "../src/lease.ts";

/** 本地 fake hub：记下每个请求的 method / url / authorization。 */
function startLeaseServer({ status = 200 } = {}) {
	const requests = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization ?? null, body });
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(status === 200 ? { ok: true, live: true, status: "idle" } : { ok: false, error: "fake 500" }));
		});
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			resolve({
				url: `http://127.0.0.1:${port}`,
				requests,
				close: () =>
					new Promise((done) => {
						server.closeAllConnections?.();
						server.close(() => done());
					}),
			});
		});
	});
}

/** 配好 hub 会话环境（三件套 + 下限间隔 1000ms：再小会被 leaseIntervalMs 夹回下限）。 */
function armHubEnv(url, { token = "narrow-sess-token", intervalMs = "1000" } = {}) {
	process.env.PI_HUB = "1";
	process.env.PI_HUB_URL = url;
	process.env.PI_HUB_TOKEN = token;
	process.env.PI_AUTO_LEASE_MS = intervalMs;
}

test("lease 口径：默认 10s、PI_AUTO_LEASE_MS 覆盖、只认 http(s) 且三件套齐全", () => {
	const saved = { ...process.env };
	try {
		delete process.env.PI_AUTO_LEASE_MS;
		assert.equal(leaseIntervalMs(), DEFAULT_LEASE_MS);
		assert.equal(DEFAULT_LEASE_MS, 10_000);
		process.env.PI_AUTO_LEASE_MS = "5000";
		assert.equal(leaseIntervalMs(), 5000, "正常覆盖值应生效");
		// 坏值回落默认（不能把心跳打成 0 或 NaN）
		for (const bad of ["", "   ", "abc", "0", "-5", "-0.5", "Infinity", "NaN"]) {
			process.env.PI_AUTO_LEASE_MS = bad;
			assert.equal(leaseIntervalMs(), DEFAULT_LEASE_MS, `坏值 ${JSON.stringify(bad)} 应回落默认`);
		}
		// 过小值按安全下限算："0.5" / "1" 不得变成 0/1ms 轮询
		assert.equal(MIN_LEASE_MS, 1_000);
		for (const small of ["0.5", "1", "250", "999", "999.9"]) {
			process.env.PI_AUTO_LEASE_MS = small;
			assert.equal(leaseIntervalMs(), MIN_LEASE_MS, `过小值 ${JSON.stringify(small)} 应按下限 ${MIN_LEASE_MS}ms`);
		}
		assert.equal(leaseIntervalMs({ PI_AUTO_LEASE_MS: "0.5" }), MIN_LEASE_MS, "显式传 env 也守下限");
		assert.equal(leaseIntervalMs({ PI_AUTO_LEASE_MS: "1000" }), MIN_LEASE_MS);
		// 超过 2^31-1 的 interval 会被 Node 钳成 1ms（忙轮询）⇒ 夹到上限
		for (const huge of [String(MAX_TIMEOUT_MS + 1), String(MAX_TIMEOUT_MS * 10), "1e300"]) {
			assert.equal(leaseIntervalMs({ PI_AUTO_LEASE_MS: huge }), MAX_TIMEOUT_MS, `超上限 ${huge} 夹到 MAX_TIMEOUT_MS`);
		}

		assert.equal(resolveLeaseEndpoint({ PI_HUB: "1", PI_HUB_URL: "http://127.0.0.1:6768", PI_HUB_TOKEN: "t" })?.url, "http://127.0.0.1:6768");
		assert.equal(resolveLeaseEndpoint({ PI_HUB: "1", PI_HUB_URL: "https://hub.local", PI_HUB_TOKEN: "t" })?.url, "https://hub.local");
		// 阴性控制：缺一不可 / 非 http(s) 一律不发
		assert.equal(resolveLeaseEndpoint({ PI_HUB_URL: "http://127.0.0.1:6768", PI_HUB_TOKEN: "t" }), undefined, "缺 PI_HUB=1");
		assert.equal(resolveLeaseEndpoint({ PI_HUB: "1", PI_HUB_URL: "http://127.0.0.1:6768" }), undefined, "缺 PI_HUB_TOKEN");
		assert.equal(resolveLeaseEndpoint({ PI_HUB: "1", PI_HUB_TOKEN: "t" }), undefined, "缺 PI_HUB_URL");
		assert.equal(resolveLeaseEndpoint({ PI_HUB: "1", PI_HUB_URL: "file:///tmp/x", PI_HUB_TOKEN: "t" }), undefined, "非 http(s)");
		assert.equal(leaseUrl({ url: "http://127.0.0.1:6768", token: "t" }, "sess-1"), "http://127.0.0.1:6768/v1/sessions/sess-1/lease");
	} finally {
		for (const key of ["PI_HUB", "PI_HUB_URL", "PI_HUB_TOKEN", "PI_AUTO_LEASE_MS"]) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	}
});

test("严格门槛：配置目录里有 listen.json/token 也不回退，只认 PI_HUB=1 + 显式 URL/TOKEN", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-strict-gate-"));
	try {
		fs.writeFileSync(path.join(dir, "listen.json"), JSON.stringify({ host: "127.0.0.1", port: 6768 }));
		fs.writeFileSync(path.join(dir, "token"), "main-token\n");
		const baseEnv = { PI_HUB_CONFIG_DIR: dir, HOME: dir };
		assert.equal(resolveLeaseEndpoint({ ...baseEnv, PI_HUB: "1" }), undefined, "缺 URL/TOKEN 时不得读 listen.json/token");
		assert.equal(
			resolveLeaseEndpoint({ ...baseEnv, PI_HUB: "1", PI_HUB_URL: "http://127.0.0.1:6768" }),
			undefined,
			"缺 PI_HUB_TOKEN 时不得回退 token 文件",
		);
		assert.deepEqual(
			resolveLeaseEndpoint({ ...baseEnv, PI_HUB: "1", PI_HUB_URL: "http://127.0.0.1:6768", PI_HUB_TOKEN: "narrow" }),
			{ url: "http://127.0.0.1:6768", token: "narrow" },
			"显式 URL/TOKEN 优先，不读 token 文件",
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("有活跃 bg 等待件 + hub 环境 ⇒ 收到 POST /v1/sessions/<id>/lease 且 Authorization 正确（并周期续）", async () => {
	const hub = await startLeaseServer();
	const h = createHost({ cwd: "/tmp" });
	try {
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		const run = await h.callTool("auto_bg", { action: "run", command: "sleep 30" });
		assert.ok(run.details?.job?.id, "bg 命令应起成功");

		assert.ok(await waitFor(() => hub.requests.length >= 1, { timeoutMs: 2_000 }), "等待件在 + hub 环境齐 ⇒ 必须收到 lease 请求");
		const req = hub.requests[0];
		assert.equal(req.method, "POST");
		assert.equal(req.url, "/v1/sessions/sess-1/lease");
		assert.equal(req.authorization, "Bearer narrow-sess-token", "Authorization 按 hub 约定：Bearer <PI_HUB_TOKEN>");

		const before = hub.requests.length;
		assert.ok(await waitFor(() => hub.requests.length > before, { timeoutMs: 3_000 }), "心跳要周期续，不是只发一次");
		await h.callTool("auto_bg", { action: "cancel", id: "all" });
	} finally {
		h.cleanup();
		await hub.close();
	}
});

test("阴性控制：等待件结束之后不再发 lease（计时器 cancel 后 0 新增）", async () => {
	const hub = await startLeaseServer();
	const h = createHost();
	try {
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		assert.ok(await waitFor(() => hub.requests.length >= 1, { timeoutMs: 2_000 }), "等待件在时应收到 lease");

		await h.callTool("auto_timer", { action: "cancel", id: "all" });
		await sleep(60); // 让已在途的那一次落地后再取基线
		const baseline = hub.requests.length;
		await sleep(1_200); // 跨过至少一个 1000ms 心跳周期
		assert.equal(hub.requests.length, baseline, "等待件没了之后一个 lease 都不许再发");
	} finally {
		h.cleanup();
		await hub.close();
	}
});

test("阴性控制：auto_switch off 之后不再发 lease（开关关掉 = 本会话不再被等待件叫醒）", async () => {
	const hub = await startLeaseServer();
	const h = createHost();
	try {
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		assert.ok(await waitFor(() => hub.requests.length >= 1, { timeoutMs: 2_000 }), "off 之前应有 lease");

		await h.callTool("auto_switch", { action: "off", note: "收工" });
		await sleep(60);
		const baseline = hub.requests.length;
		await sleep(1_200); // 跨过至少一个 1000ms 心跳周期
		assert.equal(hub.requests.length, baseline, "off 之后 lease 必须停（条目还在盘上也不续）");
		assert.equal(h.state().keepAlive, false, "off 语义不变");
	} finally {
		h.cleanup();
		await hub.close();
	}
});

test("阴性控制：bg 命令自然结单（唤醒之后）不再发 lease", async () => {
	const hub = await startLeaseServer();
	const h = createHost({ cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		await h.callTool("auto_bg", { action: "run", command: "sleep 0.15; exit 3" });
		assert.ok(await waitFor(() => hub.requests.length >= 1, { timeoutMs: 2_000 }), "结单前应有 lease 在跑");
		assert.ok(await waitFor(() => h.woken().some((m) => /rc=3/.test(m.text)), { timeoutMs: 3_000 }), "命令结束应叫醒本会话");

		await sleep(60);
		const baseline = hub.requests.length;
		await sleep(1_200); // 跨过至少一个 1000ms 心跳周期
		assert.equal(hub.requests.length, baseline, "bg 结单之后 lease 必须停");
	} finally {
		h.cleanup();
		await hub.close();
	}
});

test("阴性控制：缺 PI_HUB_TOKEN / 缺 PI_HUB / 无等待件 ⇒ 0 请求且不抛（非 hub 会话零行为变化）", async () => {
	const hub = await startLeaseServer();
	try {
		// A. PI_HUB=1 + URL 齐，但缺 PI_HUB_TOKEN
		const missingToken = createHost();
		try {
			delete process.env.PI_HUB_TOKEN;
			process.env.PI_HUB = "1";
			process.env.PI_HUB_URL = hub.url;
			process.env.PI_AUTO_LEASE_MS = "1000";
			await missingToken.boot({ reason: "startup" });
			await missingToken.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
			await sleep(120);
			assert.equal(hub.requests.length, 0, "缺 PI_HUB_TOKEN 不许发请求");
		} finally {
			missingToken.cleanup();
		}

		// B. URL + TOKEN 齐，但没有 PI_HUB=1（非 hub 会话）
		const nonHub = createHost();
		try {
			delete process.env.PI_HUB;
			process.env.PI_HUB_URL = hub.url;
			process.env.PI_HUB_TOKEN = "tok";
			process.env.PI_AUTO_LEASE_MS = "1000";
			await nonHub.boot({ reason: "startup" });
			await nonHub.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
			await sleep(120);
			assert.equal(hub.requests.length, 0, "非 hub 会话零行为变化");
		} finally {
			nonHub.cleanup();
		}

		// C. 环境齐全但没有等待件 ⇒ 不建心跳（启动本身不续）
		const idle = createHost();
		try {
			armHubEnv(hub.url);
			await idle.boot({ reason: "startup" });
			await sleep(120);
			assert.equal(hub.requests.length, 0, "没有等待件就不续 lease");
		} finally {
			idle.cleanup();
		}
	} finally {
		await hub.close();
	}
});

test("Q5 waiting：keepAlive=false 但有效 expectWake ⇒ 续 lease；过期/撤回即停", async () => {
	const hub = await startLeaseServer();
	const h = createHost({ on: false, sessionId: "sess-1" });
	try {
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		await sleep(80);
		assert.equal(hub.requests.length, 0, "无 waiting 且 keepAlive=false ⇒ 不续租（阴控）");
		const deadline = new Date(Date.now() + 60_000).toISOString();
		assert.equal(
			writeWaitingEntry({ pid: process.pid, sessionId: "sess-1", source: "taskboard", since: new Date().toISOString(), deadline, ref: "t-1" }),
			true,
		);
		assert.ok(await waitFor(() => hub.requests.length >= 1, { timeoutMs: 2_000 }), "有效 waiting ⇒ keepAlive=false 也要续 lease");
		assert.equal(hub.requests[0].url, "/v1/sessions/sess-1/lease");
		removeWaitingEntries({ pid: process.pid, sessionId: "sess-1", source: "taskboard" });
		await sleep(60);
		const baseline = hub.requests.length;
		await sleep(1_200);
		assert.equal(hub.requests.length, baseline, "撤回 waiting 后 lease 必须停");
	} finally {
		try { removeWaitingEntries({ pid: process.pid, sessionId: "sess-1" }); } catch { /* ignore */ }
		h.cleanup();
		await hub.close();
	}
});

test("hub 500 ⇒ lease 失败静默不抛，且不阻断等待件唤醒", async () => {
	const hub = await startLeaseServer({ status: 500 });
	const h = createHost();
	try {
		armHubEnv(hub.url, { intervalMs: "1000" });
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "60ms", note: "到点看批" });

		assert.ok(await waitFor(() => h.woken().length > 0, { timeoutMs: 3_000 }), "500 的 lease 不许阻断计时器唤醒");
		assert.match(h.woken()[0].text, /计时器到点/);
		assert.ok(hub.requests.length >= 1, "必须真的尝试过 lease（否则这条测试是空转）");
	} finally {
		h.cleanup();
		await hub.close();
	}
});

test("hub 拒连 ⇒ lease 失败静默不抛，且不阻断等待件唤醒", async () => {
	const dead = await startLeaseServer();
	const deadUrl = dead.url;
	await dead.close();
	const h = createHost();
	try {
		armHubEnv(deadUrl, { intervalMs: "1000" });
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "60ms", note: "到点看批" });

		assert.ok(await waitFor(() => h.woken().length > 0, { timeoutMs: 3_000 }), "拒连的 lease 不许阻断计时器唤醒");
		assert.match(h.woken()[0].text, /计时器到点/);
		await sleep(60); // 多跑几拍：拒连的失败同样静默（不抛、不带崩测试进程）
	} finally {
		h.cleanup();
	}
});
