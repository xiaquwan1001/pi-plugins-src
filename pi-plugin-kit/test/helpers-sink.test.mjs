// 下沉小工具自测：tokenizeCommandArgs / clampText / parseEnvPositiveMs（l2-sink2 lane a）。
import assert from "node:assert/strict";
import test from "node:test";

import { clampText, parseEnvPositiveMs, tokenizeCommandArgs } from "../index.mjs";

test("tokenizeCommandArgs：quote-aware 分词，单/双引号去引号且保留空白，其余按空白切", () => {
	assert.deepEqual(tokenizeCommandArgs('--cwd "/tmp/a b" --kickoff \'hi there\''), [
		"--cwd",
		"/tmp/a b",
		"--kickoff",
		"hi there",
	]);
	assert.deepEqual(tokenizeCommandArgs("  list   --limit=5\t--json "), ["list", "--limit=5", "--json"]);
	assert.deepEqual(tokenizeCommandArgs(""), []);
	assert.deepEqual(tokenizeCommandArgs("   "), []);
	assert.deepEqual(tokenizeCommandArgs("--goal ''"), ["--goal", ""], "空引号也保留成一个空 token");
	assert.deepEqual(tokenizeCommandArgs("--a 'x\"y'"), ["--a", 'x"y'], "单引号内的双引号原样保留");
	assert.deepEqual(tokenizeCommandArgs(undefined), [], "非字符串按空串处理");
});

test("clampText：trim 后非空才截到 <=max，否则 undefined", () => {
	assert.equal(clampText("  ship 0.1.0  ", 200), "ship 0.1.0");
	assert.equal(clampText("x".repeat(500), 200).length, 200);
	assert.equal(clampText("abcdef", 3), "abc");
	assert.equal(clampText("", 200), undefined);
	assert.equal(clampText("   \n\t ", 200), undefined);
	assert.equal(clampText(undefined, 200), undefined);
	assert.equal(clampText(null, 200), undefined);
	assert.equal(clampText(123, 200), undefined, "非字符串一律 undefined");
});

test("parseEnvPositiveMs：trim 后 Number 有限且 >0 才用，否则回落 fallback", () => {
	assert.equal(parseEnvPositiveMs({ WAIT_MS: "1500" }, "WAIT_MS", 90_000), 1500);
	assert.equal(parseEnvPositiveMs({ WAIT_MS: " 250 " }, "WAIT_MS", 90_000), 250);
	assert.equal(parseEnvPositiveMs({ WAIT_MS: "0.5" }, "WAIT_MS", 90_000), 0.5);
	for (const bad of ["", "   ", "0", "-5", "abc", "NaN", "Infinity"]) {
		assert.equal(parseEnvPositiveMs({ WAIT_MS: bad }, "WAIT_MS", 90_000), 90_000, `"${bad}" 回落默认`);
	}
	assert.equal(parseEnvPositiveMs({}, "WAIT_MS", 90_000), 90_000, "未设置回落默认");
	assert.equal(parseEnvPositiveMs(undefined, "WAIT_MS", 90_000), 90_000, "env 缺失回落默认");
});
