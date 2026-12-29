import assert from "node:assert/strict";
import test from "node:test";
import registerAuto from "../extensions/pi-auto.ts";
import { createHost } from "./helpers.mjs";
import { CONTINUE_TYPE, HANDOFF_TYPE, TURN_WARNING_TYPE } from "../src/policy/model-text.ts";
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
  assert.equal((await h.emit("tool_result", media))[0].content[0].type, "text");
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
  branch.push(...Array.from({ length: 92 - 15 }, assistantWithTool));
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
  branch.push(...Array.from({ length: 99 }, assistant));
  h.setPercent(10);
  assert.deepEqual(drafts(await h.turnEnd()), []);
  assert.deepEqual(drafts(await h.settle()), []);
  assert.equal(h.custom.length, 1);
  assert.equal(h.providerCalls.submit.length, 0);
  assert.deepEqual(h.sent, []);
});

test("child entry keeps safety hooks without Auto tools, commands or state driver", () => {
  const prev = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_SUBAGENT_CHILD = "1";
  try {
    const events = [], commands = [];
    registerAuto({ on: name => events.push(name), registerCommand: name => commands.push(name), registerTool: () => assert.fail() });
    assert.deepEqual(commands, ["astra-guard"]);
    assert.ok(events.includes("before_provider_request") && events.includes("tool_call"));
    assert.ok(!events.includes("tool_execution_start"));
  } finally {
    if (prev === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prev;
  }
});
