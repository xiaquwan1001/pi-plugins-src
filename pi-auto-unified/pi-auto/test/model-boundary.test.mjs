import assert from "node:assert/strict";
import test from "node:test";
import { assessSession } from "pi-auto-core/model-policy";
import { decideModelBoundary } from "../src/policy/model-boundary.ts";
import defaults from "../resources/model-policy.json" with { type: "json" };

const { handoffAssistantTurns: warn, maxAssistantTurns: cap } = defaults;
const turn = { type: "turn_end" };
const follow = { ...turn, hasToolResults: true };
const threshold = { ...follow, tokens: 210000 };
const handoff = (route = "tool") => ({ action: "handoff", reason: "threshold", route });
const none = reason => ({ action: "none", reason });
const warning = reason => ({ action: "warning", reason });
const draft = reason => ({ action: "continue", reason });
const correct = field => ({ action: "correct", reason: "refused", field });

function decide({ rounds = 15, tools = 1, users = 2, tokens = 100, config, ...facts }) {
  const limits = Object.freeze({ ...defaults, ...config });
  const assessment = assessSession({
    model: defaults.models[0], config: limits, contextTokens: tokens,
    counts: { assistantTurns: rounds, toolCalls: tools, userTurns: users },
  });
  for (const value of Object.values(assessment)) if (typeof value === "object") Object.freeze(value);
  return decideModelBoundary(Object.freeze({
    type: "agent_before_settle", hasToolResults: false, hasToolCalls: false, hasUser: users > 0,
    limits, assessment: Object.freeze(assessment), limitReached: false, inactive: false, queue: "empty",
    mode: "active", route: "tool", waitingForTask: false, conflictingDraft: false, warningSeen: false,
    handoffSeen: false, attempts: 0, projectHintAvailable: true, unfinished: false, ...facts,
  }));
}

function check(base, rows) {
  for (const [changes, expected] of rows) {
    const input = { ...base, ...changes };
    assert.deepEqual(decide(input), expected, JSON.stringify(input));
  }
}

test("bound worker: hand off only at a safe threshold, never extend into unrelated work", () => {
  check({ route: "worker" }, [
    [{ rounds: 3 }, none("no-work")], [{ unfinished: true }, none("no-work")],
    [{ ...threshold }, handoff("worker")], [{ ...follow, rounds: warn }, handoff("worker")],
    [{ ...follow, rounds: cap - 1 }, handoff("report")], [{ ...follow, rounds: cap }, none("budget")],
    [{ ...threshold, handoff: "submitted" }, none("handoff")],
    [{ ...threshold, waitingForTask: true }, warning("waiting-task")],
    [{ ...follow, mode: "wait", rounds: warn }, warning("assistant-turns")],
    [{ ...follow, mode: "wait", rounds: cap - 1 }, warning("report-only")],
  ]);
});

test("real budget assessment: before, at and beyond the thresholds; reserve one last report", () => {
  check(follow, [
    [{ rounds: warn - 1, tokens: 209999 }, none("no-work")],
    [{ rounds: warn }, handoff()], [{ rounds: warn + 1 }, handoff()],
    [{ tokens: 210000 }, handoff()], [{ tokens: 210001 }, handoff()],
    [{ rounds: cap - 1 }, handoff("manual")], [{ rounds: cap - 1, route: "report" }, handoff("report")],
    [{ rounds: cap }, none("budget")], [{ rounds: cap + 1 }, none("budget")],
    [{ tokens: 250000, limitReached: true }, none("budget")],
  ]);
  check({ ...follow, config: { handoffToolCalls: 78, maxToolCalls: 100 } }, [
    [{ tools: 77 }, none("no-work")], [{ tools: 78 }, handoff()], [{ tools: 79 }, handoff()],
    [{ tools: 99 }, handoff("manual")], [{ tools: 100 }, none("budget")], [{ tools: 101 }, none("budget")],
    [{ tools: 98, limitReached: true }, none("budget")], // unrecorded preflights
  ]);
});

test("queued work, owner and prior drafts win over threshold or continuation", () => {
  check(threshold, [
    [{ inactive: true }, none("inactive")], [{ queue: "reminder" }, none("queued")],
    [{ queue: "messages" }, handoff()], [{ queue: "messages", hasToolResults: false }, none("queued")],
    [{ mode: "paused" }, none("paused")], [{ conflictingDraft: true }, none("draft")],
    [{ handoffSeen: true }, none("handoff")], [{ handoff: "submitted" }, none("handoff")],
  ]);
  check({ rounds: 1, unfinished: true }, [
    [{ mode: "paused" }, none("paused")], [{ queue: "messages" }, none("queued")],
    [{ inactive: true }, none("inactive")], [{ conflictingDraft: true }, none("draft")],
    [{ handoff: "requested" }, none("handoff")], [{ handoff: "submitted" }, none("handoff")],
  ]);
});

test("waiting or unknown context can only annotate a natural follow-up once", () => {
  check({ ...threshold, waitingForTask: true, unfinished: true }, [
    [{}, warning("waiting-task")], [{ rounds: warn }, warning("assistant-turns")],
    [{ hasToolResults: false, hasToolCalls: true }, none("waiting")],
    [{ type: "agent_before_settle" }, none("waiting")], [{ queue: "messages" }, none("waiting")],
    [{ mode: "wait" }, none("waiting")], [{ warningSeen: true }, none("waiting")],
    [{ handoffSeen: true, rounds: warn }, none("waiting")], [{ rounds: cap }, none("budget")],
  ]);
  check({ ...follow, rounds: warn }, [
    [{ tokens: null }, warning("assistant-turns")], [{ mode: "wait" }, warning("assistant-turns")],
    [{ tokens: null, rounds: warn - 1 }, none("waiting")], [{ tokens: null, hasToolResults: false }, none("waiting")],
    [{ warningSeen: true }, handoff()], // a previous warning does not spend the handoff
  ]);
});

test("a final answer does not start a handoff; passive sessions require actual tool results", () => {
  check({ tokens: 210000 }, [
    [{}, none("no-work")], [{ hasToolCalls: true }, none("no-work")], [{ unfinished: true }, handoff()],
    [turn, none("no-work")], [{ ...turn, hasToolCalls: true }, handoff()],
    [{ ...turn, unfinished: true, mode: "passive" }, none("passive")],
    [{ ...follow, mode: "passive" }, handoff()], [{ ...follow, route: "report" }, handoff("report")],
  ]);
});

test("an optional project hint is allowed in passive mode but does not replace a task", () => {
  check({ mode: "passive", rounds: 1 }, [
    [{}, draft("short")], [{ rounds: 15, users: 1 }, none("passive")], [{ users: 0 }, none("passive")],
    [{ ...turn }, none("passive")], [{ projectHintAvailable: false, attempts: 1 }, none("passive")],
    [{ attempts: 2 }, draft("short")], [{ attempts: 3 }, none("passive")],
    [{ config: { maxAutoContinue: 0 } }, none("passive")], [{ route: "report" }, none("passive")],
    [{ tokens: null }, none("waiting")], [{ unfinished: true }, none("passive")],
  ]);
  check({ unfinished: true }, [
    [{}, draft("unfinished")], [turn, none("no-work")], [{ route: "report" }, none("no-work")],
    [{ users: 0 }, none("no-work")], [{ rounds: 1 }, draft("unfinished")], [{ mode: "wait" }, none("waiting")],
  ]);
});

test("only explicit non-dispatch evidence can correct a refusal, never replay it", () => {
  check({ rounds: 2, handoffSeen: true, handoff: "refused", correction: "model", unfinished: true }, [
    [{}, correct("model")], [{ correction: "brief", mode: "passive" }, correct("brief")],
    [{ correction: undefined }, none("handoff")], [{ handoff: "submitted" }, none("handoff")],
    [follow, none("handoff")], [{ attempts: 3 }, none("handoff")], [{ rounds: cap - 1 }, none("handoff")],
    [{ config: { maxToolCalls: 2 } }, none("handoff")], [{ route: "manual" }, none("handoff")],
    [{ mode: "paused" }, none("paused")], [{ waitingForTask: true }, none("waiting")],
    [{ conflictingDraft: true }, none("draft")], [{ queue: "messages" }, none("queued")],
  ]);
});
