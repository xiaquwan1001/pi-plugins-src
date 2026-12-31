import assert from "node:assert/strict";
import test from "node:test";

import {
	catalogChecks,
	findEntry,
	installSpec,
	installable,
	loadCatalog,
	npmNameFromSource,
} from "../src/catalog.mjs";

const catalog = loadCatalog();

test("catalog is structurally valid and names this package as its entry", () => {
	assert.deepEqual(catalogChecks(catalog), []);
	assert.equal(catalog.entryPackage, "pi-plugins-ecosystem");
	const entry = findEntry(catalog, "pi-plugins-ecosystem");
	assert.equal(entry?.kind, "entry");
});

test("catalog lists the dependency-only packages as libs and never as install targets", () => {
	const libs = catalog.packages.filter((p) => p.kind === "lib").map((p) => p.npm);
	assert.deepEqual(libs.sort(), ["pi-auto-core", "pi-bash-guard", "pi-notify-core", "pi-plugin-kit", "pi-presence-contract", "pi-session-inject", "pi-session-jsonl"]);
	for (const p of installable(catalog)) {
		assert.notEqual(p.kind, "lib", `${p.npm} must not be an install target`);
	}
});

test("every installable package is either core or optional and has a unique npm name", () => {
	const names = new Set();
	for (const p of catalog.packages) {
		assert.ok(!names.has(p.npm), `duplicate npm name ${p.npm}`);
		names.add(p.npm);
		if (p.kind === "lib") continue;
		if (p.kind === "entry" || p.tier === "retired") continue;
		assert.ok(["core", "optional"].includes(p.tier), `${p.npm} tier ${p.tier}`);
		assert.equal("version" in p, false, `${p.npm} must not record a version`);
	}
});

test("retired entries stay discoverable but never become install targets", () => {
	for (const name of ["pi-reload-queue", "pi-sudo-gate"]) {
		const retired = findEntry(catalog, name);
		assert.equal(retired.tier, "retired");
		assert.ok(!installable(catalog).includes(retired));
		assert.throws(() => installSpec(retired), /retired/);
	}
	assert.ok(findEntry(catalog, "pi-auto-unattended").loadsAs.includes("skill"));
	assert.deepEqual(installable(catalog, ["retired"]), []);
});

test("catalogChecks rejects bad shapes instead of passing them", () => {
	const bad = structuredClone(catalog);
	bad.packages[0].kind = "bundle";
	bad.packages[1].npm = bad.packages[0].npm;
	bad.packages[2].requires = ["does-not-exist", "pi-reload-queue"];
	bad.packages[2].conflictsWith = [bad.packages[2].npm];
	bad.packages[3].version = "1.2.3";
	const problems = catalogChecks(bad).join("\n");
	assert.match(problems, /kind must be one of/);
	assert.match(problems, /npm duplicated/);
	assert.match(problems, /unknown package/);
	assert.match(problems, /retired package/);
	assert.match(problems, /conflictsWith/);
	assert.match(problems, /version must not be recorded/);
});

test("findEntry resolves npm names, directory names and unique fragments", () => {
	assert.equal(findEntry(catalog, "pi-undo-stack")?.dir, "pi-undo");
	assert.equal(findEntry(catalog, "pi-undo")?.npm, "pi-undo-stack");
	assert.equal(findEntry(catalog, "context-meter")?.npm, "pi-context-readout");
	assert.equal(findEntry(catalog, "mailbox")?.npm, "pi-mailbox");
	assert.equal(findEntry(catalog, "no-such-package"), null);
});

test("installSpec does not pin a version; npmNameFromSource handles scopes and pins", () => {
	assert.equal(installSpec(findEntry(catalog, "pi-mailbox")), "npm:pi-mailbox");
	assert.equal(npmNameFromSource("npm:pi-mailbox@0.12.7"), "pi-mailbox");
	assert.equal(npmNameFromSource("npm:pi-mailbox"), "pi-mailbox");
	assert.equal(npmNameFromSource("npm:@scope/pkg@1.2.3"), "@scope/pkg");
	assert.equal(npmNameFromSource("/home/x/local-pkg"), null);
	assert.equal(npmNameFromSource("git:github.com/x/y@v1"), null);
});
