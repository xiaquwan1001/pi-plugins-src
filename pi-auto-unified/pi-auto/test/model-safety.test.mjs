import assert from "node:assert/strict";
import test from "node:test";
import { assessSession, inspectContent } from "pi-auto-core/model-policy";
import { finalError, RequestEvidence, verdict } from "../src/policy/pool-error.ts";
import { completeBoundary } from "../src/units/session/branch.ts";
import { createRequestObserver } from "../src/units/session/model-request.ts";
import { resolveConfig } from "../src/units/session/model-resource.ts";
import poolErrors from "./fixtures/pool-error-v1.synthetic.json" with { type: "json" };

const config = resolveConfig({});
const model = "gpt-6.3-astra";
const failure = errorMessage => ({ role: "assistant", stopReason: "error", errorMessage });

// 分通道验证，避免命中的 HTTP 头掩盖 SSE 或 JSON 的解析差异。
function checkPoolCode(code, expected) {
  const error = { code };
  for (const header of ["x-pool-error", "X-Pool-Error"]) {
    const request = new RequestEvidence();
    request.response(400, { [header]: code });
    const result = request.finish(failure(""));
    assert.equal(result?.classification, expected, `${header}: ${code}`);
    if (expected) {
      assert.notEqual(result.retryable, true);
      assert.equal(result.attempt, null);
    }
  }
  for (const body of [error, { error }]) {
    const json = JSON.stringify(body);
    assert.equal(finalError(failure(json)), expected, json);
  }
  for (const data of [{ type: "error", code }, { type: "response.failed", response: { error } }]) {
    const request = new RequestEvidence();
    request.stream(data);
    assert.equal(request.finish(failure(""))?.classification, expected, `${data.type}: ${code}`);
  }
  assert.equal(finalError({ ...failure(""), error }), expected, `error.code: ${code}`);
  assert.equal(finalError(failure(code)), expected, `errorMessage: ${code}`);
}

for (const { classification, aliases = [], firstSentence } of poolErrors.causes) {
  test(`pool-error v1 合成对拍：${classification} 的 HTTP 头、JSON、SSE、失败字段与正常正文`, () => {
    for (const code of [classification, ...aliases]) checkPoolCode(code, classification);
    assert.equal(finalError(failure(`400 ${firstSentence}`)), classification);
    assert.equal(finalError(failure(`Error: HTTP 400: ${firstSentence} Extra detail.`)), classification);

    const text = `${firstSentence} ${JSON.stringify({ error: { code: classification } })}`;
    const content = [{ type: "text", text }];
    const request = new RequestEvidence();
    request.stream({ type: "response.output_text.delta", delta: text });
    assert.equal(request.finish({ role: "assistant", stopReason: "stop", content }), undefined);
    assert.equal(finalError({ role: "assistant", stopReason: "error", content }), undefined);
    assert.equal(finalError({ role: "toolResult", isError: true, content }), undefined);
  });
}

test("C0 兼容旧拒绝语句；未知码、普通 400、认证失败与正常讨论无终因", () => {
  for (const text of ["请求中疑似包含凭据，转发前拦截", "转发前疑似凭据拦截", "Request blocked before forwarding because it may contain credentials. Review the request and conversation history before retrying."]) {
    assert.ok(finalError(failure("400 " + text)) === "credential_risk");
    assert.ok(!finalError({ ...failure(text), stopReason: "stop" }));
    const request = new RequestEvidence();
    request.stream({ type: "response.output_text.delta", delta: text });
    assert.ok(!request.finish({ role: "assistant", stopReason: "stop" }));
  }
  for (const code of poolErrors.unknownCodes) checkPoolCode(code, undefined);
  for (const [status, text] of [
    [400, "invalid_request"], [401, "authentication failed"], [403, "unauthorized"],
    [400, "讨论密钥风险与转发前拦截"], [429, "rate limited"], [500, "server error"],
  ]) {
    const request = new RequestEvidence();
    request.response(status, {});
    assert.equal(request.finish(failure(`${status} ${text}`)), undefined);
  }
});

test("文档轮次错误仅在失败字段命中，HTTP 外壳、嵌套和 SSE 同类", () => {
  const error = {"code":"invalid_request_error","message":"This session has reached its limit of 100 turns. Start a new session to continue. Completed turns are unaffected.","type":"invalid_request_error"};
  for (const body of [error, { error }]) {
    const raw = "400: " + JSON.stringify(body);
    assert.equal(finalError(failure(raw)), "conversation_limit");
    assert.equal(finalError({ ...failure(raw), stopReason: "stop" }), undefined);
  }
  assert.equal(finalError(failure("Quoted: " + error.message)), undefined);
  assert.equal(finalError(failure(error.message.replace("turns", "tool calls"))), undefined);
  const output = new RequestEvidence();
  output.stream({ type: "response.output_text.delta", delta: error.message });
  assert.equal(output.finish({ role: "assistant", stopReason: "stop" }), undefined);
  const request = new RequestEvidence();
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
  const refusal = new RequestEvidence();
  refusal.stream({ type: "response.refusal.done" });
  assert.equal(refusal.finish({ role: "assistant", stopReason: "stop" }).classification, "content_refusal");
  assert.ok(finalError({ role: "assistant", stopReason: "aborted" }) === "request_cancelled");
  assert.ok(verdict("upstream_unavailable").retryable === null);
});

test("无明确终因的失败才按部分输出或 502/503/504 兜底；新响应清掉旧线索", () => {
  for (const status of [502, 503, 504]) {
    const request = new RequestEvidence();
    request.response(status, { "x-pool-error": "future_pool_error" });
    assert.deepEqual(request.finish(failure("")), verdict("upstream_unavailable"));
  }
  const request = new RequestEvidence();
  request.response(503, {});
  request.stream({ type: "response.output_text.delta", delta: "partial" });
  assert.deepEqual(request.finish(failure("")), verdict("stream_interrupted", true));
  const nextResponse = new RequestEvidence();
  nextResponse.response(503, { "x-pool-error": "upstream_unavailable" });
  nextResponse.stream({ type: "response.output_text.delta", delta: "partial" });
  nextResponse.response(200, {});
  assert.equal(nextResponse.finish(failure("")), undefined);

  const explicit = new RequestEvidence();
  explicit.stream({ type: "error", code: "upstream_unavailable", partial_output: true });
  const result = explicit.finish(failure(""));
  assert.equal(result.classification, "upstream_unavailable");
  assert.equal(result.partial_output, true);
  assert.equal(result.retryable, false);
});

test("同一观察器开始下一请求，不继承上次 HTTP、部分输出或待结算的 SSE 取消", () => {
  const ctx = { model: { id: model, provider: "offline" } };
  const observer = createRequestObserver(target => target?.id === model);
  observer.begin(ctx.model);
  observer.response({ status: 503, headers: { "x-pool-error": "credential_risk" } }, ctx);
  observer.stream({ data: { type: "response.output_text.delta", delta: "partial" } }, ctx);
  observer.begin(ctx.model);
  assert.equal(observer.messageEnd(failure("400 invalid_request"), ctx), undefined);

  observer.begin(ctx.model);
  observer.stream({ data: { type: "response.cancelled" } }, ctx);
  assert.deepEqual(observer.messageEnd(failure(""), ctx), verdict("request_cancelled"));
  observer.begin(ctx.model);
  assert.equal(observer.finishTurn({ message: failure("401 authentication failed") }, ctx), undefined);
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
