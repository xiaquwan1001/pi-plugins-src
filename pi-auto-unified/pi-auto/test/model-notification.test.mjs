import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { clearKeepAliveState, cwdTag, localDate, readJson, writeJsonAtomic, autoRoot } from "pi-auto-core";
import { assessSession, matchesModel, modelProfile, parseModelPolicy, resolveModelPolicy } from "pi-auto-core/model-policy";
import { writeWaitingEntry } from "pi-auto-core/waiting";
import { resolveConfig } from "../src/units/session/model-resource.ts";
import { CONTINUE_TYPE, HANDOFF_TYPE } from "../src/policy/model-text.ts";
import { TASK } from "../src/units/session/branch.ts";
import { createHost } from "./helpers.mjs";

const flash = { provider: "custom.ustc-pool", id: "deepseek-flash" };
const astra = { ...flash, id: "gpt-6.3-astra" };
const sol = { ...flash, id: "gpt-6.2-sol" };
const other = { ...flash, provider: "other" };
const defaults = resolveConfig({});
const profile = modelProfile(flash, defaults);
const idle = profile.idleNudge;
const error = profile.errorNudge;
const budgetFile = h => join(autoRoot(), "idle-budget", cwdTag(h.ctx.cwd) + "-" + profile.id + ".json");
const assistant = model => ({ type: "message", message: {
  role: "assistant", provider: model.provider, model: model.id, stopReason: "stop", content: [],
} });

test("exact provider/id isolates Flash thresholds, texts and budgets from Astra, Sol and fallback", () => {
  assert.equal(profile.id, "ustc-deepseek-flash");
  assert.equal(modelProfile(profile.models[0], defaults), profile);
  for (const model of [flash.id, { id: flash.id }, other, { ...flash, id: flash.id + "-mini" }]) {
    assert.equal(matchesModel(model, defaults), false);
    assert.equal(resolveModelPolicy(model, defaults).idleNudge, undefined);
  }
  for (const [model, turns, tokens, max, drafts] of [
    [flash, 240, 850_000, 256, 6], [astra, 92, 210_000, 100, 3], [sol, 92, 210_000, 100, 3],
  ]) {
    const config = resolveModelPolicy(model, defaults);
    assert.equal(config.maxAutoContinue, drafts);
    assert.equal(!!config.idleNudge, model === flash);
    assert.equal(!!config.errorNudge, model === flash);
    const assess = (assistantTurns, contextTokens) => assessSession({ model, config: defaults, counts: { assistantTurns }, contextTokens });
    assert.equal(assess(turns - 1, tokens - 1).needsHandoff, false);
    assert.deepEqual(assess(turns, tokens - 1).handoffReasons, ["assistant_turns"]);
    assert.deepEqual(assess(turns - 1, tokens).handoffReasons, ["context_tokens"]);
    assert.equal(assess(max - 1, tokens).atHardCap, false);
    assert.equal(assess(max, tokens).atHardCap, true);
  }
  assert.deepEqual([idle.initialDelayMs, ...idle.backoffMs, idle.maxPerSession, idle.maxPerDay], [900_000, 1_800_000, 3_600_000, 2, 3]);
  assert.deepEqual([error.delayMs, error.maxAttempts, error.attemptBudget], [5000, 2, 6]);
});

test("profile validation rejects ambiguous rules and malformed budgets atomically; empty array disables profiles", () => {
  const parse = profiles => parseModelPolicy({ ...defaults, profiles });
  for (const patch of [
    { id: "" }, { label: "bad label" }, { models: [flash.id] }, { models: ["other/*"] }, { unknown: 0 },
    { handoffAssistantTurns: -1 }, { maxAutoContinue: 1.5 }, { redactSecrets: false },
    { idleNudge: { ...idle, maxPerDay: 0 } }, { idleNudge: { ...idle, backoffMs: [] } },
    { idleNudge: { ...idle, initialDelayMs: Number.MAX_SAFE_INTEGER } }, { idleNudge: { ...idle, text: " " } },
    { errorNudge: { ...error, attemptBudget: -1 } }, { errorNudge: { ...error, delayMs: -1 } },
    { errorNudge: { ...error, extra: true } },
  ]) assert.throws(() => parse([{ ...profile, ...patch }]), /Invalid model policy/);
  assert.throws(() => parse([profile, { ...profile, id: "other" }]));
  assert.throws(() => parse([profile, { ...profile, models: ["other/flash"] }]));
  const copy = parse([profile]);
  copy.profiles[0].idleNudge.backoffMs[0] = 1;
  assert.notEqual(idle.backoffMs[0], 1);
  for (const config of [parse([]), parse([{ ...profile, enabled: false }]), { ...defaults, enabled: false }]) {
    assert.equal(matchesModel(flash, config), false);
    assert.equal(resolveModelPolicy(flash, config).idleNudge, undefined);
  }
});

async function setup(t, { model = flash, tokens = 10_000, ...options } = {}) {
  const previous = process.env;
  process.env = { ...previous };
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(2026, 11, 10, 12).getTime() });
  const h = createHost({ loop: "on", handoff: "auto", ...options });
  t.after(async () => {
    try { await h.shutdown(); h.cleanup(); } finally { process.env = previous; }
  });
  h.ctx.model = model;
  const entries = Array.from({ length: 15 }, () => assistant(model));
  h.ctx.sessionManager.getBranch = () => entries;
  h.ctx.getContextUsage = () => ({ tokens, contextWindow: 1_000_000, percent: tokens === null ? null : tokens / 10_000 });
  await h.boot({ reason: "startup" });
  const settle = async (patch = {}) => {
    const results = await h.emit("agent_before_settle", { outcome: "completed", ...patch });
    await h.settled();
    return results.filter(Boolean);
  };
  return { h, entries, settle, tick: ms => t.mock.timers.tick(ms), usage: n => { tokens = n; } };
}

test("active model wins over mixed history for status, system note, first steer and handoff", async t => {
  const { h, entries, usage } = await setup(t, { tokens: 400_000 });
  assert.match(h.status["pi-auto:model-policy"], /^dsf 轮 15\/256/);
  entries.unshift(assistant(astra));
  await h.emit("session_tree");
  assert.doesNotMatch(h.status["pi-auto:model-policy"], /⚠/);
  await h.commands["astra-guard"].handler("", h.ctx);
  assert.match(h.notifies.at(-1).text, /预警 助手 240 · 上下文 850000 · 续做 0\/6/);
  const systemPromptOptions = {};
  await h.emit("input", { source: "rpc", text: "work" });
  await h.emit("before_agent_start", { messageType: "user", systemPromptOptions });
  assert.match(systemPromptOptions.sections.pi_auto_model_policy, /USTC DeepSeek Flash/);
  assert.deepEqual(h.sent.map(m => m.text), [profile.steerOnUserInput]);
  const follow = () => h.emit("turn_end", { outcome: "completed", toolResults: [{}] });
  await follow();
  assert.equal(h.custom.length, 0);
  usage(850_000);
  await follow();
  assert.equal(h.custom[0].message.customType, HANDOFF_TYPE);
  assert.match(h.custom[0].message.content, /上下文到线/);
  entries.shift();
  h.ctx.model = astra;
  await h.emit("model_select", { previousModel: flash, model: astra });
  usage(210_000);
  await h.emit("session_tree");
  assert.match(h.status["pi-auto:model-policy"], /^astra 轮 15\/100 .*⚠/);
});

test("only final idle arms, one wake per settlement, backoff and session cap survive reload", async t => {
  const { h, tick, settle } = await setup(t);
  h.ctx.isIdle = () => false;
  assert.ok(!h.state().idleDueAt);
  await h.settle();
  assert.ok(!h.state().idleDueAt);
  h.ctx.isIdle = () => true;
  await h.settled();
  await h.settled();
  assert.equal(Date.parse(h.state().idleDueAt), Date.now() + idle.initialDelayMs);
  tick(idle.initialDelayMs - 1);
  assert.deepEqual(h.sent, []);
  tick(1);
  assert.deepEqual(h.sent, [{ text: idle.text, opts: { deliverAs: "steer" } }]);
  assert.equal(h.state().idleDueAt, null);
  tick(7_200_000);
  assert.equal(h.sent.length, 1);
  await h.boot({ reason: "reload" });
  assert.ok(!h.state().idleDueAt);
  assert.deepEqual(await settle(), []);
  assert.equal(Date.parse(h.state().idleDueAt), Date.now() + idle.backoffMs[0]);
  tick(idle.backoffMs[0]);
  assert.equal(h.sent.length, 2);
  await settle();
  assert.ok(!h.state().idleDueAt);
  assert.equal(h.state().idleNudges, 2);
  assert.deepEqual(readJson(budgetFile(h)), { day: localDate(), used: 2 });
  assert.equal(h.audit().match(/"kind":"idle-armed"/g).length, 2);
  assert.equal(h.providerCalls.submit.length, 0);
});

test("per-day cap covers same-process session changes, resets next local date; override uses last backoff", async t => {
  const custom = { ...profile, idleNudge: { ...idle, initialDelayMs: 9, backoffMs: [23], maxPerSession: 4 } };
  const { h, tick, settle } = await setup(t, { modelPolicy: { schemaVersion: 1, profiles: [custom] } });
  for (const ms of [9, 23, 23]) {
    await settle();
    assert.equal(Date.parse(h.state().idleDueAt) - Date.now(), ms);
    tick(ms);
  }
  assert.equal(h.sent.length, 3);
  h.setSessionId("next");
  await h.boot({ reason: "new" });
  await settle();
  assert.ok(!h.state().idleDueAt);
  assert.equal(h.state().idleNudges, undefined);
  tick(86_400_000);
  await settle();
  tick(9);
  assert.equal(h.state().idleDate, localDate());
  assert.deepEqual(readJson(budgetFile(h)), { day: localDate(), used: 1 });
  assert.equal(h.state().idleNudges, 1);
  assert.equal(h.sent.length, 4);
});

test("armed idle registers host liveness and releases it when a timer takes over", async t => {
  const key = Symbol.for("@agegr/pi-web/session-liveness/v1");
  const previous = globalThis[key];
  const active = new Set();
  globalThis[key] = { version: 1, register(p) { active.add(p); return () => active.delete(p); } };
  t.after(() => { if (previous) globalThis[key] = previous; else delete globalThis[key]; });
  const { h, settle, tick } = await setup(t);
  assert.equal(active.size, 0);
  await settle();
  assert.equal(active.size, 1);
  assert.equal([...active][0].isActive(), true);
  await h.callTool("auto_timer", { action: "set", after: "1h" });
  assert.equal(h.state().idleDueAt, null);
  assert.equal(active.size, 1);
  await h.callTool("auto_timer", { action: "cancel", id: "all" });
  assert.equal(active.size, 0);
  tick(idle.initialDelayMs);
  assert.deepEqual(h.sent, []);
});

test("another host using the final daily slot invalidates an armed reminder", async t => {
  const { h, settle, tick } = await setup(t);
  await settle();
  assert.ok(h.state().idleDueAt);
  assert.ok(writeJsonAtomic(budgetFile(h), { day: localDate(), used: idle.maxPerDay }));
  tick(idle.initialDelayMs);
  assert.deepEqual(h.sent, []);
  assert.equal(h.state().idleDueAt, null);
  assert.ok(!h.state().idleNudges);
  assert.match(h.audit(), /idle-cancelled.*budget/);
});

for (const [name, cancel] of [
  ["input", h => h.emit("input", { source: "interactive", text: "work" })],
  ["off", h => h.callTool("auto_switch", { action: "off" })],
  ["tree", h => h.emit("session_tree")], ["new run", h => h.emit("agent_start")],
  ["model", h => h.emit("model_select", { model: other, previousModel: flash })],
  ["session", h => h.boot({ reason: "reload" })], ["shutdown", h => h.shutdown("reload")],
]) test(`idle cancelled by ${name} without consuming budget`, async t => {
  const { h, settle, tick } = await setup(t);
  await settle();
  assert.ok(h.state().idleDueAt);
  await cancel(h);
  assert.ok(!h.state().idleDueAt);
  tick(idle.initialDelayMs);
  assert.deepEqual(h.sent, []);
  assert.ok(!h.state().idleNudges);
});

test("no idle alongside drafts, queued messages, handoff, task waits, unknown context or warning", async t => {
  let pending;
  const { h, entries, settle, usage } = await setup(t, { provider: { pending: () => pending } });
  const skipped = async patch => { await settle(patch); assert.ok(!h.state().idleDueAt); };
  await skipped({ continue: true });
  await skipped({ context: { pendingMessages: [{ role: "user" }] } });
  for (const customType of [CONTINUE_TYPE, HANDOFF_TYPE, "pi-auto-continuation"]) {
    await skipped({ entries: [{ type: "custom_message", customType }] });
  }
  pending = { cwd: h.ctx.cwd };
  await skipped();
  pending = undefined;
  for (const data of [{ state: "active", waiting: true }, { state: "completed" }]) {
    entries.push({ type: "custom", customType: TASK, data });
    await skipped();
    entries.pop();
  }
  for (const n of [null, 850_000, 1_000_000]) { usage(n); await skipped(); }
  usage(2000);
  entries.push({ type: "message", message: { role: "toolResult", toolName: "session_handoff", isError: false } });
  await skipped();
  assert.doesNotMatch(h.audit(), /idle-armed/);
});

for (const reason of ["timer", "bg", "handoff", "messages", "waker", "waiting", "busy", "stale", "disk-off"]) {
  test(`idle revalidates ${reason} at timeout`, async t => {
    let pending;
    const { h, settle, tick } = await setup(t, { staleCtx: true, provider: { pending: () => pending } });
    await settle();
    assert.ok(h.state().idleDueAt);
    tick(idle.initialDelayMs - 1);
    switch (reason) {
      case "timer": await h.callTool("auto_timer", { action: "set", after: "1h" }); break;
      case "bg": t.mock.method(h.units.bg, "count", () => 1); break;
      case "handoff": pending = { cwd: h.ctx.cwd }; break;
      case "messages": h.ctx.hasPendingMessages = () => true; break;
      case "waker": t.mock.method(h.units.waker, "pending", () => [{}]); break;
      case "waiting": assert.ok(writeWaitingEntry({ pid: process.pid, sessionId: "sess-1", source: "taskboard", ref: "t-1" })); break;
      case "busy": h.ctx.isIdle = () => false; break;
      case "stale": h.makeStale(); break;
      case "disk-off": assert.ok(clearKeepAliveState({ sessionId: "sess-1" })); break;
    }
    tick(1);
    assert.ok(!h.state().idleDueAt);
    assert.deepEqual(h.sent, []);
    if (reason === "disk-off") assert.equal(h.state().keepAlive, false);
    else if (reason !== "stale") {
      await settle();
      assert.ok(!h.state().idleDueAt, "also suppressed at arm time");
    }
  });
}

async function fail(h, errorMessage = "502 gateway private-fixture", { attempts = 1, summary = false, aborted = false } = {}) {
  const message = { role: "assistant", stopReason: "error", errorMessage };
  for (let i = 0; i < attempts; i++) await h.emit("agent_end", { messages: [message] });
  if (summary) await h.emit("session_compact_failed", { errorMessage });
  await h.settle("error");
  await h.settled(aborted);
}

test("Flash gateway uses only profile delay, fixed text and bounded chain, not generic env or raw errors", async t => {
  const { h, tick } = await setup(t);
  process.env.PI_AUTO_NUDGE_MAX = "0";
  process.env.PI_AUTO_ERROR_ATTEMPT_MAX = "0";
  for (let i = 0; i < 3; i++) {
    await fail(h);
    tick(error.delayMs - 1);
    assert.equal(h.sent.length, i);
    tick(1);
    await h.emit("input", { source: "extension", text: error.text });
  }
  assert.deepEqual(h.sent.map(m => m.text), [error.text, error.text]);
  assert.match(h.audit(), /nudge-exhausted/);
  assert.doesNotMatch(h.audit(), /private-fixture|idle-armed/);
  await h.emit("input", { source: "rpc", text: "check" });
  await fail(h, "connection reset", { attempts: 6 });
  tick(error.delayMs);
  assert.equal(h.sent.length, 2);
  assert.match(h.audit(), /attempt-budget.*"errorAttempts":6/);
});

test("gateway status never overrides evidence of partial output", async t => {
  const { h, tick } = await setup(t);
  await h.emit("provider_stream_event", { provider: flash.provider, model: flash.id, data: { type: "content_block_delta" } });
  const message = { role: "assistant", stopReason: "error", errorMessage: "502 gateway" };
  await h.emit("message_end", { message });
  await h.emit("turn_end", { message, outcome: "error" });
  await fail(h);
  tick(error.delayMs);
  assert.deepEqual(h.sent, []);
  assert.doesNotMatch(h.audit(), /nudge-scheduled/);
});

test("gateway skip on quota, generic, summary, abort, cancellation, switch, explicit rejection and off", async t => {
  const { h, tick } = await setup(t, { errorNudge: "always" });
  await fail(h, "429 insufficient_quota");
  await fail(h, "invalid argument");
  await fail(h, undefined, { summary: true });
  await fail(h, undefined, { aborted: true });
  assert.doesNotMatch(h.audit(), /nudge-scheduled|private-fixture/);
  await fail(h);
  await h.emit("model_select", { model: other, previousModel: flash });
  tick(error.delayMs);
  await fail(h);
  await h.emit("input", { source: "interactive", text: "stop" });
  tick(error.delayMs);
  await h.emit("after_provider_response", { status: 503, headers: { "x-pool-error": "context_limit" } });
  const message = { role: "assistant", stopReason: "error", errorMessage: "503 gateway" };
  await h.emit("message_end", { message });
  await h.emit("turn_end", { message, outcome: "error" });
  await fail(h);
  tick(error.delayMs);
  await h.callTool("auto_switch", { action: "off" });
  await h.emit("session_tree");
  await fail(h);
  tick(error.delayMs);
  assert.deepEqual(h.sent, []);
  assert.equal(h.audit().match(/"kind":"nudge-scheduled"/g).length, 2);
});

for (const model of [astra, sol, other]) test(`${model.provider}/${model.id}: no profile wakes, generic fallback only on miss`, async t => {
  const { h, settle, tick } = await setup(t, { model });
  const drafts = await settle();
  assert.equal(drafts.length, Number(model === other));
  assert.ok(!h.state().idleDueAt);
  await fail(h, "ECONNRESET");
  tick(idle.initialDelayMs);
  if (model === other) assert.match(h.sent[0].text, /^【pi:auto:nudge】/);
  else assert.deepEqual(h.sent, []);
});
