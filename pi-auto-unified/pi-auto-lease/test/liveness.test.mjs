// A2：通用后台工作 provider 的会话级注册/注销。
//
// 契约来自 hub `session-liveness.mjs`（只读参考，不改 hub）：宿主在 factory 安装
// `globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")]`，扩展按会话注册 provider 并拿 release；
// `isActive()` 用本包自己的等待件判据（timer/bg/expectWake）。
// 新宿主：注册 provider 后不再依赖 HTTP lease 心跳；旧宿主（没有 registry）才按能力回退到 HTTP lease。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import { createHost, sleep, waitFor } from "./helper.mjs";
import { statePath, writeWaitingEntry, removeWaitingEntries } from "../../pi-auto-core/index.mjs";

const REGISTRY_KEY = Symbol.for("@agegr/pi-web/session-liveness/v1");

function installFakeRegistry() {
	const providers = new Set();
	const calls = [];
	const registry = {
		version: 1,
		register(provider) {
			if (!provider || typeof provider.isActive !== "function" || !provider.sessionId) {
				throw new TypeError("invalid session liveness provider");
			}
			providers.add(provider);
			calls.push({ action: "register", sessionId: provider.sessionId, name: provider.name });
			return () => {
				if (providers.delete(provider)) calls.push({ action: "release", sessionId: provider.sessionId });
			};
		},
	};
	globalThis[REGISTRY_KEY] = registry;
	return {
		providers,
		calls,
		cleanup() {
			if (globalThis[REGISTRY_KEY] === registry) delete globalThis[REGISTRY_KEY];
		},
	};
}

function startLeaseServer() {
	const requests = [];
	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			requests.push({ method: req.method, url: req.url, body });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, live: true }));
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

function armHubEnv(url) {
	process.env.PI_HUB = "1";
	process.env.PI_HUB_URL = url;
	process.env.PI_HUB_TOKEN = "narrow-sess-token";
	process.env.PI_AUTO_LEASE_MS = "1000";
}

test("A2 新宿主：等待件出现注册会话级 provider，取消后释放且不发 HTTP lease", async () => {
	const registry = installFakeRegistry();
	const hub = await startLeaseServer();
	const h = createHost();
	try {
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		assert.equal(registry.providers.size, 0, "无等待件时不注册（阴控）");

		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }), "等待件出现必须注册 provider");
		const provider = [...registry.providers][0];
		assert.equal(provider.sessionId, "sess-1");
		assert.equal(provider.isActive(), true, "等待判据直接复用本包 hasWaiting");
		assert.equal(registry.calls[0].action, "register");
		assert.equal(registry.calls[0].sessionId, "sess-1");

		await sleep(100);
		assert.equal(hub.requests.length, 0, "新宿主走通用 provider，不再发 HTTP lease");

		await h.callTool("auto_timer", { action: "cancel", id: "all" });
		assert.ok(await waitFor(() => registry.providers.size === 0, { timeoutMs: 1000 }), "等待件撤销必须 release 注册");
		assert.equal(registry.calls.filter((c) => c.action === "release").length, 1);
	} finally {
		h.cleanup();
		registry.cleanup();
		await hub.close();
	}
});

test("A2 覆盖 timer 到期：计时器自然到点后释放 provider", async () => {
	const registry = installFakeRegistry();
	const hub = await startLeaseServer();
	const h = createHost();
	try {
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "60ms", note: "到点" });
		assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }));
		assert.ok(await waitFor(() => h.woken().some((m) => /计时器到点/.test(m.text)), { timeoutMs: 2000 }));
		assert.ok(await waitFor(() => registry.providers.size === 0, { timeoutMs: 1000 }), "timer 到期后释放");
	} finally {
		h.cleanup();
		registry.cleanup();
		await hub.close();
	}
});

test("A2 覆盖 bg 结束：后台命令自然结单后释放 provider", async () => {
	const registry = installFakeRegistry();
	const hub = await startLeaseServer();
	const h = createHost({ cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		await h.callTool("auto_bg", { action: "run", command: "sleep 0.15; exit 3" });
		assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }));
		assert.ok(await waitFor(() => h.woken().some((m) => /rc=3/.test(m.text)), { timeoutMs: 3000 }));
		assert.ok(await waitFor(() => registry.providers.size === 0, { timeoutMs: 1000 }), "bg 结单后释放");
	} finally {
		h.cleanup();
		registry.cleanup();
		await hub.close();
	}
});

test("A2 切会话：sessionId 改变后释放旧会话 provider 并注册新会话", async () => {
	const registry = installFakeRegistry();
	const hub = await startLeaseServer();
	const h = createHost({ on: false, sessionId: "sess-1" });
	try {
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		const deadline = new Date(Date.now() + 60_000).toISOString();
		assert.equal(
			writeWaitingEntry({ pid: process.pid, sessionId: "sess-1", source: "taskboard", since: new Date().toISOString(), deadline, ref: "t-1" }),
			true,
		);
		await h.turnEnd();
		assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }));
		assert.equal([...registry.providers][0].sessionId, "sess-1");

		// 模拟 /new 或 fork：宿主切换当前会话 id，状态与 waiting 条目随之切到 sess-2。
		h.setSessionId("sess-2");
		assert.equal(
			writeWaitingEntry({ pid: process.pid, sessionId: "sess-2", source: "taskboard", since: new Date().toISOString(), deadline, ref: "t-2" }),
			true,
		);
		await h.emit("session_start", { reason: "new" });
		assert.ok(await waitFor(() => registry.providers.size === 1 && [...registry.providers][0].sessionId === "sess-2", { timeoutMs: 1000 }), "切会话后注册新 id");
		assert.equal(registry.calls.filter((c) => c.action === "release").some((c) => c.sessionId === "sess-1"), true, "旧会话 provider 必须被释放");
	} finally {
		try {
			removeWaitingEntries({ pid: process.pid, sessionId: "sess-1" });
			removeWaitingEntries({ pid: process.pid, sessionId: "sess-2" });
		} catch {
			/* ignore */
		}
		h.cleanup();
		registry.cleanup();
		await hub.close();
	}
});

test("A2 reload / 关闭：session_shutdown 释放 provider；重新 session_start 后再次注册", async () => {
	const registry = installFakeRegistry();
	const hub = await startLeaseServer();
	const h = createHost();
	try {
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }));

		await h.shutdown("reload");
		assert.ok(await waitFor(() => registry.providers.size === 0, { timeoutMs: 1000 }), "reload/shutdown 必须释放");
		assert.ok(registry.calls.some((c) => c.action === "release"));

		// reload 后是新的扩展实例：同一 registry 上重新按会话注册（旧实例已释放）。
		const h2 = createHost();
		try {
			armHubEnv(hub.url);
			await h2.boot({ reason: "reload" });
			await h2.callTool("auto_timer", { action: "set", after: "2h", note: "reload 后" });
			assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }), "reload 后重新注册");
		} finally {
			h2.cleanup();
		}
	} finally {
		h.cleanup();
		registry.cleanup();
		await hub.close();
	}
});

test("A2 旧宿主回退：没有 liveness registry 时继续发 HTTP lease（并随等待件撤销停止）", async () => {
	if (globalThis[REGISTRY_KEY] !== undefined) delete globalThis[REGISTRY_KEY];
	const hub = await startLeaseServer();
	const h = createHost();
	try {
		armHubEnv(hub.url);
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "旧宿主" });
		assert.ok(await waitFor(() => hub.requests.length >= 1, { timeoutMs: 2000 }), "旧宿主按能力回退 HTTP lease");
		assert.equal(hub.requests[0].url, "/v1/sessions/sess-1/lease");
		await h.callTool("auto_timer", { action: "cancel", id: "all" });
		await sleep(60);
		const baseline = hub.requests.length;
		await sleep(1100);
		assert.equal(hub.requests.length, baseline, "等待件撤销后旧路径也停");
	} finally {
		h.cleanup();
		await hub.close();
	}
});
