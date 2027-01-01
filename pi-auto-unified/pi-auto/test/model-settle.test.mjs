import assert from "node:assert/strict";
import test from "node:test";
import registerAuto from "../extensions/pi-auto.ts";
import { createHost } from "./helpers.mjs";
import { CONTINUE_TYPE, HANDOFF_TYPE, TURN_WARNING_TYPE, WAIT_WARNING_TYPE } from "../src/policy/model-text.ts";
import { installModelPolicy } from "../src/units/session/model-policy.ts";
import { TASK } from "../src/units/session/branch.ts";

const model = { id: "gpt-6.3-astra", provider: "offline" };
const assistant = () => ({ type: "message", message: { role: "assistant", model: model.id, stopReason: "stop", content: [] } });
const assistantWithTool = () => ({ type: "message", message: { role: "assistant", model: model.id, stopReason: "stop", content: [{ type: "toolCall", id: "t", name: "bash", arguments: {} }] } });
const userTurn = (text = "work") => ({ type: "message", message: { role: "user", content: text } });
const task = (progress = 1) => ({ type: "custom", customType: TASK, data: { state: "active", remaining: true, progress } });

async function setup(t, options = {}) {
  const h = createHost({ loop: "on", handoff: "auto", provider: {}, errorNudge: "always", ...options });
  t.after(h.cleanup);
  const branch = [userTurn("work"), userTurn("more"), ...Array.from({ length: 15 }, assistantWithTool)];
  h.ctx.model = model;
  h.ctx.sessionManager.getBranch = () => branch;
  const usage = h.ctx.getContextUsage;
  h.ctx.getContextUsage = () => {
    const { percent } = usage();
    return { percent, contextWindow: 250_000, tokens: percent === null ? null : percent * 2500 };
  };
  h.setPercent(10);
  await h.boot();
  return { h, branch };
}

function receive(h, branch, type) {
  assert.equal(h.custom.length, 1);
  const [{ message, opts }] = h.custom;
  assert.deepEqual(opts, { deliverAs: "steer" });
  assert.equal(message.customType, type);
  branch.push({ type: "custom_message", ...message });
}

const drafts = results => results.filter(Boolean).flatMap(r => r.entries ?? []).map(e => e.customType);

test("default: resume, tree, fork, inputs and tools stay open after a rejected request or aborted batch", async t => {
  for (const mode of ["rpc", "tui", "print"]) {
    const { h, branch } = await setup(t, { mode });
    const input = { code: ["const token", "fixture.nextToken()"].join("=") };
    const call = { type: "toolCall", name: "codemode", id: "batch", arguments: input };
    const history = { role: "assistant", model: model.id, stopReason: "toolUse", content: [call] };
    const result = { role: "toolResult", toolName: call.name, toolCallId: call.id, content: [], nestedCalls: { calls: [call] } };
    const aborted = { role: "assistant", model: model.id, stopReason: "aborted", content: [] };
    const messages = [history, aborted]; // missing result on the selected path
    branch.push(...messages.map((message, id) => ({ type: "message", id: "old" + id, message })));
    const abort = t.mock.fn(), confirm = t.mock.fn(async () => false);
    h.ctx.abort = abort;
    h.ctx.ui.confirm = confirm;
    h.ctx.hasUI = mode === "tui";
    await h.boot({ reason: "resume" });
    const pass = async (name, data) => assert.ok((await h.emit(name, data)).every(r => r === undefined), name);
    await pass("context", { messages });
    await pass("context_with_system", { messages });
    const [copy] = await h.emit("context_with_system", { messages: [...messages, result] });
    const { nestedCalls, ...visible } = result;
    assert.deepEqual(copy.messages, [...messages, visible]);
    assert.equal(nestedCalls.calls.length, 1);
    await pass("before_provider_request", { payload: { messages } });
    await h.emit("after_provider_response", { status: 400, headers: { "x-pool-error": "credential_risk" } });
    const message = { ...aborted, stopReason: "error", errorMessage: "synthetic error" };
    await pass("message_end", { message });
    branch.push({ type: "message", id: "failed", message });
    await h.emit("turn_end", { message, outcome: "error" });
    await h.settled();
    assert.deepEqual(h.sent, []);
    for (const source of ["interactive", "rpc", "extension"]) await pass("input", { source, text: input.code });
    await pass("session_before_tree", { preparation: { targetId: "old0", userWantsSummary: true } });
    await pass("session_before_fork", { entryId: "old0", position: "at" });
    await pass("session_before_compact", { branchEntries: branch });
    await pass("tool_call", { toolName: call.name, toolCallId: call.id, input });
    await pass("tool_call", { toolName: "subagent_resume", input, parentToolCallId: call.id });
    await pass("tool_result", { ...result, details: input });
    branch.splice(-2);
    await h.emit("session_tree", { newLeafId: "old0" });
    await pass("input", { source: "rpc", text: "continue" });
    await pass("before_provider_request", { payload: { messages: [history] } });
    assert.equal(abort.mock.callCount(), 0);
    assert.equal(confirm.mock.callCount(), 0);
    await h.commands["astra-guard"].handler("", h.ctx);
    assert.match(h.notifies.at(-1).text, /本地守卫已关闭/);
    assert.doesNotMatch(h.notifies.at(-1).text, /状态 · blocked/);
  }
});

test("matched model owns settle: no blind loop, progress required, other proposals preserved", async t => {
  const { h, branch } = await setup(t);
  assert.deepEqual(drafts(await h.settle()), []);
  branch.push(task());
  const prior = { type: "custom", customType: "prior" };
  const event = { entries: [prior], outcome: "completed" };
  assert.deepEqual(drafts(await h.emit("agent_before_settle", { ...event, continue: true })), []);
  const [result] = await h.emit("agent_before_settle", event);
  assert.equal(result.continue, true);
  assert.deepEqual(drafts([result]), ["prior", CONTINUE_TYPE]);
  assert.equal(h.state().rounds, 3);
  branch.push(...result.entries, assistant());
  assert.deepEqual(drafts(await h.settle()), []);
  branch.push(task(2));
  assert.deepEqual(drafts(await h.settle()), [CONTINUE_TYPE]);
  assert.equal(h.sent.length, 0);
});

test("only a threshold steer on a natural tool follow-up may precede queued work", async t => {
  const { h, branch } = await setup(t);
  branch.push(task());
  h.setPercent(84); // exactly 210000 tokens
  const pending = [{ role: "user", content: "next" }];
  const follow = (entries = []) => h.emit("turn_end", {
    outcome: "completed", toolResults: [{}], entries, context: { pendingMessages: pending },
  });
  assert.deepEqual(drafts(await h.emit("agent_before_settle", { outcome: "completed", context: { pendingMessages: pending } })), []);
  for (const customType of [HANDOFF_TYPE, TURN_WARNING_TYPE, WAIT_WARNING_TYPE]) {
    pending.push({ role: "custom", customType });
    await follow();
    pending.pop();
  }
  for (const customType of [CONTINUE_TYPE, HANDOFF_TYPE, TURN_WARNING_TYPE, WAIT_WARNING_TYPE, "pi-auto-continuation"]) {
    await follow([{ type: "custom_message", customType }]);
  }
  assert.deepEqual(h.custom, []);
  const result = await follow();
  assert.ok(result.every(r => r === undefined));
  await follow(); // still queued; not in branch yet
  receive(h, branch, HANDOFF_TYPE);
  await h.emit("message_end", { message: { role: "custom", customType: HANDOFF_TYPE } });
  await follow(); // now the branch suppresses a second steer
  assert.equal(h.custom.length, 1);
  assert.deepEqual(h.sent, []);
});

test("a failed child waits for a natural tool result; the warning never requests a continuation", async t => {
  const { h, branch } = await setup(t);
  branch.push(task(), { type: "message", message: { role: "toolResult", toolName: "subagent_status", details: { runId: "child", state: "failed" } } });
  h.setPercent(84);
  const follow = () => h.emit("turn_end", { outcome: "completed", toolResults: [{}] });
  await h.turnEnd();
  assert.deepEqual(drafts(await h.settle()), []);
  const readings = [false, true, true, false]; // before and after owner lookup, for each follow-up
  h.ctx.hasPendingMessages = () => readings.shift();
  await follow();
  assert.deepEqual(h.custom, []);
  assert.ok((await follow()).every(r => r === undefined));
  assert.deepEqual(readings, []);
  receive(h, branch, WAIT_WARNING_TYPE);
  await h.emit("message_end", { message: { role: "custom", customType: WAIT_WARNING_TYPE } });
  await follow();
  assert.equal(h.custom.length, 1);
  assert.deepEqual(drafts(await h.settle()), []);
  assert.deepEqual(h.sent, []);
});

test("refusal correction beats short-session continuation only on an actionable, unclaimed settle", () => {
  const trace = [];
  const call = assistantWithTool();
  call.message.content[0].name = "session_handoff";
  const result = { role: "toolResult", toolName: "session_handoff", toolCallId: "t", isError: true, details: {} };
  const branch = [userTurn(), call, { type: "message", message: result }, assistant()];
  const ctx = {
    model, mode: "rpc", sessionManager: { getBranch: () => branch }, getContextUsage: () => ({ tokens: 100 }),
    ui: { setStatus: () => trace.push("paint") }, hasPendingMessages: () => { trace.push("queue"); return false; },
  };
  const hooks = installModelPolicy({
    on() {}, registerCommand() {}, getActiveTools() { trace.push("route"); return ["session_handoff"]; },
    sendMessage: () => assert.fail("must not steer"),
  }, {}, () => { trace.push("mode"); return "passive"; });
  const settle = (entries = []) => hooks.beforeSettle({ type: "agent_before_settle", outcome: "completed", entries }, ctx);
  assert.equal(settle(), undefined, "unknown dispatch status must also suppress the ordinary short reminder");
  assert.deepEqual(trace.splice(0), ["paint", "queue", "mode", "route"]);
  result.details.retryAfterCorrection = "brief";
  assert.equal(settle([{ type: "custom_message", customType: CONTINUE_TYPE }]), undefined);
  assert.deepEqual(trace.splice(0), ["paint", "queue", "mode"]);
  const draft = settle();
  assert.equal(draft.continue, true);
  assert.deepEqual(drafts([draft]), [CONTINUE_TYPE]);
  assert.match(draft.entries[0].content, /交接纠错.*brief/);
  branch.push(...draft.entries);
  assert.equal(settle(), undefined);
  result.isError = false;
  branch.pop();
  assert.equal(settle(), undefined, "submitted handoff wins even with a correction field");
});

test("protected refusal on a completed turn stops loop, generic handoff and error nudge", async t => {
  const { h, branch } = await setup(t);
  branch.push(task());
  h.setPercent(80);
  await h.emit("provider_stream_event", { provider: model.provider, model: model.id, data: { type: "response.refusal.done" } });
  const message = assistant().message;
  await h.emit("message_end", { message });
  assert.deepEqual(drafts(await h.emit("turn_end", { message, outcome: "completed" })), []);
  assert.deepEqual(drafts(await h.settle()), []);
  const errorMessage = "502 bad gateway fixture-only-marker";
  await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage }] });
  await h.emit("session_compact_failed", { errorMessage });
  await h.settle("error");
  await h.settled();
  assert.ok(h.notifies.some(n => n.text.includes("content_refusal")));
  assert.doesNotMatch(h.audit(), /nudge-scheduled|fixture-only-marker/);
  assert.equal(h.providerCalls.submit.length, 0);
  assert.deepEqual(h.sent, []);
});

test("physical target behind a virtual model cannot fall through to generic loop or leak into nudge audit", async t => {
  const { h } = await setup(t);
  h.ctx.model = { provider: "offline", id: "other" };
  await h.emit("turn_start");
  await h.emit("before_provider_request", { payload: { model: model.id } });
  const media = { toolName: "read", content: [{ type: "image", data: "" }] };
  assert.deepEqual(await h.emit("tool_result", media), [undefined]);
  await h.emit("after_provider_response", { status: 400, headers: { "x-pool-error": "credential_risk" } });
  const message = { role: "assistant", model: "other", stopReason: "error", errorMessage: "502 gateway fixture-only-marker" };
  await h.emit("message_end", { message });
  await h.emit("turn_end", { message, outcome: "error" });
  await h.emit("agent_end", { messages: [message] });
  assert.deepEqual(drafts(await h.settle()), []);
  await h.settle("error");
  await h.settled();
  assert.doesNotMatch(h.audit(), /nudge-scheduled|fixture-only-marker/);
  await h.emit("turn_start");
  await h.emit("before_provider_request", { payload: { model: "other" } });
  assert.equal((await h.emit("tool_result", media))[0], undefined);
  assert.deepEqual(drafts(await h.settle()), ["pi-auto-continuation"]);
});

test("timer allows one passive turn warning, but queued handoff and explicit off suppress it", async t => {
  let pending;
  const { h, branch } = await setup(t, { provider: { pending: () => pending } });
  branch.push(...Array.from({ length: 72 - 15 }, assistantWithTool));
  const follow = () => h.emit("turn_end", { outcome: "completed", toolResults: [{}] });
  await h.callTool("auto_timer", { action: "set", after: "1h", note: "fixture" });
  pending = { cwd: h.ctx.cwd };
  assert.deepEqual(drafts(await follow()), []);
  pending = undefined;
  const warning = await follow();
  assert.deepEqual(drafts(warning), []);
  assert.ok(warning.every(r => !r?.continue));
  receive(h, branch, TURN_WARNING_TYPE);
  assert.deepEqual(drafts(await follow()), []);
  assert.deepEqual(drafts(await h.settle()), []);
  branch.pop();
  await h.callTool("auto_switch", { action: "off" });
  assert.deepEqual(drafts(await follow()), []);
  assert.equal(h.custom.length, 1);
  assert.deepEqual(h.sent, []);
  assert.equal(h.providerCalls.submit.length, 0);
});

test("timer, queued handoff and explicit off suppress context handoff and continuation", async t => {
  let pending;
  const { h, branch } = await setup(t, { provider: { pending: () => pending } });
  branch.push(task());
  const blocked = async () => {
    h.setPercent(91);
    assert.deepEqual(drafts(await h.emit("turn_end", { outcome: "completed", toolResults: [{}] })), []);
    h.setPercent(10);
    assert.deepEqual(drafts(await h.settle()), []);
  };
  pending = { cwd: h.ctx.cwd };
  await blocked();
  assert.equal(h.state().phase, "handoff");
  pending = undefined;
  await h.callTool("auto_timer", { action: "set", after: "1h", note: "fixture" });
  await blocked();
  await h.callTool("auto_switch", { action: "off" });
  await blocked();
  assert.deepEqual(h.custom, []);
  assert.deepEqual(h.sent, []);
  assert.equal(h.providerCalls.submit.length, 0);
});

test("submitted parent stays passive even after switching models; a different branch is not locked", async t => {
  const { h, branch } = await setup(t);
  const index = branch.length;
  branch.push({ type: "message", message: { role: "toolResult", toolName: "session_handoff", isError: false, content: [] } });
  branch.push(userTurn("verify"), task());
  await h.turnEnd();
  assert.deepEqual(drafts(await h.settle()), []);
  h.ctx.model = { id: "other", provider: "offline" };
  await h.emit("model_select", { previousModel: model, model: h.ctx.model });
  await h.emit("turn_start");
  await h.turnEnd();
  h.setPercent(91);
  assert.deepEqual(drafts(await h.settle()), []);
  await h.emit("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "502 bad gateway" }] });
  await h.settle("error");
  await h.settled();
  assert.doesNotMatch(h.audit(), /nudge-scheduled/);
  assert.equal(h.providerCalls.submit.length, 0);
  assert.deepEqual(h.sent, []);
  branch.splice(index);
  h.setPercent(10);
  await h.emit("session_tree", {});
  assert.deepEqual(drafts(await h.settle()), ["pi-auto-continuation"]);
});

test("manual session cannot be restarted at turn_end by a threshold alone with pending evidence", async t => {
  const { h, branch } = await setup(t, { on: false });
  branch.push(task());
  h.setPercent(91);
  assert.deepEqual(drafts(await h.turnEnd()), []);
  assert.deepEqual(drafts(await h.settle()), []);
  const warning = await h.emit("turn_end", { outcome: "completed", toolResults: [{}] });
  assert.deepEqual(drafts(warning), []);
  receive(h, branch, HANDOFF_TYPE);
  assert.ok(warning.every(r => !r?.continue));
  assert.deepEqual(h.sent, []);
});

test("manual short session gets the round-count reminder without task evidence", async t => {
  const { h, branch } = await setup(t, { on: false });
  branch.splice(0, branch.length, userTurn("work"), assistant());
  const [result] = await h.settle();
  assert.equal(result.continue, true);
  assert.deepEqual(drafts([result]), [CONTINUE_TYPE]);
});

test("model warning wins over percentage handoff once; at hard cap neither fallback fires", async t => {
  const { h, branch } = await setup(t);
  h.setPercent(91);
  branch.push(task());
  const result = await h.settle();
  assert.deepEqual(drafts(result), []);
  assert.ok(result.every(r => !r?.continue));
  receive(h, branch, HANDOFF_TYPE);
  assert.deepEqual(drafts(await h.settle()), []);
  branch.pop();
  branch.push(...Array.from({ length: 80 - 15 }, assistant));
  h.setPercent(10);
  assert.deepEqual(drafts(await h.turnEnd()), []);
  assert.deepEqual(drafts(await h.settle()), []);
  assert.equal(h.custom.length, 1);
  assert.equal(h.providerCalls.submit.length, 0);
  assert.deepEqual(h.sent, []);
});

test("child entry keeps accounting without guard gates, Auto tools or state driver", async t => {
  const prev = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_CHILD = "1";
  try {
    const events = new Map(), commands = [];
    const emit = t.mock.fn();
    registerAuto({ events: { emit }, on: (name, handler) => events.set(name, handler), registerCommand: name => commands.push(name), registerTool: () => assert.fail() });
    assert.deepEqual(commands, ["astra-guard"]);
    for (const name of ["tool_call", "tool_execution_start", "session_before_tree", "session_before_fork", "session_before_compact", "context"]) assert.ok(!events.has(name));
    const ctx = { model, mode: "print", sessionManager: { getSessionId: () => "child", getBranch: () => [] } };
    await events.get("session_start")({}, ctx);
    await events.get("before_provider_request")({ payload: { model: model.id } }, ctx);
    assert.ok(!emit.mock.calls.some(c => c.arguments[0] === "subagent:acknowledge-extension"));
  } finally {
    if (prev === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prev;
  }
});
