import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	SessionManager,
} from "@earendil-works/pi-coding-agent";

import { lookupHandoffProvider } from "../src/provider.ts";
import { loadExtension, makeAgentDir } from "./harness.mjs";

test("real Pi runtime: newSession applies the requested model before kickoff without changing defaults", async () => {
	const agent = makeAgentDir();
	const cwd = agent.dir;
	let runtime;
	try {
		writeFileSync(join(agent.dir, "models.json"), JSON.stringify({
			providers: { fixture: {
				api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "test-only",
				models: [{ id: "default" }, { id: "org/target" }],
			} },
		}));
		writeFileSync(join(agent.dir, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "default" }));
		const handoff = await loadExtension(agent.dir);
		const kickoffModels = [];
		let queued;
		const createRuntime = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd, agentDir,
				resourceLoaderOptions: { extensionFactories: [
					handoff.default,
					(pi) => {
						pi.registerCommand("fixture-queue", {
							description: "Queue the test handoff without a provider request",
							handler: async (_args, ctx) => {
								queued = await lookupHandoffProvider().submit(ctx, {
									kind: "tool", brief: "Read the archived handoff and verify the replacement uses the requested model.",
									model: "fixture/org/target",
								});
							},
						});
						pi.on("input", (event, ctx) => {
							if (!event.text.includes("【交接进度文件】")) return;
							kickoffModels.push(ctx.model?.id);
							return { action: "handled" }; // No model request or network access.
						});
					},
				] },
			});
			return { ...await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
		};
		runtime = await createAgentSessionRuntime(createRuntime, {
			cwd, agentDir: agent.dir, sessionManager: SessionManager.create(cwd, join(agent.dir, "sessions")),
		});
		const bind = (session) => session.bindExtensions({
			mode: "tui",
			commandContextActions: {
				newSession: (options) => runtime.newSession(options),
				waitForIdle: () => session.waitForIdle(),
			},
		});
		runtime.setRebindSession(bind);
		await bind(runtime.session);
		const parentId = runtime.session.sessionManager.getSessionId();
		await runtime.session.prompt("/fixture-queue");
		assert.equal(queued?.ok, true, queued?.message);
		assert.equal(runtime.session.model.id, "default");
		await runtime.session.prompt("/handoff-new");
		assert.notEqual(runtime.session.sessionManager.getSessionId(), parentId);
		assert.deepEqual(kickoffModels, ["org/target"]);
		assert.equal(runtime.session.model.id, "org/target");
		assert.ok(runtime.session.sessionManager.getEntries().some((entry) =>
			entry.type === "model_change" && entry.provider === "fixture" && entry.modelId === "org/target"));
		await runtime.newSession();
		assert.equal(runtime.session.model.id, "default", "ordinary new session is unaffected");
	} finally {
		await runtime?.dispose();
		agent.cleanup();
	}
});
