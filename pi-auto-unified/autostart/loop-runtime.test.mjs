// Real Pi TUI lifecycle, real auto + handoff; only model responses are scripted.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, SessionManager,
} from "@earendil-works/pi-coding-agent";
import { loadExtension, makeAgentDir } from "../../pi-agent-handoff/test/harness.mjs";
import auto from "../pi-auto/extensions/pi-auto.ts";
import boot from "../pi-auto-boot/extensions/pi-auto-boot.ts";
import { waitFor } from "../pi-auto/test/helpers.mjs";

function reply(model, part) {
	const stream = createAssistantMessageEventStream();
	const stopReason = part.type === "toolCall" ? "toolUse" : "stop";
	const message = {
		role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
		content: [part], stopReason,
		usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
	stream.push({ type: "done", reason: stopReason, message });
	return stream;
}

test("boot → two loop messages → session_handoff → replacement kickoff → off", async () => {
	const agent = makeAgentDir();
	const cwd = agent.dir;
	let runtime;
	try {
		Object.assign(process.env, {
			PI_BOOT: "1", PI_AUTO_LOOP: "on", PI_AUTO_DEFAULT_ON: "1", PI_AUTO_HANDOFF: "auto",
			PI_AUTO_AGENT_STATE: join(cwd, "state/auto"), PI_AUTO_WECHAT_CLI: join(cwd, "no-gateway"),
			PI_AUTO_HANDOFF_AT: "90", PI_AUTO_WAKE_MS: "0", PI_AUTO_NIGHT_REMIND: "off",
		});
		mkdirSync(join(cwd, ".pi/boot"), { recursive: true });
		writeFileSync(join(cwd, ".pi/boot/INBOX.md"), "Start the offline test.");
		writeFileSync(join(cwd, "models.json"), JSON.stringify({ providers: { fixture: {
			api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "test-only", models: [{ id: "fake" }],
		} } }));
		writeFileSync(join(cwd, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "fake" }));
		const handoff = await loadExtension(cwd);
		const calls = [];
		const settled = [];
		const script = [
			{ type: "text", text: "one" },
			{ type: "text", text: "two" },
			{ type: "toolCall", id: "handoff", name: "session_handoff", arguments: {
				brief: "The two iterations are done. Verify the new session and switch auto off now.",
			} },
			{ type: "toolCall", id: "stop", name: "auto_switch", arguments: { action: "off" } },
			{ type: "text", text: "finished" },
		];
		const create = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({ cwd, agentDir,
				resourceLoaderOptions: { extensionFactories: [auto, boot, handoff.default] },
			});
			services.modelRuntime.streamSimple = (model, context) => {
				const part = script[calls.length];
				calls.push({ session: sessionManager.getSessionId(), last: JSON.stringify(context.messages.at(-1)) });
				if (!part) throw new Error("unexpected extra continuation");
				return reply(model, part);
			};
			return { ...await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
		};
		runtime = await createAgentSessionRuntime(create, { cwd, agentDir: cwd, sessionManager: SessionManager.create(cwd, join(cwd, "sessions")) });
		const bind = async (session) => {
			session.subscribe((event) => {
				if (event.type === "agent_settled") settled.push(session.sessionManager.getSessionId());
			});
			await session.bindExtensions({ mode: "tui", commandContextActions: {
				newSession: (options) => runtime.newSession(options), waitForIdle: () => session.waitForIdle(),
			} });
		};
		runtime.setRebindSession(bind);
		await bind(runtime.session);
		await waitFor(() => settled.length >= 2, { timeoutMs: 5000 });
		assert.equal(calls.length, 5, JSON.stringify(calls));
		assert.match(calls[0].last, /Start the offline test/);
		assert.match(calls[1].last, /续轮 #1/);
		assert.match(calls[2].last, /续轮 #2/);
		assert.match(calls[3].last, /交接进度文件/);
		assert.notEqual(calls[2].session, calls[3].session);
		assert.deepEqual(settled, [calls[0].session, calls[3].session]);
		assert.match(readFileSync(join(cwd, "state/auto/audit.log"), "utf8"), /handoff-pending/);
	} finally {
		await runtime?.dispose();
		agent.cleanup();
	}
});
