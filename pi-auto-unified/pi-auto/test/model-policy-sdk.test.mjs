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

import defaults from "../resources/model-policy.json" with { type: "json" };
import { waitFor } from "./helpers.mjs";

const auto = fileURLToPath(import.meta.resolve("pi-auto-unattended"));
const policyOnly = fileURLToPath(import.meta.resolve("pi-auto-unattended/model-policy"));

for (const [name, paths, boundary] of [
  ["auto", [auto]], ["policyOnly", [policyOnly]], ["policyFirst", [policyOnly, auto]], ["autoFirst", [auto, policyOnly]],
  ["profile idle", [policyOnly, auto], "idle"], ["profile gateway", [auto], "gateway"],
  ["project hint", [auto], "hint"], ["opt-in nested preflight", [policyOnly], "nested"],
  ["default: nested calls and manual rollback", [auto, policyOnly], "rollback"],
  ["steer after tools", [auto, policyOnly], "turn_end"], ["steer on late task evidence", [policyOnly, auto], "agent_before_settle"],
]) {
  const idle = boundary === "idle";
  const gateway = boundary === "gateway";
  const delayed = idle || gateway;
  const hint = boundary === "hint";
  const rollback = boundary === "rollback";
  const nested = rollback || boundary === "nested";
  const scenario = delayed ? "one delayed wake after final settlement, no generic loop"
    : hint ? "tool follow-up does not repeat it"
    : nested ? "audit stays local, siblings and follow-up run"
    : boundary ? "one native steer, no duplicate turn"
    : "one command, one policy owner and one bounded continuation with loop on";
  test(name + ": " + scenario, async t => {
    const dir = mkdtempSync(join(tmpdir(), "model-policy-sdk-"));
    const previous = process.env;
    let runtime;
    try {
      process.env = {
        PATH: previous.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_AUTO_AGENT_STATE: join(dir, "state"),
        PI_AUTO_LOOP: "on", PI_AUTO_DEFAULT_ON: "1", PI_AUTO_MODEL_POLICY: join(dir, "policy.json"),
      };
      if (boundary === "nested") process.env.PI_AUTO_MODEL_GUARDS = "1";
      writeFileSync(process.env.PI_AUTO_MODEL_POLICY, JSON.stringify({
        schemaVersion: 1, models: ["fixture/custom"], guidelines: ["fixture policy applied"],
        maxAutoContinue: nested ? 0 : hint ? 3 : 1,
        ...(delayed ? { profiles: [{
          ...defaults.profiles[0], models: ["fixture/custom"], steerOnUserInput: "", maxAutoContinue: 0,
          idleNudge: { ...defaults.profiles[0].idleNudge, enabled: idle, initialDelayMs: 20, maxPerSession: 1 },
          errorNudge: { ...defaults.profiles[0].errorNudge, delayMs: 20 },
        }] } : nested ? { steerOnUserInput: "" } : boundary && !hint ? { handoffAssistantTurns: 1 } : {}),
      }));
      writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
        api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "dummy", models: [{ id: "custom" }],
      } } }));
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "custom", retry: { enabled: false } }));
      const calls = [], errors = [], tools = [];
      const replies = [];
      const marker = crypto.randomUUID();
      const nestedErrors = [], leaked = [];
      const probes = ["tool_search", "context_usage", "codemode", "subagent_status"];
      let acceptHandoff = false;
      let expectedPolicy = "fixture policy applied";
      const create = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
        const services = await createAgentSessionServices({ cwd, agentDir, resourceLoaderOptions: {
          additionalExtensionPaths: paths, noExtensions: true, noContextFiles: true,
          extensionFactories: [pi => {
            if (!hint && !delayed) pi.on("agent_end", () => {
              pi.appendEntry("pi-astra-guard:task", { state: "active", remaining: true, progress: calls.length });
            });
            if (nested) {
              pi.registerTool({ name: "local_batch", label: "batch", description: "offline caller",
                parameters: { type: "object", properties: {} },
                async execute(_id, _args, _signal, _update, ctx) {
                  for (let i = 0; i < 6; i++) {
                    const outcome = await ctx.executeTool("local_child", { token: marker });
                    nestedErrors.push(outcome.isError);
                  }
                  await ctx.executeTool("local_child", {});
                  return { content: [{ type: "text", text: "batch complete" }], details: {} };
                },
              });
              pi.registerTool({ name: "local_child", label: "child", description: "offline target",
                parameters: { type: "object", properties: { token: { type: "string" } } },
                async execute() {
                  tools.push("local_child");
                  return { content: [{ type: "text", text: "ok" }], details: {} };
                },
              });
            }
            for (const name of ["session_handoff", ...probes]) pi.registerTool({
              name, label: name, description: "offline fixture", parameters: { type: "object", properties: {} },
              async execute() {
                tools.push(name);
                if (boundary === "turn_end" && tools.length === 1) await runtime.session.followUp("queued follow-up");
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
          if (nested) leaked.push(context.messages.some(m => m.nestedCalls) || JSON.stringify(context.messages).includes(marker));
          calls.push({ last: context.messages.at(-1), applied: system.includes(expectedPolicy), submitted: system.includes("swapped") });
          if (calls.length > 18) throw new Error("unbounded loop");
          const tool = replies.shift();
          const stopReason = tool ? "toolUse" : "stop";
          const stream = createAssistantMessageEventStream();
          const message = {
            role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason,
            timestamp: Date.now(), content: tool ? [{ type: "toolCall", id: `call${calls.length}`, name: tool, arguments: {} }] : [{ type: "text", text: "fixture reply" }],
            usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          };
          if (gateway && calls.length === 1) {
            stream.push({ type: "error", reason: "error", error: { ...message, content: [], stopReason: "error", errorMessage: "ECONNRESET" } });
          } else stream.push({ type: "done", reason: stopReason, message });
          return stream;
        };
        return { ...await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
      };
      runtime = await createAgentSessionRuntime(create, { cwd: dir, agentDir: dir, sessionManager: SessionManager.inMemory(dir) });
      const { session } = runtime;
      await session.bindExtensions({ mode: "rpc", onError: e => errors.push(e.event) });
      if (delayed) {
        await session.prompt("work");
        await session.waitForIdle();
        assert.equal(calls.length, 1);
        assert.ok(await waitFor(() => calls.length >= 2));
        await session.waitForIdle();
        assert.deepEqual(errors, []);
        assert.equal(calls.length, 2);
        assert.equal(calls[1].last.content[0].text, defaults.profiles[0][idle ? "idleNudge" : "errorNudge"].text);
        return;
      }
      if (hint) {
        // A text stop, then one tool call after the hint and a second text stop.
        replies.push(undefined, "context_usage");
        await session.prompt("work");
        await session.waitForIdle();
        assert.deepEqual(errors, []);
        assert.equal(calls.length, 3);
        assert.match(JSON.stringify(calls[1].last), /可选.*项目待办.*可忽略/);
        assert.equal(calls[2].last.toolName, "context_usage");
        const drafts = session.sessionManager.getBranch().filter(e => e.type === "custom_message");
        assert.deepEqual(drafts.map(e => e.customType), ["pi-astra-guard:continue"]);
        return;
      }
      if (nested) {
        replies.push("local_batch");
        await session.prompt("work");
        await session.waitForIdle();
        assert.deepEqual(errors, []);
        assert.deepEqual(nestedErrors, Array(6).fill(!rollback));
        assert.deepEqual(tools, Array(rollback ? 7 : 1).fill("local_child"));
        assert.equal(calls.length, 2);
        assert.equal(calls[1].last.content[0].text, "batch complete");
        const audit = session.sessionManager.getBranch().find(e => e.message?.toolName === "local_batch").message.nestedCalls;
        assert.equal(audit.calls.length, 7);
        assert.ok(audit.calls[0].arguments.token === marker);
        if (rollback) {
          const id = session.sessionManager.getSessionId();
          const original = session.sessionManager.getLeafId();
          const prompt = ["const token", "fixture.nextToken()"].join("=");
          await session.prompt(prompt, { source: "rpc" });
          await session.waitForIdle();
          assert.equal(calls.length, 3);
          const entry = session.sessionManager.getBranch().findLast(e => e.message?.role === "user");
          const nav = await session.navigateTree(entry.id, { summarize: false });
          assert.equal(nav.cancelled, false);
          assert.equal(nav.editorText, prompt);
          assert.equal(session.sessionManager.getLeafId(), original);
          assert.equal(session.sessionManager.getSessionId(), id);
        }
        await session.reload();
        await session.prompt("verify", { source: "rpc" });
        await session.waitForIdle();
        assert.deepEqual(leaked, Array(rollback ? 4 : 3).fill(false));
        assert.deepEqual(errors, []);
        return;
      }
      if (boundary) {
        const steer = t.mock.method(session.agent, "steer");
        const withTools = boundary === "turn_end";
        if (withTools) replies.push("context_usage", "context_usage");
        await session.prompt("work");
        await session.waitForIdle();
        assert.deepEqual(errors, []);
        assert.equal(calls.length, withTools ? 4 : 2);
        if (withTools) assert.match(JSON.stringify(calls[3].last), /queued follow-up/);
        assert.match(JSON.stringify(calls[1].last), /pi-auto 自动交接/);
        const type = "pi-astra-guard:handoff";
        const handoffs = () => steer.mock.calls.filter(c => c.arguments[0].customType === type);
        assert.equal(handoffs().length, 1);
        assert.equal(handoffs()[0].arguments[0].role, "custom");
        const branch = session.sessionManager.getBranch();
        const reminders = branch.filter(e => e.type === "custom_message");
        assert.deepEqual(reminders.map(e => e.customType), [type]);
        if (withTools) assert.equal(branch[branch.indexOf(reminders[0]) - 1].message.role, "toolResult");
        await session.reload();
        replies.push("context_usage");
        await session.prompt("verify", { source: "rpc" });
        await session.waitForIdle();
        assert.equal(calls.length, withTools ? 6 : 4);
        assert.equal(handoffs().length, 1);
        assert.deepEqual(errors, []);
        return;
      }
      await session.prompt("work");
      await session.waitForIdle();
      assert.deepEqual(errors, []);
      assert.equal(calls.length, 2);
      assert.ok(calls.every(c => c.applied));
      const users = session.sessionManager.getBranch().filter(e => e.message?.role === "user");
      assert.deepEqual(users.map(e => e.message.content[0].text), ["work", defaults.steerOnUserInput]);
      const drafts = session.sessionManager.getBranch().filter(e => e.type === "custom_message");
      assert.deepEqual(drafts.map(e => e.customType), ["pi-astra-guard:continue"]);
      // agent_end recorded an active task. A short session must stay on it.
      assert.match(JSON.stringify(calls[1].last), /任务续做/);
      assert.doesNotMatch(JSON.stringify(calls[1].last), /项目待办/);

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
