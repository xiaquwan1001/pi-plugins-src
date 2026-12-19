/**
 * Exempt glob matching for the write guard.
 *
 * The glob→RegExp implementation lives in `pi-plugin-kit` (`globToRegExp`) so the write guard
 * and project-rules share one semantics. Deliberately NOT node:path's `matchesGlob`: that matcher
 * treats a leading dot as a hidden segment and refuses to let `**` cross it, so `**\/generated/**`
 * silently fails on `~/.cache/x/generated/a.ts`. Here `**` crosses everything, dots included,
 * and the matcher stays pure so it can be unit tested.
 */
import { globToRegExp } from "pi-plugin-kit";

export { globToRegExp };

/**
 * Does `absolutePath` (forward-slash normalized) match any pattern?
 *
 * A relative pattern (`generated/**`, `*.lock`) is anchored as `**\/<pattern>` so it can match
 * anywhere below the tree; an absolute one is anchored at the root.
 */
export function matchesAnyGlob(absolutePath: string, patterns: readonly string[]): boolean {
	const path = absolutePath.split("\\").join("/");
	for (const pattern of patterns) {
		const normalized = pattern.trim();
		if (normalized.length === 0) continue;
		const anchored = normalized.startsWith("/") ? normalized : `**/${normalized}`;
		try {
			if (globToRegExp(anchored).test(path)) return true;
		} catch {
			// A malformed pattern must never widen or break the guard; just skip it.
		}
	}
	return false;
}
