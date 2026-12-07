import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeShrink, buildTruncationReason } from "../src/shape.ts";

const longFile = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join("\n");
const truncated = longFile.split("\n").slice(0, 2000).join("\n");

describe("truncation write-back shape", () => {
	it("detects an exact prefix", () => {
		assert.equal(analyzeShrink(longFile, truncated).kind, "prefix");
	});

	it("detects an edit inside a truncated view", () => {
		const lines = truncated.split("\n");
		lines[10] = "edited";
		assert.equal(analyzeShrink(longFile, lines.join("\n")).kind, "aligned");
	});

	it("does not flag legitimate content", () => {
		assert.equal(analyzeShrink(longFile, `${longFile}\nnew tail`).kind, "none");
		assert.equal(analyzeShrink(longFile, longFile.replace("line 5", "LINE 5")).kind, "none");
		const condensed = Array.from({ length: 1800 }, (_, i) => `rewritten ${i + 1}`).join("\n");
		assert.equal(analyzeShrink(longFile, condensed).kind, "none");
	});

	it("explains the recovery paths in the block reason", () => {
		const analysis = analyzeShrink(longFile, truncated);
		const reason = buildTruncationReason("big.txt", analysis);
		assert.match(reason, /500 line\(s\) short/);
		assert.match(reason, /offset=2001/);
		assert.equal(reason.trimEnd().endsWith("(write-guard: truncated_write)"), true);
	});
});
