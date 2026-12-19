/**
 * What part of a file a `read` result actually showed the model.
 * `details.truncation` is not promised by the extension contract (`details` is `unknown`); missing
 * evidence used to degrade to `"full"`, handing the `not_read` gate and truncation analysis a false
 * premise. Fail-closed instead: no evidence ⇒ `"truncated"` (branches 1-3 never loosen); branch 5
 * (`truncated:false` + offset/limit ⇒ `"ranged"`) exists so a slice is not stored as a full read.
 * Zero deps on purpose: `readstate.ts` cannot load under plain node's type stripping, while this must.
 */
import type { ReadKind } from "./readstate.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Did the `read` show the model an image instead of text? Image reads carry no `truncation`:
 * `type:"image"` block or `details.imageUnsupportedByModel`. Running the fail-closed rule would
 * label them `"truncated"` (reported 2026-12-10); other results are text reads and keep the rule
 * above — the text note is deliberately not matched (wording can change).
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
