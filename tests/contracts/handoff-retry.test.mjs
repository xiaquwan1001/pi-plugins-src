// Offline Pi SDK: real handoff + Auto, synthetic model turns and Hub transport.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, getCurrentTools } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager } from "@earendil-works/pi-coding-agent";

for (const correct of [false, true]) test(correct
  ? "RPC: malformed model, premature stop and @retry → one delivery, one bound read"
  : "RPC: all optional strings filled, blank model → first try, one delivery, one bound read", async t => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-retry-"));
  const previous = process.env;
  let session, services;
  try {
    process.env = {
      PATH: previous.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_AUTO_MODEL_POLICY: join(dir, "policy.json"),
      PI_HUB: "1", PI_HUB_URL: "http://127.0.0.1:1", PI_HUB_TOKEN: "fixture",
    };
    const model = "fixture/current";
    writeFileSync(process.env.PI_AUTO_MODEL_POLICY, JSON.stringify({ schemaVersion: 1, models: [model], steerOnUserInput: "" }));
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
      api: "openai-completions", baseUrl: process.env.PI_HUB_URL, apiKey: "dummy", models: [{ id: "current" }],
    } } }));
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "fixture", defaultModel: "current", retry: { enabled: false } }));
    const brief = "Continue the authorized work in the project and verify the changes with npm test.".repeat(40);
    const params = { brief, goal: "Verify", acceptance: "CHECK_ONCE", model: correct ? "missing-provider" : "", done: "", todo: "", human: "" };
    const posts = [], errors = [], requests = [];
    const recipient = SessionManager.inMemory(dir);
    const target = recipient.getSessionId();
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const path = new URL(url).pathname;
      if (init.method === "GET") return Response.json({ sessions: [] });
      posts.push({ path, body: JSON.parse(init.body) });
      return Response.json(path === "/v1/sessions" ? { session: { id: target, model } } : {});
    });
    const handoff = await import(import.meta.resolve("pi-agent-handoff") + "?case=" + correct);
    const auto = await import("pi-auto-unattended");
    const start = async (sessionManager, turns, prompt) => {
      services = await createAgentSessionServices({ cwd: dir, agentDir: dir, resourceLoaderOptions: {
        noExtensions: true, noContextFiles: true, extensionFactories: [handoff.default, auto.default],
      } });
      services.modelRuntime.streamSimple = (current, context) => {
        requests.push({ last: context.messages.at(-1), tools: getCurrentTools(context.messages).map(t => t.name) });
        if (!turns.length) throw new Error("unexpected continuation");
        const [name, args] = turns.shift();
        const stopReason = name ? "toolUse" : "stop";
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: stopReason, message: {
          role: "assistant", api: current.api, provider: current.provider, model: current.id, stopReason, timestamp: Date.now(),
          content: name ? [{ type: "toolCall", id: "call" + requests.length, name, arguments: args }]
            : [{ type: "text", text: "结束，请核查。" }],
          usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } });
        return stream;
      };
      ({ session } = await createAgentSessionFromServices({ services, sessionManager }));
      await session.bindExtensions({ mode: "rpc", onError: e => errors.push(e.event) });
      await session.prompt(prompt, { source: "rpc" });
      await session.waitForIdle();
      assert.deepEqual(errors, []);
      assert.equal(turns.length, 0);
    };
    const sender = SessionManager.inMemory(dir);
    const turns = [["session_handoff", params]];
    if (correct) turns.push([], ["session_handoff", { brief: "@retry", model }]);
    await start(sender, turns, "允许开始修改");
    assert.equal(requests.length, correct ? 3 : 1);
    assert.equal(requests[0].tools.includes("handoff_read"), false);
    if (correct) {
      assert.equal(requests[1].last.isError, true);
      assert.match(requests[1].last.content[0].text, /invalid-model.*未派发.*单独再次调用.*@retry/s);
      assert.match(JSON.stringify(requests[2].last), /交接纠错.*session_handoff/);
    }
    const branch = sender.getBranch();
    assert.equal(branch.filter(e => e.message?.role === "user").length, 1);
    const results = branch.filter(e => e.message?.role === "toolResult").map(e => e.message);
    assert.deepEqual(results.map(m => m.isError), correct ? [true, false] : [false]);
    assert.equal(results.at(-1).details.modelSource, correct ? "explicit" : "inherited");
    // Never POST abort to a hub waiting on this tool. Exactly one create and one prompt.
    assert.deepEqual(posts.map(p => p.path), ["/v1/sessions", "/v1/sessions/" + target + "/prompt"]);
    assert.equal(posts[0].body.model, model);
    const kickoff = posts[1].body.text;
    assert.match(kickoff, /handoff_read/);
    assert.ok(!kickoff.includes(brief) && !kickoff.includes("CHECK_ONCE"));
    session.dispose();
    services.modelRuntime.dispose?.();
    requests.length = 0;
    await start(recipient, [["handoff_read", {}], []], kickoff);
    assert.ok(requests[0].tools.includes("handoff_read"));
    assert.equal(requests[1].last.isError, false);
    assert.ok(requests[1].last.content[0].text.includes(brief));
    assert.equal(requests[1].last.content[0].text.split("CHECK_ONCE").length, 2);
    assert.equal(posts.length, 2);
  } finally {
    session?.dispose();
    services?.modelRuntime.dispose?.();
    process.env = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
