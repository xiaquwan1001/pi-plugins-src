import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { globToRegExp, matchesAnyGlob } from "../src/glob.ts";

describe("glob matcher", () => {
	// The community implementation this was compared against uses node:path.matchesGlob, whose `**`
	// refuses to cross dot-prefixed segments, so `**/generated/**` silently fails under `~/.cache`.
	it("lets ** cross dot directories", () => {
		assert.equal(matchesAnyGlob("/home/u/.cache/x/generated/a.ts", ["**/generated/**"]), true);
		assert.equal(matchesAnyGlob("/home/u/.config/x/vendor/b.js", ["**/vendor/**"]), true);
	});

	it("anchors relative patterns anywhere in the tree", () => {
		assert.equal(matchesAnyGlob("/repo/generated/a.ts", ["generated/**"]), true);
		assert.equal(matchesAnyGlob("/repo/a.lock", ["*.lock"]), true);
		assert.equal(matchesAnyGlob("/repo/src/a.ts", ["generated/**"]), false);
	});

	it("keeps absolute patterns absolute", () => {
		assert.equal(matchesAnyGlob("/repo/generated/a.ts", ["/tmp/**"]), false);
		assert.equal(matchesAnyGlob("/tmp/x/a.ts", ["/tmp/**"]), true);
	});

	it("compiles the documented syntax", () => {
		assert.equal(globToRegExp("**/a/**").test("/x/a/y/z"), true);
		assert.equal(globToRegExp("**/a").test("/a"), true);
		assert.equal(globToRegExp("a/?/c").test("/a/b/c"), true);
		assert.equal(globToRegExp("a/*/c").test("/a/b/d/c"), false);
	});

	it("ignores blank and malformed patterns", () => {
		assert.equal(matchesAnyGlob("/a/b", ["", "   "]), false);
	});
});
