import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { audit, type Waker } from "pi-auto-core";
import { runBootInboxCommand } from "./inbox.ts";
import { createBootBriefUnit } from "./index.ts";

export function installBoot(pi: ExtensionAPI, wake: Waker["wake"]) {
	const bootBrief = createBootBriefUnit({
		inject: (text, options, cwd) => wake({ text, kind: "boot", cwd, deliverAs: options.deliverAs }),
	});

	pi.on("session_start", async (event, ctx) => {
		try {
			bootBrief.onSessionStart(event, ctx.cwd);
		} catch (error) {
			audit({ kind: "boot-brief error", error: String(error) });
		}
	});

	pi.registerCommand("boot-inbox", {
		description:
			"当前 workspace 的 .pi/boot/INBOX.md：/boot-inbox [status] | /boot-inbox set <文本...> | /boot-inbox clear | /boot-inbox pointers",
		handler: async (args, ctx) => {
			await runBootInboxCommand(args, ctx);
		},
	});
}
