/**
 * What part of a file a `read` result actually showed the model.
 *
 * Why this is its own module: the only safe reading of a `read` result depends on
 * `details.truncation`, which the extension contract does **not** promise (`details` is `unknown`),
 * and the same rule was copied in `extensions/write-guard.ts` and `src/replay.ts`. Missing the field
 * used to degrade to `"full"` — the model looks like it saw the whole file, so the `not_read` gate and
 * the truncation-write-back analysis are handed a false premise. Fail-closed instead: no evidence means
 * `"truncated"`.
 *
 * Zero runtime dependencies on purpose: `src/readstate.ts` uses constructor parameter properties, so
 * node's type stripping cannot load it, and this module must stay importable by plain `node`.
 *
 * `readKindOf` has exactly five branches, in this priority order:
 *   1. `details` absent or not an object                → "truncated"  (the contract promises nothing)
 *   2. `details.truncation.truncated` not a boolean     → "truncated"  (same: no verdict)
 *   3. `truncation.truncated === true`                  → "truncated"
 *   4. `truncation.truncated === false`, no slice args  → "full"
 *   5. `truncation.truncated === false`, offset/limit   → "ranged"
 *
 * Branch 5 is why this is not just "false means full": `truncated: false` says *this response* was not
 * cut off, not that the model saw the whole file. Recording a slice as a full read would store the whole
 * file's hash (re-opening the pure-touch escape) and would leave `"ranged"` with no producer at all.
 * The rule that must never loosen is 1-3: no evidence ⇒ "truncated".
 */
import type { ReadKind } from "./readstate.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Did the `read` show the model an image instead of text?
 *
 * An image read carries no `truncation` at all: the result is an image block plus a note, and `details`
 * holds `{ imageUnsupportedByModel }` at most. Running the fail-closed rule on it labels a read that
 * never had text as `"truncated"` and prints the "no truncation info" notice for it (reported
 * 2026-12-10, `/tmp/vivo-install-bottom.png`). Detection uses only structured fields, in this order:
 *   1. a content block with `type: "image"`;
 *   2. `details.imageUnsupportedByModel` (the block is still an image, the model just cannot take it).
 * Everything else is a text read and keeps the fail-closed rule above. The text note (`Read image file
 * [image/png]`) is deliberately **not** matched: wording can change, and a failed image conversion
 * simply stays a text read with unknown truncation.
 */
export function isImageRead(content: unknown, details: unknown): boolean {
	if (Array.isArray(content)) {
		for (const block of content) {
			if (isRecord(block) && block.type === "image") return true;
		}
	}
	return isRecord(details) && typeof details.imageUnsupportedByModel === "string";
}

/**
 * Did the tool result actually say whether it truncated?
 * `false` is the signal that lets the guard trust a `"full"` reading.
 */
export function truncationReported(details: unknown): boolean {
	return isRecord(details) && isRecord(details.truncation) && typeof details.truncation.truncated === "boolean";
}

/**
 * Read kind for one `read` call.
 *
 * - `details.truncation.truncated === true` → `"truncated"`;
 * - `details.truncation.truncated === false` → `"full"`, or `"ranged"` when the call passed
 *   `offset`/`limit` (a slice the host did not truncate is still only part of the file, and a ranged
 *   entry records no content hash — the conservative direction);
 * - anything else (details absent, unreadable, or `truncated` not a boolean) → `"truncated"`.
 *
 * See the five-branch table at the top of this file.
 */
export function readKindOf(arguments_: Record<string, unknown>, details: unknown): ReadKind {
	if (truncationReported(details)) {
		if ((details as { truncation: { truncated: boolean } }).truncation.truncated) return "truncated";
		return arguments_.offset !== undefined || arguments_.limit !== undefined ? "ranged" : "full";
	}
	return "truncated";
}
