import assert from "node:assert/strict";
import test from "node:test";
import { createHost, waitFor } from "./helpers.mjs";
import { writeWaitingEntry, removeWaitingEntries } from "pi-auto-core/waiting";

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

test("A2 新宿主：等待件出现注册会话级 provider，取消后释放", async () => {
	const registry = installFakeRegistry();
	const h = createHost();
	try {
		await h.boot({ reason: "startup" });
		assert.equal(registry.providers.size, 0, "无等待件时不注册（阴控）");

		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }), "等待件出现必须注册 provider");
		const provider = [...registry.providers][0];
		assert.equal(provider.sessionId, "sess-1");
		assert.equal(provider.isActive(), true, "等待判据直接复用本包 hasWaiting");
		assert.equal(registry.calls[0].action, "register");
		assert.equal(registry.calls[0].sessionId, "sess-1");


		await h.callTool("auto_timer", { action: "cancel", id: "all" });
		assert.ok(await waitFor(() => registry.providers.size === 0, { timeoutMs: 1000 }), "等待件撤销必须 release 注册");
		assert.equal(registry.calls.filter((c) => c.action === "release").length, 1);
	} finally {
		h.cleanup();
		registry.cleanup();
	}
});

test("A2 覆盖 timer 到期：计时器自然到点后释放 provider", async () => {
	const registry = installFakeRegistry();
	const h = createHost();
	try {
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "60ms", note: "到点" });
		assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }));
		assert.ok(await waitFor(() => h.woken().some((m) => /计时器到点/.test(m.text)), { timeoutMs: 2000 }));
		assert.ok(await waitFor(() => registry.providers.size === 0, { timeoutMs: 1000 }), "timer 到期后释放");
	} finally {
		h.cleanup();
		registry.cleanup();
	}
});

test("A2 覆盖 bg 结束：后台命令自然结单后释放 provider", async () => {
	const registry = installFakeRegistry();
	const h = createHost({ cwd: "/tmp" });
	try {
		process.env.PI_AUTO_BG_POLL_MS = "20";
		await h.boot({ reason: "startup" });
		await h.callTool("auto_bg", { action: "run", command: "sleep 0.15; exit 3" });
		assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }));
		assert.ok(await waitFor(() => h.woken().some((m) => /rc=3/.test(m.text)), { timeoutMs: 3000 }));
		assert.ok(await waitFor(() => registry.providers.size === 0, { timeoutMs: 1000 }), "bg 结单后释放");
	} finally {
		h.cleanup();
		registry.cleanup();
	}
});

test("A2 切会话：sessionId 改变后释放旧会话 provider 并注册新会话", async () => {
	const registry = installFakeRegistry();
	const h = createHost({ on: false, sessionId: "sess-1" });
	try {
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
	}
});

test("A2 reload / 关闭：session_shutdown 释放 provider；重新 session_start 后再次注册", async () => {
	const registry = installFakeRegistry();
	const h = createHost();
	try {
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等批" });
		assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }));

		await h.shutdown("reload");
		assert.ok(await waitFor(() => registry.providers.size === 0, { timeoutMs: 1000 }), "reload/shutdown 必须释放");
		assert.ok(registry.calls.some((c) => c.action === "release"));

		// reload 后是新的扩展实例：同一 registry 上重新按会话注册（旧实例已释放）。
		const h2 = createHost();
		try {
			await h2.boot({ reason: "reload" });
			await h2.callTool("auto_timer", { action: "set", after: "2h", note: "reload 后" });
			assert.ok(await waitFor(() => registry.providers.size === 1, { timeoutMs: 1000 }), "reload 后重新注册");
		} finally {
			h2.cleanup();
		}
	} finally {
		h.cleanup();
		registry.cleanup();
	}
});

for (const registry of [undefined, { version: 2, register() { assert.fail(); } }, { version: 1, register() { throw Error("offline"); } }]) {
  test("missing or unavailable registry does not prevent local timers (" + registry?.version + ")", async (t) => {
    globalThis[REGISTRY_KEY] = registry;
    t.after(() => { delete globalThis[REGISTRY_KEY]; });
    const h = createHost();
    t.after(() => h.cleanup());
    await h.boot();
    await h.callTool("auto_timer", { action: "set", after: "2h", note: "local" });
    assert.equal(h.units.timer.count(), 1);
  });
}
