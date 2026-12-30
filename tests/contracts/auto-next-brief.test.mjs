// Real Auto marker → repository taskboard CLI → Handoff closing section. No live session or Git facts.
import assert from "node:assert/strict";
import test from "node:test";

import { closingSection } from "../../pi-agent-handoff/src/brief-compose.ts";
import { listNextMarkers, writeNextMarker } from "../../pi-auto-unified/pi-auto/src/units/session/marker.ts";
import { createHost } from "../../pi-auto-unified/pi-auto/test/helpers.mjs";
import { cli, tempBoard, writeFakeMailbox } from "../../pi-taskboard/test/helpers.mjs";

function isolatedBoard(t) {
	const { dir, cwd, env, cleanup } = tempBoard("auto-next-brief-");
	const previous = process.env;
	t.after(() => {
		process.env = previous;
		cleanup();
	});
	process.env = {
		PATH: previous.PATH,
		HOME: dir,
		PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR,
		PI_TASKBOARD_STATE: env.PI_TASKBOARD_STATE,
	};
	return cwd;
}

test("auto_switch off + next → taskboard brief → closingSection keeps checkpoint evidence, unverified first", async (t) => {
	const cwd = isolatedBoard(t);
	const sessionId = "marker-session";
	const h = createHost({ cwd, sessionId, dir: process.env.PI_CODING_AGENT_DIR });
	const sender = writeFakeMailbox({ dir: h.dir, env: process.env });
	process.env.PI_AUTO_WECHAT_CLI = sender.bin;
	const input = {
		next: "continue-next-batch",
		todo: "PLAN.md#verify",
		human: "fixture approval required",
		taskId: "t-42",
		checkpoints: [
			{ id: "c1", title: "build", status: "done", commit: "abc123", verifiedBy: "ci", at: "2026-12-30T00:00:00Z" },
			{ id: "c2", title: "verify", status: "unverified", evidence: "sample-evidence" },
		],
	};
	try {
		await h.boot({ reason: "startup" });
		await h.callTool("auto_switch", { action: "off", ...input });
	} finally {
		await h.shutdown("quit");
	}
	assert.deepEqual(sender.calls(), []);
	const [disk] = listNextMarkers();
	assert.equal(disk.taskId, input.taskId);
	assert.deepEqual(disk.checkpoints, input.checkpoints);

	let board;
	const section = closingSection(cwd, (file, args) => {
		if (file !== "taskboard") return "";
		board = cli(process.env, args, { cwd });
		return board.stdout;
	});
	assert.equal(board?.code, 0, board?.stderr);
	assert.equal(board.json?.ok, true);
	assert.equal(section.split(input.next).length - 1, 1);
	assert.match(section, /sample-evidence/);
	assert.ok(section.indexOf("sample-evidence") < section.indexOf("abc123"));
	assert.deepEqual(board.json.nextMarker, { ...input, at: disk.at, sessionId });
});

test("direct marker writer → taskboard brief preserves attempt, stage and explicitly empty checkpoints", (t) => {
	const cwd = isolatedBoard(t);
	const input = { next: "next-round", attempt: 2, stage: "verify", checkpoints: [] };
	const disk = writeNextMarker({ cwd, ...input });
	assert.ok(disk);
	const board = cli(process.env, ["brief", "--cwd", cwd, "--json"], { cwd });
	assert.equal(board.code, 0, board.stderr);
	assert.equal(board.json?.ok, true);
	assert.deepEqual(board.json.nextMarker, { ...input, todo: "", human: "", at: disk.at, sessionId: disk.sessionId });
});
