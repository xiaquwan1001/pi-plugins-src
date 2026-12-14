/**
 * pi-plugins-ecosystem —— `/ecosystem`: what of this family is installed, what exists, how to add.
 *
 * Deliberately thin: one read-only command, no tools, no event hooks, no state. The catalog and
 * the comparison live in `src/` so the CLI and the tests read exactly the same thing.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { loadCatalog } from "../src/catalog.mjs";
import { formatStatus, statusReport } from "../src/status.mjs";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("ecosystem", {
		description: "Show this pi-plugins ecosystem: installed vs missing, and how to add the rest (read-only)",
		handler: async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
			try {
				const catalog = loadCatalog();
				const report = statusReport(catalog, { agentDir: process.env.PI_CODING_AGENT_DIR, cwd: ctx.cwd });
				ctx.ui.notify(formatStatus(report), "info");
			} catch (error) {
				ctx.ui.notify(`pi-plugins ecosystem catalog unreadable: ${error instanceof Error ? error.message : String(error)}`, "warning");
			}
		},
	});
}
