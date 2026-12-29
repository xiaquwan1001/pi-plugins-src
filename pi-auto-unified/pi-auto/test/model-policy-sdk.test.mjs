// Pi's actual loader, extension bus and settle loop. No installed settings or provider calls.
// Two entries share one policy: pi-auto-unattended main entry and the policy-only subpath entry.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, SessionManager,
} from "@earendil-works/pi-coding-agent";

const auto = fileURLToPath(import.meta.resolve("pi-auto-unattended"));
const policyOnly = fileURLToPath(import.meta.resolve("pi-auto-unattended/model-policy"));

for (const [name, paths] of Object.entries({ auto: [auto], policyOnly: [policyOnly], policyFirst: [policyOnly, auto], autoFirst: [auto, policyOnly] })) {
  test(name + ": one command, one inspection path and one bounded continuation with loop on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "model-policy-sdk-"));
    const previous = process.env;
    let runtime;
    try {
      process.env = {
        PATH: previous.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_AUTO_AGENT_STATE: join(dir, "state"),
        PI_AUTO_LOOP: "on", PI_AUTO_DEFAULT_ON: "1", PI_AUTO_MODEL_POLICY: join(dir, "policy.json"),
      };
      writeFileSync(process.env.PI_AUTO_MODEL_POLICY, JSON.stringify({
        schemaVersion: 1, models: ["fixture/custom"], guidelines: ["fixture policy applied"], maxAutoContinue: 1,
      }));
      writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
        api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "dummy", models: [{ id: "custom" }],
      } } }));
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "custom", retry: { enabled: false } }));
      const calls = [], errors = [];
      let expectedPolicy = "fixture policy applied";
      const create = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
        const services = await createAgentSessionServices({ cwd, agentDir, resourceLoaderOptions: {
          additionalExtensionPaths: paths, noExtensions: true, noContextFiles: true,
          extensionFactories: [pi => pi.on("agent_end", () => {
            pi.appendEntry("pi-astra-guard:task", { state: "active", remaining: true, progress: calls.length });
          })],
        } });
        const { extensions, errors: loadErrors } = services.resourceLoader.getExtensions();
        assert.deepEqual(loadErrors, []);
        assert.equal(extensions.filter(e => e.commands.has("astra-guard")).length, 1);
        assert.equal(extensions.filter(e => e.commands.has("auto")).length, Number(paths.includes(auto)));
        assert.equal(extensions.filter(e => e.handlers.has("before_provider_request")).length, 1);
        services.modelRuntime.streamSimple = (model, context) => {
          calls.push({ last: context.messages.at(-1), applied: getCurrentSystemPrompt(context.messages).includes(expectedPolicy) });
          if (calls.length > 3) throw new Error("unbounded loop");
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: "stop", message: {
            role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: "stop",
            timestamp: Date.now(), content: [{ type: "text", text: "fixture reply" }],
            usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          } });
          return stream;
        };
        return { ...await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
      };
      runtime = await createAgentSessionRuntime(create, { cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(dir) });
      const { session } = runtime;
      await session.bindExtensions({ mode: "rpc", onError: e => errors.push(e.event) });
      await session.prompt("work");
      await session.waitForIdle();
      assert.deepEqual(errors, []);
      assert.equal(calls.length, 2);
      assert.ok(calls.every(c => c.applied));
      const drafts = session.sessionManager.getBranch().filter(e => e.type === "custom_message");
      assert.deepEqual(drafts.map(e => e.customType), ["pi-astra-guard:continue"]);
      assert.match(JSON.stringify(calls[1].last), /短会话续做/);

      // The loader reuses its bus across reloads. Never reuse a previous runtime's owner.
      expectedPolicy = "reloaded fixture policy";
      writeFileSync(process.env.PI_AUTO_MODEL_POLICY, JSON.stringify({
        schemaVersion: 1, models: ["fixture/custom"], guidelines: [expectedPolicy], maxAssistantTurns: 2, maxAutoContinue: 3,
      }));
      await session.reload();
      // Two assistant turns already reached the local ceiling. The Hub prompt must still reach the provider.
      await session.prompt("verify", { source: "rpc" });
      await session.waitForIdle();
      assert.deepEqual(errors, []);
      assert.equal(calls.length, 3);
      assert.ok(calls[2].applied);
      assert.match(JSON.stringify(calls[2].last), /verify/);
      assert.equal(session.sessionManager.getBranch().filter(e => e.type === "custom_message").length, 1);
    } finally {
      await runtime?.dispose();
      process.env = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
