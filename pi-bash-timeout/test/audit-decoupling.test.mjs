// 审计解耦：扩展走 pi-plugin-kit 的审计原语（不再依赖 pi-auto-core），落盘路径仍保持
// `<PI_AUTO_AGENT_STATE>/audit.log` 以兼容既有消费者。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import registerExtension from "../extensions/pi-bash-timeout.ts";
import { createCtx, createFakePi, makeSandbox } from "./helper.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = join(HERE, "..");

test("审计解耦：package.json 不再依赖 pi-auto-core，扩展源码不再 import 它", () => {
	const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
	assert.equal(pkg.dependencies?.["pi-auto-core"], undefined, "dependencies 不应再有 pi-auto-core");
	const source = readFileSync(join(PKG_DIR, "extensions", "pi-bash-timeout.ts"), "utf8");
	assert.doesNotMatch(source, /pi-auto-core/, "扩展源码不该再引用 pi-auto-core");
	assert.match(source, /from\s+"pi-plugin-kit"/, "审计原语改从 pi-plugin-kit 引入");
});

test("审计解耦：事件仍落 <PI_AUTO_AGENT_STATE>/audit.log（下游消费者路径兼容）", async () => {
	const box = makeSandbox();
	try {
		const pi = createFakePi();
		registerExtension(pi);
		const ctx = createCtx({ sessionId: "sess-audit", cwd: box.cwd });
		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		const event = { type: "tool_call", toolName: "bash", toolCallId: "call_audit", input: { command: "echo hi", timeout: 999999 } };
		await pi.emit("tool_call", event, ctx);
		assert.equal(event.input.timeout, 21600);
		const lines = box.readAudit();
		const hit = lines.find((line) => line.kind === "bash-timeout-cap");
		assert.ok(hit, "应落 bash-timeout-cap 审计");
		assert.equal(hit.sessionId, "sess-audit");
		assert.equal(hit.cwd, box.cwd);
	} finally {
		box.cleanup();
	}
});
