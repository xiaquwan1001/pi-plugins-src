// Pi 1.12 real session persistence, codemode and OpenAI-compatible serialization.
// Intercept the transport in memory. No installed config, credentials, or network.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
  createCodemodeExtension, SessionManager,
} from "@earendil-works/pi-coding-agent";

const mask = "[REDACTED:URL_USERINFO]";
const block = text => ({ type: "text", text });
const fixture = () => ["https:", "", [["reader", crypto.randomUUID()].join(":"), "example.invalid/item?q=1"].join("@")].join("/");

function reply(index, tool) {
  const delta = tool ? { tool_calls: [{ index: 0, id: `call${index}`, type: "function",
    function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } : { content: "finished" };
  const chunk = { id: `response${index}`, model: "custom", object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: tool ? "tool_calls" : "stop" }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
}

test("tool URLs: real codemode sees unmodified nested read; JSONL, final errors, resume, fork and serialized requests", async t => {
  const dir = mkdtempSync(join(tmpdir(), "auto-tool-url-"));
  const previous = process.env;
  let runtime;
  t.after(async () => {
    await runtime?.dispose();
    process.env = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env = { PATH: previous.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_AUTO_REDACT_TOOL_URLS: "1",
    PI_AUTO_MODEL_POLICY: join(dir, "policy.json") };
  const json = (name, value) => writeFileSync(join(dir, name + ".json"), JSON.stringify(value));
  json("policy", { schemaVersion: 1, models: ["fixture/custom"], steerOnUserInput: "", maxAutoContinue: 0 });
  json("models", { providers: { fixture: { api: "openai-completions", baseUrl: "http://127.0.0.1:1",
    apiKey: "dummy", models: [{ id: "custom" }] } } });
  json("settings", { defaultProvider: "fixture", defaultModel: "custom", defaultTools: ["+codemode"], retry: { enabled: false } });
  const link = fixture(), old = fixture();
  writeFileSync(join(dir, "fixture.txt"), link);
  const errors = [], requests = [], projections = [], ends = [];
  const actions = [["read", { path: "fixture.txt" }], ["bash", { command: "head -1 fixture.txt" }],
    ["codemode", { code: `const value = await tools.read({path:"fixture.txt"}); return [value.length, value]` }],
    ["local_result", {}], ["local_error", {}], ["local_blocked", {}]];
  const fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length > 12) throw new Error("unexpected extra request");
    return reply(requests.length, actions.shift());
  };
  t.mock.method(globalThis, "fetch", fetch);
  const create = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({ cwd, agentDir, resourceLoaderOptions: {
      noExtensions: true, noContextFiles: true,
      additionalExtensionPaths: [fileURLToPath(import.meta.resolve("pi-auto-unattended/model-policy"))],
      extensionFactories: [createCodemodeExtension({ mode: "on" }), pi => {
        pi.on("tool_call", event => event.toolName === "local_blocked" ? { block: true, reason: link } : undefined);
        pi.on("tool_execution_end", event => {
          if (!event.parentToolCallId) ends.push({ name: event.toolName, result: event.result });
        });
        for (const name of ["local_result", "local_error", "local_blocked"]) pi.registerTool({
          name, label: name, description: "synthetic result", parameters: { type: "object", properties: {} },
          async execute() {
            if (name !== "local_result") throw new Error(link);
            return { content: [block(link)], details: { link }, structuredContent: { link } };
          },
        });
      }],
    } });
    assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
    const stream = services.modelRuntime.streamSimple.bind(services.modelRuntime);
    services.modelRuntime.streamSimple = (model, context, options) => {
      projections.push(context.messages);
      return stream(model, context, { ...options, fetch });
    };
    return { ...await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
  };
  runtime = await createAgentSessionRuntime(create, { cwd: dir, agentDir: dir, sessionManager: SessionManager.create(dir, dir) });
  const bind = () => runtime.session.bindExtensions({ mode: "rpc", onError: e => errors.push(e.event) });
  await bind();
  const prompt = async input => {
    await runtime.session.prompt(input, { source: "rpc" });
    await runtime.session.waitForIdle();
    assert.deepEqual(errors, []);
  };
  await prompt("work");
  assert.equal(requests.length, 7);
  const file = runtime.session.sessionFile;
  const saved = () => readFileSync(file, "utf8");
  const results = runtime.session.sessionManager.getBranch().map(e => e.message).filter(m => m?.role === "toolResult");
  assert.deepEqual(results.map(m => m.isError), [false, false, false, false, true, true]);
  assert.ok(results.every(m => m.content.some(b => b.text.includes(mask))));
  assert.ok(results[2].content.some(b => b.text.includes(String(link.length))));
  assert.equal(results[2].nestedCalls.calls.length, 1);
  assert.ok(results[3].details.link === mask);
  const structured = ends.find(e => e.name === "local_result").result;
  assert.ok(isDeepStrictEqual(structured.structuredContent, { link: mask }));
  assert.ok(!saved().includes(link));
  assert.ok(readFileSync(join(dir, "fixture.txt"), "utf8") === link);
  assert.ok(!JSON.stringify(ends.filter(e => e.name !== "local_blocked")).includes(link));
  const outbound = requests.at(-1).messages.filter(m => m.role === "tool");
  assert.deepEqual(outbound.map(m => m.tool_call_id), results.map(m => m.toolCallId));
  assert.ok(outbound.every(m => m.content.includes(mask)));

  // A pre-upgrade result exists on disk. Only the request copy may change.
  const manager = runtime.session.sessionManager;
  const assistant = runtime.session.sessionManager.getBranch().find(e => e.message?.role === "assistant").message;
  manager.appendMessage({ ...assistant, content: [{ ...assistant.content[0], id: "legacy" }] });
  const legacy = manager.appendMessage({ ...results[0], toolCallId: "legacy", content: [block(old)], details: { old } });
  const original = saved();
  assert.ok(original.includes(old));
  assert.equal((await runtime.switchSession(file)).cancelled, false);
  await bind();
  await prompt("resume");
  assert.equal(requests.length, 8);
  assert.ok(saved().startsWith(original));
  const beforeFork = saved();
  assert.equal((await runtime.fork(legacy, { position: "at" })).cancelled, false);
  await bind();
  await prompt("fork");
  assert.equal(requests.length, 9);
  assert.ok(saved() === beforeFork);
  assert.ok(readFileSync(runtime.session.sessionFile, "utf8").includes(old));
  for (const request of requests.slice(-2)) {
    assert.ok(request.messages.find(m => m.tool_call_id === "legacy").content.includes(mask));
  }
  const sent = JSON.stringify([projections, requests]);
  assert.ok(!sent.includes(old) && !sent.includes(link));
  assert.ok(projections.every(messages => !messages.some(m => m.nestedCalls)));
});
