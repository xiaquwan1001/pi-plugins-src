/**
 * The read-kind rule itself: `details` is `unknown` in the extension contract, so anything short of an
 * explicit `truncation.truncated: false` must not be read as "the model saw the whole file".
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readKindOf, truncationReported } from "../src/readkind.ts";

describe("readKindOf", () => {
	it("reports the host's truncation verdict when there is one", () => {
		assert.equal(readKindOf({}, { truncation: { truncated: true } }), "truncated");
		assert.equal(readKindOf({}, { truncation: { truncated: false } }), "full");
	});

	it("calls an untruncated slice ranged, not full", () => {
		assert.equal(readKindOf({ offset: 10 }, { truncation: { truncated: false } }), "ranged");
		assert.equal(readKindOf({ limit: 20 }, { truncation: { truncated: false } }), "ranged");
	});

	it("pinned: truncated === false with offset/limit is ranged, not full", () => {
		assert.equal(readKindOf({ offset: 10 }, { truncation: { truncated: false } }), "ranged");
	});

	it("pinned: an empty details object is truncated (contract-check C13)", () => {
		assert.equal(readKindOf({}, {}), "truncated");
	});

	it("falls back to truncated whenever the field is missing or unusable", () => {
		assert.equal(readKindOf({}, undefined), "truncated");
		assert.equal(readKindOf({}, {}), "truncated");
		assert.equal(readKindOf({}, { truncation: {} }), "truncated");
		assert.equal(readKindOf({}, { truncation: { truncated: "false" } }), "truncated");
		assert.equal(readKindOf({}, "full"), "truncated");
		// A ranged read with no details is the same unknown, not a licence to overwrite.
		assert.equal(readKindOf({ offset: 10 }, undefined), "truncated");
		assert.equal(readKindOf({ offset: 10, limit: 5 }, {}), "truncated");
	});
});

describe("truncationReported", () => {
	it("is true only when truncated is an actual boolean", () => {
		assert.equal(truncationReported({ truncation: { truncated: false } }), true);
		assert.equal(truncationReported({ truncation: { truncated: true } }), true);
		assert.equal(truncationReported({ truncation: { truncated: 0 } }), false);
		assert.equal(truncationReported({ truncation: null }), false);
		assert.equal(truncationReported(undefined), false);
	});
});
