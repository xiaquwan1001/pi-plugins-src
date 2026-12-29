import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "bin", "launch-check.mjs");

function run(args) {
	try {
		return { code: 0, stdout: execFileSync(process.execPath, [script, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
	} catch (error) {
		return { code: error.status, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
	}
}

test("launch-check --help 输出用法", () => {
	const r = run(["--help"]);
	assert.equal(r.code, 0);
	assert.match(r.stdout, /--no-session/);
	assert.match(r.stdout, /deepseek-flash/);
});

test("launch-check 拒绝录制模型", () => {
	for (const model of ["custom.ustc-pool/gpt-6.3-astra", "gpt-6.2-sol"]) {
		const r = run(["--model", model]);
		assert.equal(r.code, 2);
		assert.match(r.stderr, /refusing recorded model/);
	}
});

test("launch-check 未知参数报错", () => {
	const r = run(["--bogus"]);
	assert.equal(r.code, 2);
});
