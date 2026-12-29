import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ReadStateTable, decideReadGate, hashText, normalizeKey } from "../src/readstate.ts";

const now = Date.now();
const entry = { kind: "full" as const, mtimeMs: now, sizeBytes: 10, contentHash: hashText("abc"), atSeq: 1 };
const base = {
	displayPath: "a.txt",
	currentMtimeMs: now,
	currentContentHash: undefined as string | undefined,
	requireRead: true,
	checkStaleness: true,
};

describe("read-before-write and staleness gate", () => {
	it("blocks an unread existing file", () => {
		assert.equal(decideReadGate({ ...base, entry: undefined }).code, "not_read");
	});

	it("honours requireRead / checkStaleness / new files", () => {
		assert.equal(decideReadGate({ ...base, entry: undefined, requireRead: false }).action, "allow");
		assert.equal(decideReadGate({ ...base, entry: undefined, currentMtimeMs: undefined }).action, "allow");
		assert.equal(decideReadGate({ ...base, entry, currentMtimeMs: now + 1000, checkStaleness: false }).action, "allow");
	});

	it("blocks a stale write but allows a pure touch", () => {
		assert.equal(decideReadGate({ ...base, entry }).action, "allow");
		assert.equal(decideReadGate({ ...base, entry, currentMtimeMs: now + 1000 }).code, "modified_since_read");
		assert.equal(
			decideReadGate({ ...base, entry, currentMtimeMs: now + 1000, currentContentHash: entry.contentHash }).action,
			"allow",
		);
	});

	it("blocks a same-mtime rewrite when the known content hash differs", () => {
		assert.equal(decideReadGate({ ...base, entry, currentContentHash: hashText("changed") }).code, "modified_since_read");
	});

	it("blocks a timestamp-preserving rewrite (older mtime, different hash)", () => {
		const res = decideReadGate({
			...base,
			entry,
			currentMtimeMs: entry.mtimeMs - 1000,
			currentContentHash: hashText("changed"),
		});
		assert.equal(res.code, "modified_since_read");
	});

	it("keeps mtime-based trust when no hash is known (replay / ranged reads)", () => {
		const noHash = { ...entry, contentHash: undefined };
		assert.equal(decideReadGate({ ...base, entry: noHash, currentContentHash: hashText("changed") }).action, "allow");
		assert.equal(
			decideReadGate({ ...base, entry: noHash, currentMtimeMs: now + 1000, currentContentHash: hashText("changed") }).code,
			"modified_since_read",
		);
	});

	it("compares hashes for size-0 entries instead of trusting sizeBytes", () => {
		const empty = { kind: "full" as const, mtimeMs: now, sizeBytes: 0, contentHash: hashText(""), atSeq: 1 };
		assert.equal(decideReadGate({ ...base, entry: empty, currentContentHash: hashText("") }).action, "allow");
		assert.equal(decideReadGate({ ...base, entry: empty, currentContentHash: hashText("x") }).code, "modified_since_read");
	});

	it("normalises path keys per platform", () => {
		assert.equal(normalizeKey("/a/b", "linux"), "/a/b");
		assert.equal(normalizeKey("C:\\Foo\\a.ts", "win32"), "c:/foo/a.ts");
	});

	// 2026-12-06 审计 §2.5：只对 win32 小写化时，大小写不敏感 FS（APFS/NTFS）上 `Foo.ts` 读、`foo.ts`
	// 写会绕过 not_read。存在时用 realpath 归一，两条路径落在同一个键上。
	it("keys aliased paths to one entry through realpath", () => {
		const dir = mkdtempSync(join(tmpdir(), "write-guard-key-"));
		const real = join(dir, "real.txt");
		writeFileSync(real, "seed\n");
		const link = join(dir, "link.txt");
		symlinkSync(real, link);

		assert.equal(normalizeKey(link), normalizeKey(real));
		assert.equal(normalizeKey(join(dir, ".", "real.txt")), normalizeKey(real));

		// 阴性对照 1：不存在的路径没有可归一的真实名，退回原样（全平台一致，不能靠全局小写化「修好」）。
		assert.equal(normalizeKey(join(dir, "Missing.ts"), "linux"), join(dir, "Missing.ts"));
		assert.notEqual(normalizeKey(join(dir, "Missing.ts"), "linux"), normalizeKey(join(dir, "missing.ts"), "linux"));
		// 阴性对照 2：realpath 报告失败时也退回原样。
		assert.equal(normalizeKey("/p/x.ts", "linux", () => undefined), "/p/x.ts");
	});

	it("bounds the table and tracks read offsets", () => {
		const table = new ReadStateTable(2);
		table.set("a", { kind: "full", mtimeMs: now, sizeBytes: 1 });
		table.set("b", { kind: "full", mtimeMs: now, sizeBytes: 1 });
		table.set("c", { kind: "full", mtimeMs: now, sizeBytes: 1 });
		assert.equal(table.size, 2);
		assert.equal(table.get("a"), undefined);
		table.noteReadOffset("c", 2001);
		table.noteReadOffset("c", 10);
		assert.equal(table.readOffsetOf("c"), 2001);
	});

	it("bounds replaceAll by atSeq, keeping the newest entries even when input is unordered", () => {
		const table = new ReadStateTable(2);
		const mk = (atSeq: number) => ({ kind: "full" as const, mtimeMs: now, sizeBytes: 1, atSeq });
		table.replaceAll([
			["a", mk(1)],
			["c", mk(3)],
			["b", mk(2)],
		]);
		assert.equal(table.size, 2);
		assert.equal(table.get("a"), undefined);
		assert.equal(table.get("b")?.atSeq, 2);
		assert.equal(table.get("c")?.atSeq, 3);
	});

	it("bounds read offsets with the same capacity and keeps the most recently touched paths", () => {
		const table = new ReadStateTable(2);
		table.noteReadOffset("a", 100);
		table.noteReadOffset("b", 200);
		table.noteReadOffset("c", 300);
		assert.equal(table.readOffsetOf("a"), 0);
		assert.equal(table.readOffsetOf("b"), 200);
		assert.equal(table.readOffsetOf("c"), 300);

		// Re-noting b moves it to the end while preserving the max offset, so c (not b) is evicted next.
		table.noteReadOffset("b", 50);
		table.noteReadOffset("d", 400);
		assert.equal(table.readOffsetOf("b"), 200);
		assert.equal(table.readOffsetOf("c"), 0);
		assert.equal(table.readOffsetOf("d"), 400);
	});
});
