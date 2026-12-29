import assert from "node:assert/strict";
import test from "node:test";
import { assessSession, inspectContent } from "pi-auto-core/model-policy";
import { finalError, RequestEvidence, verdict } from "../src/policy/pool-error.ts";
import { completeBoundary } from "../src/units/session/branch.ts";
import { resolveConfig } from "../src/units/session/model-resource.ts";

const config = resolveConfig({});
const model = "gpt-6.3-astra";
const failure = errorMessage => ({ role: "assistant", stopReason: "error", errorMessage });

test("C0 白名单按请求重置；只读错误字段，不将正常讨论、普通 400 或认证错误视为风险", () => {
  for (const text of ["请求中疑似包含凭据，转发前拦截", "转发前疑似凭据拦截", "Request blocked before forwarding because it may contain credentials. Review the request and conversation history before retrying."]) {
    assert.ok(finalError(failure("400 " + text)) === "credential_risk");
    assert.ok(!finalError({ ...failure(text), stopReason: "stop" }));
    const request = new RequestEvidence();
    request.stream({ type: "response.output_text.delta", delta: text });
    assert.ok(!request.finish({ role: "assistant", stopReason: "stop" }));
  }
  for (const text of ["400 invalid_request", "401 authentication failed", "讨论密钥风险与转发前拦截", "403 unauthorized"]) {
    const request = new RequestEvidence();
    request.response(400, { "x-pool-error": "toString" });
    assert.ok(!request.finish(failure(text)));
  }
  assert.ok(finalError(failure("400 Request blocked because the selected upstream conversation limit would be exceeded.")) === "conversation_limit");
  assert.ok(finalError(failure("400 Request blocked because the selected upstream context limit would be exceeded.")) === "context_limit");
  for (const classification of ["credential_risk", "unsupported_modality", "conversation_limit", "context_limit", "content_refusal", "stream_interrupted", "request_cancelled", "upstream_unavailable"]) {
    const request = new RequestEvidence();
    request.response(400, { "x-pool-error": classification });
    const result = request.finish(failure(""));
    assert.ok(result.classification === classification && result.retryable !== true && result.attempt === null);
    assert.ok(finalError(failure(JSON.stringify({ error: { code: classification } }))) === classification);
    assert.ok(!new RequestEvidence().finish(failure("400")));
  }
});

test("真实轮次错误仅在失败字段命中，HTTP 外壳、嵌套和 SSE 同类", () => {
  const error = {"code":"invalid_request_error","message":"This session has reached its limit of 100 turns. Start a new session to continue. Completed turns are unaffected.","type":"invalid_request_error"};
  for (const body of [error, { error }]) {
    const raw = "400: " + JSON.stringify(body);
    assert.equal(finalError(failure(raw)), "conversation_limit");
    assert.equal(finalError({ ...failure(raw), stopReason: "stop" }), undefined);
  }
  assert.equal(finalError(failure("Quoted: " + error.message)), undefined);
  assert.equal(finalError(failure(error.message.replace("turns", "tool calls"))), undefined);
  const request = new RequestEvidence();
  request.stream({ type: "response.output_text.delta", delta: error.message });
  assert.equal(request.finish({ role: "assistant", stopReason: "stop" }), undefined);
  request.stream({ type: "response.failed", response: { error } });
  const result = request.finish(failure(""));
  assert.equal(result.classification, "conversation_limit");
  assert.equal(result.retryable, false);
  assert.doesNotMatch(JSON.stringify(result), /100 turns/);
});

test("错误事件、部分输出、取消及基础设施丢失信息均不能授权重放", () => {
  const marker = "invalid " + crypto.randomUUID();
  for (const frame of [{ type: "error", code: "credential_risk", message: marker },
    { type: "response.failed", response: { error: { code: "credential_risk", message: marker } } },
    { error: { message: "请求中疑似包含凭据，转发前拦截" } }]) {
    const request = new RequestEvidence();
    request.response(200, {});
    request.stream(frame);
    const v = request.finish(failure(""));
    assert.ok(v?.classification === "credential_risk" && !JSON.stringify(v).includes(marker));
  }
  const request = new RequestEvidence();
  request.response(503, { "x-pool-error": "upstream_unavailable" });
  request.response(200, {});
  request.stream({ type: "response.function_call_arguments.delta", delta: marker });
  const result = request.finish(failure(""));
  assert.ok(result.classification === "stream_interrupted" && result.partial_output && !result.retryable);
  assert.ok(finalError({ role: "assistant", stopReason: "aborted" }) === "request_cancelled");
  assert.ok(verdict("upstream_unavailable").retryable === null);
});

test("结构风险与低置信候选不同，纯文字和 schema 不误判为媒体", () => {
  const invalid = crypto.randomUUID();
  const key = ["api", "key"].join("_");
  for (const v of [{ [key]: invalid }, JSON.stringify({ [key]: invalid }), { metadata: { [key]: [invalid] } }]) {
    const r = inspectContent(v);
    assert.ok(r.decision.action === "stop" && r.decision.counts.structure === 1 && !JSON.stringify(r).includes(invalid));
    assert.ok(!inspectContent(r.value).changed);
  }
  const candidate = inspectContent({ [key]: "example" });
  assert.ok(candidate.decision.action === "review" && !candidate.changed);
  // 连字符占位/slug 夹具（如测试脚本里的 apiKey:'no-network-test-fixture'）只作低置信候选，不阻断
  for (const fixture of [{ [key]: "no-network-test-fixture" }, { code: "write('models.json',{apiKey:'no-network-test-fixture'})" }, { code: "apiKey:'no-network-test-fixture'" }]) {
    const r = inspectContent(fixture);
    assert.ok(r.decision.action === "review" && r.decision.category === null && !r.changed && r.decision.counts.structure === 0);
  }
  // UUID/含数字结构仍是高置信，不能被降级
  assert.ok(inspectContent({ code: "apiKey:'" + crypto.randomUUID() + "'" }).decision.action === "stop");
  for (const value of ["讨论密钥", "input_audio", "image_url", { parameters: { properties: { file: { type: "string" } } } }]) {
    assert.ok(inspectContent(value).decision.action === "allow");
  }
  const cycle = {};
  cycle.self = cycle;
  assert.ok(inspectContent(cycle).decision.action === "stop");
});

test("预警及硬线的前一、等于、后一位，未知用量不伪造上游终因", () => {
  for (const n of [78, 91, 92, 93, 99, 100, 101]) {
    const a = assessSession({ config, model, counts: { assistantTurns: n, toolCalls: 473 } });
    assert.ok(a.needsHandoff === (n >= 92) && a.atHardCap === (n >= 100));
    assert.deepEqual(a.handoffReasons, n >= 92 ? ["assistant_turns"] : []);
    assert.deepEqual(a.capReasons, n >= 100 ? ["assistant_turns"] : []);
  }
  for (const n of [null, 180000, 209999, 210000, 210001, 250000]) {
    const a = assessSession({ config, model, counts: {}, contextTokens: n });
    assert.ok(a.needsHandoff === (n >= 210000) && !a.atHardCap);
  }
});

test("恢复边界要求整批成对且无孤立、重复、未完成的嵌套结果", () => {
  const assistant = { message: { role: "assistant", content: [1, 2].map(id => ({ type: "toolCall", id })) } };
  const result = toolCallId => ({ message: { role: "toolResult", toolCallId } });
  assert.ok(completeBoundary([assistant, result(2), result(1)]));
  for (const list of [[assistant], [assistant, result(1)], [result(1)], [assistant, result(1), result(1)],
    [assistant, result(1), { message: { ...result(2).message, nestedCalls: { complete: false } } }], [{ message: failure("") }]]) {
    assert.ok(!completeBoundary(list));
  }
});
