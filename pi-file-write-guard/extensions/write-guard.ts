/**
 * write-guard — read-before-write, staleness and truncation-write-back protection for the built-in
 * `write` / `edit` tools (including calls nested inside codemode scripts, which fire the same
 * `tool_call` / `tool_result` events).
 *
 * Three independent gates, cheapest first:
 *   1. `truncated_write` (shape-based, no session state): the new content is still line-aligned with
 *      the file it overwrites, only shorter — the signature of writing back a truncated read.
 *   2. `not_read`: overwriting an existing file that was never read in this session *and* whose
 *      content the new bytes do not reproduce (a high survival ratio is self-evidencing and passes).
 *   3. `modified_since_read`: the file moved on after the read, so the model's copy is stale.
 *
 * Gates 2 and 3 default to `write` only (`readGateTools`): pi's built-in `edit` re-reads the file and
 * requires a unique oldText match, so gating it costs a turn and protects nothing. Each gate has its
 * own severity (`codes`), so one rule can be downgraded without disarming the others.
 *
 * Every gate has a bounded escape (see README) so a model can never deadlock on the guard, while a
 * blind identical retry does not pass.
 *
 * Uninstall: delete this directory, then `/reload`.
 */

import { appendFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	WriteGuardConfigCache,
	DEPRECATED_CONFIG_KEYS,
	deprecatedConfigKeysIn,
	readRawConfig,
	type CodeMode,
	type GateCodeName,
	type GuardConfig,
} from "../src/config.ts";
import { matchesAnyGlob } from "../src/glob.ts";
import { isImageRead, readKindOf, truncationReported } from "../src/readkind.ts";
import {
	ReadStateTable,
	decideReadGate,
	hashText,
	normalizeKey,
	type ReadKind,
} from "../src/readstate.ts";
import { replayReadState, type SessionEntryLike } from "../src/replay.ts";
import { analyzeShrink, analyzeSurvival, buildTruncationReason } from "../src/shape.ts";
import { evaluateBashFace, type BashMutationKind } from "pi-bash-guard";

/** Do not pull multi-megabyte binaries/logs into the guard. */
const MAX_INSPECT_BYTES = 32 * 1024 * 1024;
/** Re-hash after a read only for files this small (the hash is only a touch-escape). */
const MAX_HASH_BYTES = 1024 * 1024;

/**
 * Diagnostics must never write to stderr by default: pi's TUI does not capture console/stderr, so a bare
 * write lands raw on top of the Working status row / input area (measured 2026-12-05). Trace goes to a
 * file instead (`PI_WRITE_GUARD_LOG`), or to stderr only under `PI_WRITE_GUARD_DEBUG=1` with no log file.
 * Anything the user should actually read goes through `ctx.ui.notify` (pi renders it in the chat stream).
 */
const DEBUG = process.env.PI_WRITE_GUARD_DEBUG === "1";
const LOG_FILE = process.env.PI_WRITE_GUARD_LOG ?? "";

function diag(message: string): void {
	if (LOG_FILE) {
		try {
			appendFileSync(LOG_FILE, `${new Date().toISOString()} pid=${process.pid} ${message}\n`);
		} catch {
			/* the log is not a critical path */
		}
		return;
	}
	if (DEBUG) console.error(`[write-guard] ${message}`);
}

function absolutePathOf(path: string, cwd: string): string {
	return isAbsolute(path) ? path : resolve(cwd, path);
}

function displayPathOf(absolutePath: string, cwd: string): string {
	const shown = relative(cwd, absolutePath);
	return shown.startsWith("..") ? absolutePath : shown;
}

/**
 * Shared escape/loop-breaker: under `block` the third identical attempt is released; under
 * `warn_after_block` the first is blocked and later ones are released with a warning (callers may
 * pass an additional "the model has already looked at what it is overwriting" signal).
 */
function codeModeOf(code: GateCodeName, cfg: GuardConfig): CodeMode {
	if (cfg.mode === "warn") return "warn";
	return cfg.codes[code] ?? "block";
}

/** 1-line model-visible warning note: `[write-guard warn: <code>] <summary> — ...`. */
function warnNoteOf(codeLabel: string, reason: string): string {
	const first = (reason.split("\n")[0] ?? "").trim();
	const summary = first.replace(/^write blocked by write-guard: /, "").replace(/^write-guard: /, "");
	return `[write-guard warn: ${codeLabel}] ${summary} — allowed this time; prefer edit/write for a reviewable diff.`;
}

export default function (pi: ExtensionAPI) {
	// Everything session-scoped lives inside this factory call: one mounted host gets its own read table,
	// attempt counters, pending warnings, config cache and once-per-process notices, so two hosts in one
	// process (a second pi instance, tests mounting the extension twice) can never share or leak state.
	const table = new ReadStateTable();
	/** `code|key|contentHash` -> attempts blocked so far, so the third identical attempt is released (under `warn_after_block` the second attempt is released with a warning instead). */
	const attempts = new Map<string, number>();
	/**
	 * toolCallId -> 1-line `[write-guard warn: ...]` note registered in `tool_call` and appended to the
	 * tool result's `content` in `tool_result` (the only model-visible channel; `tool_call` can only block).
	 */
	const pendingWarns = new Map<string, string>();
	/** Config is cached per mounted host but re-read when either config file's mtime moves (at most 1/s). */
	const configCache = new WriteGuardConfigCache();
	/** One debug line per mounted host when the host stops reporting `details.truncation` (see src/readkind.ts). */
	let warnedMissingTruncation = false;
	/** One notice per mounted host about the legacy config keys (0.3.4; kept as compatibility aliases). */
	let warnedDeprecatedConfig = false;

	function configOf(ctx: ExtensionContext | undefined): GuardConfig {
		return configCache.get(ctx?.cwd ?? process.cwd());
	}

	function attemptCount(id: string): number {
		return attempts.get(id) ?? 0;
	}

	function countAttempt(id: string): void {
		attempts.set(id, attemptCount(id) + 1);
		if (attempts.size > 500) {
			const oldest = attempts.keys().next().value;
			if (oldest !== undefined) attempts.delete(oldest);
		}
	}

	function clearAttempt(id: string): void {
		attempts.delete(id);
	}

	function rememberWarn(toolCallId: string | undefined, note: string): void {
		if (typeof toolCallId !== "string" || toolCallId.length === 0) return;
		pendingWarns.set(toolCallId, note);
		if (pendingWarns.size > 500) {
			const oldest = pendingWarns.keys().next().value;
			if (oldest !== undefined) pendingWarns.delete(oldest);
		}
	}

	function releaseOrBlock(options: {
		id: string;
		code: GateCodeName;
		reason: string;
		informed: boolean;
		ctx: ExtensionContext | undefined;
		/** Explicit mode (bash face resolves per kind + env); omitted = look up from config. */
		mode?: CodeMode;
		/** Code label used in the warn note (bash face appends the matched kind). */
		warnCode?: string;
		/** The tool call this verdict belongs to; the warn note is attached on its `tool_result`. */
		toolCallId?: string;
	}): { block: true; reason: string } | undefined {
		const cfg = configOf(options.ctx);
		const mode = options.mode ?? codeModeOf(options.code, cfg);
		if (mode === "off") return undefined;

		// `informed` only unlocks the block escape (and `warn_after_block` still warns/blocks per its own
		// ladder; releasing silently for every mode would bypass the warning).
		const previous = attemptCount(options.id);
		if (mode === "block" && (options.informed || previous >= 2)) {
			clearAttempt(options.id);
			diag(`released ${options.code} after ${previous} block(s) (informed=${options.informed})`);
			return undefined;
		}

		const warn = (kind: "warn-only" | "warned"): undefined => {
			const note = warnNoteOf(options.warnCode ?? options.code, options.reason);
			rememberWarn(options.toolCallId, note);
			try {
				options.ctx?.ui.notify(`write-guard（warn）：${options.reason.split("\n")[0]}`, "warning");
			} catch {
				/* notify 不是关键路径 */
			}
			diag(`${kind} ${options.warnCode ?? options.code}: ${options.reason.split("\n")[0]}`);
			return undefined;
		};

		// `warn`: allow right away, warn the model + user.
		if (mode === "warn") return warn("warn-only");
		// `warn_after_block`: first identical attempt blocks (below), later ones only warn.
		if (mode === "warn_after_block" && previous >= 1) return warn("warned");

		countAttempt(options.id);
		diag(`blocked ${options.code}`);
		return { block: true, reason: options.reason };
	}

	/**
	 * `mode` / `requireRead` / `checkStaleness` still work but are legacy since 0.3.4. Tell the user once, with
	 * the key that replaces each one, and change nothing about the behaviour. No UI (print mode, headless)
	 * means silence: this is advice, not a gate.
	 */
	function warnDeprecatedConfig(ctx: ExtensionContext | undefined): void {
		if (warnedDeprecatedConfig) return;
		let keys: (keyof typeof DEPRECATED_CONFIG_KEYS)[] = [];
		try {
			keys = deprecatedConfigKeysIn(readRawConfig(ctx?.cwd ?? process.cwd()));
		} catch {
			return;
		}
		// 没用到 legacy 键就不消耗这一次机会：配置随时可能被改回来，那时再提示才算「读到」。
		if (!keys.length) return;
		warnedDeprecatedConfig = true;
		diag(`deprecated config keys: ${keys.join(", ")}`);
		const detail = keys.map((key) => `\`${key}\` → \`${DEPRECATED_CONFIG_KEYS[key]}\``).join("；");
		try {
			ctx?.ui?.notify(`write-guard：配置里的 ${detail} 自 0.3.4 起是 deprecated 的兼容键（仍然生效；兼容保留，移除按破坏性版本公告）。`, "info");
		} catch {
			/* 没 UI 就只留 diag 一行 */
		}
	}

	function rebuild(ctx: ExtensionContext): void {
		// Session start / tree / compaction re-read the config instead of waiting for the mtime window.
		configCache.invalidate();
		warnDeprecatedConfig(ctx);
		table.resetOffsets();
		table.replaceAll([]);
		// Attempt counters and pending warn notes belong to the session that produced them; a resumed or
		// forked branch must not inherit "already warned / already blocked twice" from an earlier session.
		attempts.clear();
		pendingWarns.clear();
		try {
			// The host's entry type is wider than the replay needs; `SessionEntryLike` states only what is read.
			const branch: readonly SessionEntryLike[] = ctx.sessionManager.getBranch();
			replayReadState(table, branch, { cwd: ctx.sessionManager.getCwd() || ctx.cwd });
		} catch (error) {
			// A session whose entries cannot be read must not break writing; start with an empty table.
			diag(`replay failed: ${(error as Error).message}`);
		}
	}

	diag("loaded");

	pi.on("session_start", async (_event, ctx) => rebuild(ctx));
	pi.on("session_tree", async (_event, ctx) => rebuild(ctx));
	pi.on("session_compact", async (_event, ctx) => rebuild(ctx));

	pi.on("tool_call", async (event, ctx) => {
		// 0. bash 变异面（可选面，判据在 L1 库 `pi-bash-guard`）：守门之外唯一还能写同样字节的路径。
		//    档位 = env `PI_WRITE_GUARD_BASH` > `codes.bash_mutation`；`off` 时连检测都不跑。
		if (event.toolName === "bash") {
			const verdict = evaluateBashFace({
				command: (event.input as { command?: unknown } | undefined)?.command,
				config: configOf(ctx),
				cwd: ctx?.cwd ?? process.cwd(),
			});
			if (verdict) {
				const blocked = releaseOrBlock({
					id: `bash_mutation|${hashText(String((event.input as { command?: unknown } | undefined)?.command ?? ""))}`,
					code: "bash_mutation",
					reason: verdict.reason,
					informed: false,
					ctx,
					mode: verdict.mode,
					warnCode: `bash_mutation:${verdict.mutation.kind satisfies BashMutationKind}`,
					toolCallId: event.toolCallId,
				});
				if (blocked) return blocked;
			}
		}

		const isWrite = event.toolName === "write";
		if (!isWrite && event.toolName !== "edit") return;
		const input = event.input as { path?: unknown; content?: unknown };
		if (typeof input?.path !== "string") return;

		const cfg = configOf(ctx);
		if (!cfg.enabled) return;
		// `edit` is out by default: pi's edit re-reads the file and demands a unique oldText match, so
		// a successful edit already proves the model saw the content, and a stale copy fails harmlessly.
		const readGatesApply = isWrite || cfg.readGateTools.includes(event.toolName);
		if (!readGatesApply) return;

		const cwd = ctx?.cwd ?? process.cwd();
		const absolutePath = absolutePathOf(input.path, cwd);
		const displayPath = displayPathOf(absolutePath, cwd);
		if (matchesAnyGlob(absolutePath, cfg.exempt)) return;

		let info;
		try {
			info = await stat(absolutePath);
		} catch {
			return; // a new file cannot clobber anything
		}
		if (!info.isFile() || info.size > MAX_INSPECT_BYTES) return;
		let existing: string;
		try {
			existing = await readFile(absolutePath, "utf-8");
		} catch {
			return;
		}
		if (existing.includes("\u0000")) return; // binary-ish, not our failure mode

		const key = normalizeKey(absolutePath);
		const currentMtimeMs = Math.floor(info.mtimeMs);
		const entry = table.get(key);

		// 1. Truncation write-back: shape-based, needs no session state, so it also works after
		//    resume/compaction where read records may be gone.
		if (isWrite && typeof input.content === "string" && codeModeOf("truncated_write", cfg) !== "off") {
			const shape = analyzeShrink(existing, input.content);
			if (shape.kind !== "none") {
				const blocked = releaseOrBlock({
					id: `truncated_write|${key}|${hashText(input.content)}`,
					code: "truncated_write",
					reason: buildTruncationReason(displayPath, shape),
					// A positional read that starts at or past the last kept line means the model has
					// already seen the region it is about to drop.
					informed: table.readOffsetOf(key) >= shape.nextLines,
					ctx,
					toolCallId: event.toolCallId,
				});
				if (blocked) return blocked;
			}
		}

		// 2 + 3. Read-before-write and staleness. Both read gates follow `readGateTools`: listing `edit`
		// there (the README's strict mode) must arm `not_read` too, not only staleness.
		const notReadOn = cfg.requireRead && readGatesApply && codeModeOf("not_read", cfg) !== "off";
		const staleOn = cfg.checkStaleness && readGatesApply && codeModeOf("modified_since_read", cfg) !== "off";
		if (notReadOn || staleOn) {
			let currentContentHash: string | undefined;
			// Hash whenever the entry has a known hash (not only on mtime advancement): mtimes are floored
			// to whole ms and can be preserved/restored, so a same-ms or `cp -p` rewrite must still be
			// caught by comparing bytes. Replay entries and ranged/truncated reads carry no contentHash,
			// and a size-0 read of an empty file still has hashText("") — keying on the hash (not
			// sizeBytes, which replay leaves at 0) keeps both cases correct.
			if (staleOn && entry?.contentHash !== undefined && info.size <= MAX_HASH_BYTES) {
				currentContentHash = hashText(existing);
			}
			// Self-evidencing: how much of the file the model is clearly reproducing rather than erasing.
			const keptRatio =
				!entry && notReadOn && typeof input.content === "string" ? analyzeSurvival(existing, input.content).keptRatio : undefined;
			const gate = decideReadGate({
				displayPath,
				currentMtimeMs,
				currentContentHash,
				entry,
				requireRead: notReadOn,
				checkStaleness: staleOn,
				keptRatio,
				keepRatio: cfg.keepRatio,
			});
			if (gate.action === "block" && gate.code && gate.reason) {
				const payload = typeof input.content === "string" ? input.content : JSON.stringify(event.input);
				const blocked = releaseOrBlock({
					id: `${gate.code}|${key}|${hashText(payload)}`,
					code: gate.code,
					reason: gate.reason,
					informed: false,
					ctx,
					toolCallId: event.toolCallId,
				});
				if (blocked) return blocked;
			}
		}
	});

	// Record what the model has actually seen / written, so the gates above stay honest.
	pi.on("tool_result", async (event, ctx) => {
		// Model-visible warnings are appended BEFORE the `isError` early return: a tool that itself
		// failed still has to carry the note. Only `content` changes; `details` / `structuredContent`
		// are passed back untouched (replacing `content` alone would drop them).
		const warnNote = typeof event.toolCallId === "string" ? pendingWarns.get(event.toolCallId) : undefined;
		const warnResult = warnNote
			? (() => {
					pendingWarns.delete(event.toolCallId);
					const content = Array.isArray(event.content)
						? [...event.content, { type: "text" as const, text: warnNote }]
						: [{ type: "text" as const, text: warnNote }];
					diag(`warn note delivered on tool_result toolCallId=${event.toolCallId}`);
					return { content, details: event.details, structuredContent: event.structuredContent };
				})()
			: undefined;

		if (event.isError) return warnResult;
		const cfg = configOf(ctx);
		if (!cfg.enabled) return warnResult;
		const input = event.input as { path?: unknown; content?: unknown; offset?: unknown };
		if (typeof input?.path !== "string") return warnResult;
		const name = event.toolName;
		if (name !== "read" && name !== "write" && name !== "edit") return warnResult;

		const cwd = ctx?.cwd ?? process.cwd();
		const absolutePath = absolutePathOf(input.path, cwd);
		const key = normalizeKey(absolutePath);
		const details = event.details;

		// An image read shows the model no text, so there is no truncation to report and nothing to gate:
		// recording it as "truncated" only prints the missing-details notice for a read that has no text.
		if (name === "read" && isImageRead(event.content, details)) return warnResult;

		if (name === "read" && typeof input.offset === "number" && input.offset >= 2) {
			table.noteReadOffset(key, input.offset);
		}

		let info;
		try {
			info = await stat(absolutePath);
		} catch {
			return warnResult;
		}
		if (!info.isFile()) return warnResult;

		let kind: ReadKind = "full";
		if (name === "read") {
			kind = readKindOf(input as Record<string, unknown>, details);
			if (!truncationReported(details) && !warnedMissingTruncation) {
				warnedMissingTruncation = true;
				const note =
					"write-guard：这次 read 的结果没带截断信息，按「截断」处理（fail-closed：没证明看过全文就不能整文件覆盖）。";
				diag("read result carries no details.truncation; treating it as a truncated read (fail-closed)");
				try {
					ctx?.ui?.notify(note, "info");
				} catch {
					/* notify 不是关键路径 */
				}
			}
		}

		let contentHash: string | undefined;
		if (name === "write" && typeof input.content === "string") contentHash = hashText(input.content);
		if (name === "read" && kind === "full" && info.size <= MAX_HASH_BYTES) {
			try {
				contentHash = hashText(await readFile(absolutePath, "utf-8"));
			} catch {
				contentHash = undefined;
			}
		}
		table.set(key, { kind, mtimeMs: Math.floor(info.mtimeMs), sizeBytes: info.size, ...(contentHash ? { contentHash } : {}) });
		return warnResult;
	});
}
