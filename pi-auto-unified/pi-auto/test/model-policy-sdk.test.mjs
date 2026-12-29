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
      const calls = [], errors = [], tools = [];
      const replies = [];
      const probes = ["tool_search", "context_usage", "codemode", "subagent_status"];
      let acceptHandoff = false;
      let expectedPolicy = "fixture policy applied";
      const create = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
        const services = await createAgentSessionServices({ cwd, agentDir, resourceLoaderOptions: {
          additionalExtensionPaths: paths, noExtensions: true, noContextFiles: true,
          extensionFactories: [pi => {
            pi.on("agent_end", () => {
              pi.appendEntry("pi-astra-guard:task", { state: "active", remaining: true, progress: calls.length });
            });
            for (const name of ["session_handoff", ...probes]) pi.registerTool({
              name, label: name, description: "offline fixture", parameters: { type: "object", properties: {} },
              async execute() {
                tools.push(name);
                const handoff = name === "session_handoff";
                return { isError: handoff && !acceptHandoff, terminate: handoff && acceptHandoff,
                  content: [{ type: "text", text: "fixture result" }], details: {} };
              },
            });
          }],
        } });
        const { extensions, errors: loadErrors } = services.resourceLoader.getExtensions();
        assert.deepEqual(loadErrors, []);
        assert.equal(extensions.filter(e => e.commands.has("astra-guard")).length, 1);
        assert.equal(extensions.filter(e => e.commands.has("auto")).length, Number(paths.includes(auto)));
        assert.equal(extensions.filter(e => e.handlers.has("before_provider_request")).length, 1);
        services.modelRuntime.streamSimple = (model, context) => {
          const system = getCurrentSystemPrompt(context.messages);
          calls.push({ last: context.messages.at(-1), applied: system.includes(expectedPolicy), submitted: system.includes("swapped") });
          if (calls.length > 18) throw new Error("unbounded loop");
          const tool = replies.shift();
          const stopReason = tool ? "toolUse" : "stop";
          const stream = createAssistantMessageEventStream();
          stream.push({ type: "done", reason: stopReason, message: {
            role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason,
            timestamp: Date.now(), content: tool ? [{ type: "toolCall", id: `call${calls.length}`, name: tool, arguments: {} }] : [{ type: "text", text: "fixture reply" }],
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
      const users = session.sessionManager.getBranch().filter(e => e.message?.role === "user");
      assert.deepEqual(users.map(e => e.message.content[0].text), [
        "work", "单会话有 100 次调用上限 和 250K 输入上下文上限，上游不允许会话压缩和读图",
      ]);
      const drafts = session.sessionManager.getBranch().filter(e => e.type === "custom_message");
      assert.deepEqual(drafts.map(e => e.customType), ["pi-astra-guard:continue"]);
      assert.match(JSON.stringify(calls[1].last), /短会话续做/);

      // Exercise the SDK's real tool_result → persisted toolResult → next tool_call sequence.
      replies.push("session_handoff", "context_usage");
      await session.prompt("handoff", { source: "rpc" });
      await session.waitForIdle();
      assert.deepEqual(tools, ["session_handoff", "context_usage"]);
      assert.equal(calls.length, 5);
      assert.equal(calls[3].last.isError, true);
      assert.equal(calls[4].last.isError, false);

      // The loader reuses its bus across reloads. Never reuse a previous runtime's owner.
      expectedPolicy = "reloaded fixture policy";
      writeFileSync(process.env.PI_AUTO_MODEL_POLICY, JSON.stringify({
        schemaVersion: 1, models: ["fixture/custom"], guidelines: [expectedPolicy], maxAssistantTurns: 2, maxAutoContinue: 3,
      }));
      await session.reload();
      // Even beyond the local ceiling, the Hub prompt and its tool must work after a refusal.
      replies.push("context_usage");
      await session.prompt("verify", { source: "rpc" });
      await session.waitForIdle();
      assert.deepEqual(errors, []);
      assert.equal(calls.length, 7);
      assert.ok(calls[5].applied);
      assert.match(JSON.stringify(calls[5].last), /verify/);
      assert.deepEqual(tools, ["session_handoff", "context_usage", "context_usage"]);
      // Remove the budget backstop. Even with pending evidence and a short session,
      // a successful terminating tool must not cause an automatic old-parent turn.
      writeFileSync(process.env.PI_AUTO_MODEL_POLICY, JSON.stringify({
        schemaVersion: 1, models: ["fixture/custom"], guidelines: [expectedPolicy], maxAutoContinue: 3,
      }));
      await session.reload();
      acceptHandoff = true;
      replies.push("session_handoff");
      await session.prompt("submit", { source: "rpc" });
      await session.waitForIdle();
      assert.equal(calls.length, 8);
      assert.equal(calls.at(-1).submitted, false);
      assert.equal(tools.at(-1), "session_handoff");
      for (const reload of [false, true]) {
        if (reload) await session.reload();
        const offset = calls.length;
        replies.push(...probes);
        await session.prompt("verify original session", { source: "rpc" });
        await session.waitForIdle();
        assert.equal(calls.length - offset, probes.length + 1);
        assert.ok(calls.slice(offset).every(c => c.applied && c.submitted));
        assert.deepEqual(calls.slice(offset + 1).map(c => [c.last.toolName, c.last.isError]), probes.map(n => [n, false]));
        assert.deepEqual(tools.slice(-probes.length), probes);
      }
      assert.deepEqual(errors, []);
      assert.equal(tools.filter(n => n === "session_handoff").length, 2);
      assert.equal(session.sessionManager.getBranch().filter(e => e.type === "custom_message").length, 1);
    } finally {
      await runtime?.dispose();
      process.env = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
