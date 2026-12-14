import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ReadStateTable, hashText, normalizeKey } from "../src/readstate.ts";
import { replayReadState } from "../src/replay.ts";

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const readCall = (id: string, args: Record<string, unknown>) => ({
	type: "message",
	timestamp: at(0),
	message: { role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: args }] },
});
const toolResult = (id: string, extra: Record<string, unknown> = {}) => ({
	type: "message",
	timestamp: at(1),
	message: { role: "toolResult", toolCallId: id, ...extra },
});

describe("replay from the session branch", () => {
	it("restores read kind, offsets and write hashes", () => {
		const table = new ReadStateTable();
		replayReadState(
			table,
			[
				readCall("c1", { path: "a.txt" }),
				toolResult("c1", { toolName: "read", details: { truncation: { truncated: true } } }),
				readCall("c2", { path: "b.txt", offset: 2001 }),
				toolResult("c2", { toolName: "read" }),
				readCall("c4", { path: "e.txt", offset: 5 }),
				toolResult("c4", { toolName: "read", details: { truncation: { truncated: false } } }),
				{
					type: "message",
					timestamp: at(2),
					message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "write", arguments: { path: "c.txt", content: "hello\n" } }] },
				},
				toolResult("c3", { toolName: "write", isError: false }),
			],
			{ cwd: "/w", platform: "linux" },
		);
		assert.equal(table.get(normalizeKey("/w/a.txt", "linux"))?.kind, "truncated");
		// No `details` in the tool result: the kind falls back to the conservative "truncated".
		assert.equal(table.get(normalizeKey("/w/b.txt", "linux"))?.kind, "truncated");
		// The host reported an untruncated slice: still only part of the file, so "ranged".
		assert.equal(table.get(normalizeKey("/w/e.txt", "linux"))?.kind, "ranged");
		assert.equal(table.get(normalizeKey("/w/c.txt", "linux"))?.contentHash, hashText("hello\n"));
		assert.equal(table.readOffsetOf(normalizeKey("/w/b.txt", "linux")), 2001);
	});

	it("skips failed calls and keeps the last entry per path", () => {
		const table = new ReadStateTable();
		replayReadState(
			table,
			[
				readCall("c1", { path: "d.txt", offset: 5 }),
				toolResult("c1", { toolName: "read", isError: true }),
				readCall("c2", { path: "d.txt" }),
				toolResult("c2", { toolName: "read" }),
			],
			{ cwd: "/w", platform: "linux" },
		);
		assert.equal(table.get(normalizeKey("/w/d.txt", "linux"))?.kind, "truncated");
	});

	it("does not record an image read as a truncated read", () => {
		const table = new ReadStateTable();
		replayReadState(
			table,
			[
				readCall("c1", { path: "shot.png" }),
				toolResult("c1", {
					toolName: "read",
					content: [
						{ type: "text", text: "Read image file [image/png]" },
						{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
					],
				}),
			],
			{ cwd: "/w", platform: "linux" },
		);
		assert.equal(table.get(normalizeKey("/w/shot.png", "linux")), undefined);
	});
});
