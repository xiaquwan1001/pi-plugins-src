// Offline Pi SDK: real handoff + Auto, synthetic model turns and Hub transport.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, createAgentSessionServices, SessionManager } from "@earendil-works/pi-coding-agent";

test("RPC: a blank model, a premature text stop and a corrected handoff need only one user prompt", async t => {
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
    const posts = [], requests = [], errors = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const path = new URL(url).pathname;
      if (init.method === "GET") return Response.json({ sessions: [] });
      posts.push(path);
      return Response.json(path === "/v1/sessions" ? { session: { id: "replacement", model } } : {});
    });
    const handoff = await import("pi-agent-handoff");
    const auto = await import("pi-auto-unattended");
    services = await createAgentSessionServices({ cwd: dir, agentDir: dir, resourceLoaderOptions: {
      noExtensions: true, noContextFiles: true, extensionFactories: [handoff.default, auto.default],
    } });
    services.modelRuntime.streamSimple = (current, context) => {
      const n = requests.push(context.messages.at(-1));
      if (n > 3) throw new Error("unexpected continuation");
      const stopReason = n === 2 ? "stop" : "toolUse";
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: stopReason, message: {
        role: "assistant", api: current.api, provider: current.provider, model: current.id, stopReason, timestamp: Date.now(),
        content: n === 2 ? [{ type: "text", text: "交接未成功，请先核查。" }] : [{
          type: "toolCall", id: "call" + n, name: "session_handoff",
          arguments: { brief: "Continue the authorized work in the project and verify the changes with npm test.", model: n === 1 ? "" : model },
        }],
        usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } });
      return stream;
    };
    const sessionManager = SessionManager.inMemory(dir);
    ({ session } = await createAgentSessionFromServices({ services, sessionManager }));
    await session.bindExtensions({ mode: "rpc", onError: e => errors.push(e.event) });
    await session.prompt("允许开始修改", { source: "rpc" });
    await session.waitForIdle();
    assert.deepEqual(errors, []);
    assert.equal(requests.length, 3);
    assert.equal(requests[1].isError, true);
    assert.match(requests[1].content[0].text, /invalid-model.*未派发.*fixture\/current.*单独再次调用/s);
    assert.match(JSON.stringify(requests[2]), /交接纠错.*session_handoff/);
    const branch = sessionManager.getBranch();
    assert.equal(branch.filter(e => e.message?.role === "user").length, 1);
    assert.deepEqual(branch.filter(e => e.message?.role === "toolResult").map(e => e.message.isError), [true, false]);
    // Tool execution must not POST abort to hub (that waits for its own idle); local abort is requested instead.
    assert.deepEqual(posts, ["/v1/sessions", "/v1/sessions/replacement/prompt"]);
  } finally {
    session?.dispose();
    services?.modelRuntime.dispose?.();
    process.env = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
