// Q8 拒收清 keepAlive 的写口收窄：直写 `session-<pid>.json` 只许在 pi-auto 未装（getAutoControl() === undefined）时回落。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { clearAutoControl, offerAutoControl } from "pi-auto-core/ports";
import { clearKeepAliveOnRefusal } from "../src/provider-submit.ts";

const ctx = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "sid-1" } };

/** 造一份 keepAlive:true 的共享状态文件，并把 pi-auto 状态根指到临时目录。 */
function seedState() {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-handoff-keepalive-"));
	const prevState = process.env.PI_AUTO_AGENT_STATE;
	process.env.PI_AUTO_AGENT_STATE = root;
	const file = path.join(root, `session-${process.pid}.json`);
	writeFileSync(
		file,
		JSON.stringify({ pid: process.pid, cwd: "/tmp/work", sessionId: "sid-1", keepAlive: true, phase: "idle", updatedAt: new Date().toISOString() }),
	);
	const cleanup = () => {
		clearAutoControl();
		if (prevState === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = prevState;
		rmSync(root, { recursive: true, force: true });
	};
	return { file, cleanup };
}

test("getAutoControl 缺失（pi-auto 未装）→ 回落直写共享状态文件清 keepAlive", () => {
	const { file, cleanup } = seedState();
	clearAutoControl();
	try {
		assert.equal(clearKeepAliveOnRefusal(ctx, "handoff-refused:no-auto"), true);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).keepAlive, false, "未装 pi-auto 时回落到共享状态写口");
	} finally {
		cleanup();
	}
});

test("getAutoControl 在场但返回 false → 走控制面失败，不直写 session-<pid>.json", () => {
	const { file, cleanup } = seedState();
	const seen = [];
	offerAutoControl({
		clearKeepAlive: (callCtx, note) => {
			seen.push([callCtx, note]);
			return false;
		},
	});
	try {
		assert.equal(clearKeepAliveOnRefusal(ctx, "handoff-refused:control-false"), false);
		assert.deepEqual(seen, [[ctx, "handoff-refused:control-false"]], "控制面在场就必须问它");
		assert.equal(JSON.parse(readFileSync(file, "utf8")).keepAlive, true, "控制面失败不得绕过它直写状态文件");
	} finally {
		cleanup();
	}
});
