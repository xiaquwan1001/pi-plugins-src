import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { audit } from "pi-auto-core";
import { recordAutoWakeAdmission, type AutoWakeHold } from "pi-auto-core/state";
import type { PolicyHooks } from "./model-policy.ts";

/** Completion callbacks are automatic even in manual (keepAlive=false) sessions.
 * An agent_end is only an attempt. Pi 1.12 reports outcome before settlement,
 * then confirms finality (or an abort, which can skip that boundary) separately. */
export function installCompletionAdmission(pi: ExtensionAPI, policy?: PolicyHooks) {
	let candidate = false;
	let explicit = false;
	let outcome: AgentBeforeSettleEvent["outcome"] | undefined;

	function record(ctx: ExtensionContext, reason: AutoWakeHold["reason"] | "explicit-success") {
		const sessionId = ctx.sessionManager.getSessionId?.();
		if (!sessionId || sessionId === "unknown") return;
		if (!recordAutoWakeAdmission({ sessionId, reason })) audit({ kind: "wake-admission-write-failed", sessionId, reason });
	}
	pi.on("session_start", (_event, ctx) => {
		candidate = explicit = false;
		outcome = undefined;
		if (policy?.sessionStopped) record(ctx, "session-stopped");
	});
	pi.on("input", event => {
		if (!event.streamingBehavior) candidate = event.source === "interactive" || event.source === "rpc";
	});
	pi.on("before_agent_start", event => {
		explicit = candidate && event.messageType === "user";
		candidate = false;
		outcome = undefined;
	});
	pi.on("agent_settled", (event, ctx) => {
		if (policy?.sessionStopped) record(ctx, "session-stopped");
		else if (event.aborted || outcome === "aborted") record(ctx, "aborted");
		else if (outcome === "error" || policy?.requestRejected) record(ctx, "terminal-error");
		else if (explicit && outcome === "completed") record(ctx, "explicit-success");
		candidate = explicit = false;
		outcome = undefined;
	});
	return (value: AgentBeforeSettleEvent["outcome"]) => { outcome = value; };
}
