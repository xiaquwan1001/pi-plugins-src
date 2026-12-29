/**
 * Session read-state table and the read-before-write / staleness gate.
 *
 * The table answers two questions the truncation-shape check cannot:
 *   - has this file been read at all in this session (overwriting an unread file is how an agent
 *     clobbers something it never looked at, e.g. a stray path typo);
 *   - has it changed since that read (a stale read plus a full overwrite silently reverts someone
 *     else's edit — the user's, another tool's, or a previous turn's).
 *
 * Pure decision module: no pi imports. The only filesystem access is the injectable `realpathOf` used to
 * canonicalise path keys, so every rule stays unit-testable.
 */

import { realpathSync } from "node:fs";

import { sha256Hex } from "pi-plugin-kit";

export type ReadKind = "full" | "ranged" | "truncated";

export interface ReadEntry {
	kind: ReadKind;
	/** File mtime at the moment of the read/write, floored to whole milliseconds. */
	mtimeMs: number;
	sizeBytes: number;
	/** sha256 of the text content; absent for ranged/truncated reads and for edits. */
	contentHash?: string;
	/** Monotonic sequence at which this entry was recorded. */
	atSeq: number;
}

export type GateCode = "not_read" | "modified_since_read";

export interface GateInput {
	displayPath: string;
	/** Current file state; undefined when the target does not exist (a new file). */
	currentMtimeMs: number | undefined;
	/** sha256 of the current on-disk text, only computed when it can matter. */
	currentContentHash: string | undefined;
	entry: ReadEntry | undefined;
	requireRead: boolean;
	checkStaleness: boolean;
	/** Share of the existing content the new one keeps; only consulted when the file was never read. */
	keptRatio?: number;
	/** At or above this survival ratio an unread overwrite counts as self-evidencing. */
	keepRatio?: number;
}

export interface GateDecision {
	action: "allow" | "block";
	code?: GateCode;
	reason?: string;
}

export function hashText(text: string): string {
	return sha256Hex(text);
}

/**
 * Absolute path -> stable key: forward slashes, NFC, and the on-disk name when the path exists.
 *
 * `realpath` is what makes aliases agree: symlinks, `..`/`.` segments and — on case-insensitive
 * filesystems (APFS/NTFS) — `Foo.ts` vs `foo.ts` all have to land on one entry, otherwise a read via
 * one spelling and a write via the other slips past `not_read`. A path that does not exist cannot be
 * aliased, so it keeps its literal text; on win32 the key stays lowercased on top of that.
 */
export function normalizeKey(
	absolutePath: string,
	platform: string = process.platform,
	realpathOf: (path: string) => string | undefined = realpathOrUndefined,
): string {
	const forward = (realpathOf(absolutePath) ?? absolutePath).split("\\").join("/").normalize("NFC");
	return platform === "win32" ? forward.toLowerCase() : forward;
}

function realpathOrUndefined(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

export function notReadReason(displayPath: string, keptRatio?: number): string {
	return [
		`write blocked by write-guard: ${displayPath} was never read in this session and the new content keeps almost none of it` +
			(keptRatio === undefined ? "." : ` (${Math.round(keptRatio * 100)}% of its lines survive).`),
		"A full overwrite would erase content nobody has looked at. Pick one:",
		"  1. small change: use edit (oldText/newText) — it is not gated, and an unmatched oldText fails harmlessly;",
		"  2. intended rewrite: read the file first (offset/limit for a large file), then re-issue the write;",
		`  3. keep going anyway: a third identical attempt is released, so you cannot deadlock on this.`,
		"(write-guard: not_read)",
	].join("\n");
}

export function staleReason(displayPath: string): string {
	return [
		`write blocked by write-guard: ${displayPath} changed after you read it (by the user, another tool, or a previous turn), so writing your copy back would revert that change.`,
		"Read it again, then re-issue the write; a third identical attempt is released anyway.",
		"(write-guard: modified_since_read)",
	].join("\n");
}

/**
 * Read-before-write and staleness.
 *
 * | condition | outcome |
 * | --- | --- |
 * | target does not exist | allow (a new file cannot clobber anything) |
 * | never read, new content keeps `keepRatio` of the old lines | allow (self-evidencing) |
 * | never read | block `not_read` (unless `requireRead: false`) |
 * | both content hashes known and equal (plain touch, or same-mtime rewrite with same bytes) | allow |
 * | both content hashes known and different (includes same-ms and timestamp-preserving rewrites) | block `modified_since_read` |
 * | hash unknown, mtime moved forward | block `modified_since_read` |
 * | hash unknown, mtime equal or older (replay / ranged reads carry no hash) | allow |
 */
export function decideReadGate(input: GateInput): GateDecision {
	if (input.currentMtimeMs === undefined) return { action: "allow" };

	const { entry } = input;
	if (!entry) {
		if (!input.requireRead) return { action: "allow" };
		// Reproducing the existing lines proves the model saw them; blocking there would only cost a turn.
		if (input.keptRatio !== undefined && input.keptRatio >= (input.keepRatio ?? 0.5)) return { action: "allow" };
		return { action: "block", code: "not_read", reason: notReadReason(input.displayPath, input.keptRatio) };
	}
	if (!input.checkStaleness) return { action: "allow" };

	// Known hashes are authoritative and deliberately beat the mtime check: mtimes are floored to
	// whole milliseconds, and tools like `cp -p`/`touch -r` keep or restore an old timestamp, so
	// "same or older mtime" cannot prove the bytes are unchanged for a small file whose read hash we
	// still have. Only compare when *both* sides are known: replay entries and ranged/truncated reads
	// carry no hash, and a file over MAX_HASH_BYTES has no current hash — those keep the mtime rule.
	if (entry.contentHash !== undefined && input.currentContentHash !== undefined) {
		if (input.currentContentHash === entry.contentHash) return { action: "allow" };
		return { action: "block", code: "modified_since_read", reason: staleReason(input.displayPath) };
	}

	// Unknown hash: equal or older mtime means no evidence of a change, so keep the legacy allow.
	if (input.currentMtimeMs <= entry.mtimeMs) return { action: "allow" };
	return { action: "block", code: "modified_since_read", reason: staleReason(input.displayPath) };
}

/**
 * Read-state table with an LRU-ish bound so a long session cannot grow without limit.
 *
 * Both maps (entries and read offsets) share the same `maxEntries` bound. Eviction keeps the newest /
 * most relevant entry — highest `atSeq` for entries, most recently noted path for offsets — so a
 * resumed branch with hundreds of distinct files still remembers the ones the session touched last.
 */
export class ReadStateTable {
	private readonly entries = new Map<string, ReadEntry>();
	/** Highest offset the model asked for per path, for the truncation escape hatch. */
	private readonly readOffsets = new Map<string, number>();
	private seq = 0;
	private readonly maxEntries: number;

	// 不用参数属性：Node 的类型剥离（strip-only）不支持它，测试直接 `node --test` 跑 `.ts`。
	constructor(maxEntries = 512) {
		this.maxEntries = maxEntries;
	}

	nextSeq(): number {
		return ++this.seq;
	}

	get currentSeq(): number {
		return this.seq;
	}

	/** Bound used for both entries and read offsets; replay trims with the same capacity. */
	get capacity(): number {
		return this.maxEntries;
	}

	get(key: string): ReadEntry | undefined {
		return this.entries.get(key);
	}

	set(key: string, entry: Omit<ReadEntry, "atSeq">): void {
		this.entries.delete(key);
		this.entries.set(key, { ...entry, atSeq: this.nextSeq() });
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	delete(key: string): void {
		this.entries.delete(key);
	}

	replaceAll(entries: Iterable<[string, ReadEntry]>): void {
		this.entries.clear();
		for (const [key, entry] of entries) this.entries.set(key, entry);
		if (this.entries.size <= this.maxEntries) return;
		// Keep the highest atSeq entries (the latest recorded / most relevant); a stable sort keeps
		// insertion order for ties, matching `set`'s LRU-ish eviction.
		const ordered = [...this.entries.entries()].sort((a, b) => a[1].atSeq - b[1].atSeq);
		this.entries.clear();
		for (const [key, entry] of ordered.slice(ordered.length - this.maxEntries)) this.entries.set(key, entry);
	}

	get size(): number {
		return this.entries.size;
	}

	noteReadOffset(key: string, offset: number): void {
		// Delete+set moves the key to the end so eviction of the oldest read offset stays LRU-ish.
		const previous = this.readOffsets.get(key);
		this.readOffsets.delete(key);
		this.readOffsets.set(key, Math.max(previous ?? 0, offset));
		while (this.readOffsets.size > this.maxEntries) {
			const oldest = this.readOffsets.keys().next().value;
			if (oldest === undefined) break;
			this.readOffsets.delete(oldest);
		}
	}

	readOffsetOf(key: string): number {
		return this.readOffsets.get(key) ?? 0;
	}

	resetOffsets(): void {
		this.readOffsets.clear();
	}
}
