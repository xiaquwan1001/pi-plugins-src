import assert from "node:assert/strict";
import test from "node:test";
import { inspectContent } from "../src/model-policy.mjs";

test("未加引号的环境变量引用：工具参数、会话历史、序列化参数都只提示", () => {
  for (const ref of ["env.EXAMPLE_TOKEN", "process.env.EXAMPLE_KEY_2"]) {
    const args = { code: `const options = { token: ${ref} };` };
    for (const value of [args, { role: "assistant", content: [{ type: "toolCall", arguments: args }] },
      { type: "function_call", arguments: JSON.stringify(args) }]) {
      const result = inspectContent(value);
      assert.equal(result.decision.action, "review");
      assert.equal(result.decision.category, null);
      assert.equal(result.decision.counts.candidate, 1);
      assert.equal(result.value, value);
    }
  }
});

test("仅降级完整的裸引用：字面量、结构化值、精确命中和同段其他凭据仍隔离", () => {
  const ref = "env.EXAMPLE_TOKEN";
  const field = "token: ";
  for (const value of [{ token: ref }, JSON.stringify({ token: ref }), field + `'${ref}'`,
    field + ref + ".extra", field + "other.EXAMPLE_TOKEN"]) {
    assert.equal(inspectContent(value).decision.action, "stop");
  }
  const exact = inspectContent(field + ref, { secrets: [ref] });
  assert.equal(exact.decision.action, "stop");
  assert.equal(exact.decision.counts.exact, 1);
  assert.ok(!exact.value.includes(ref));
  const literal = crypto.randomUUID();
  const code = `${field}${ref}, password: '${literal}'`;
  const mixed = inspectContent(code, { tool: true });
  assert.equal(mixed.decision.action, "isolate");
  assert.equal(mixed.decision.counts.structure, 1);
  assert.ok(mixed.value.includes(ref) && !mixed.value.includes(literal));
});
