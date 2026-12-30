/** Keep provenance only for delivered message objects. Reloaded history has unknown sources. */
import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionContext, InputEvent, InputSource } from "@earendil-works/pi-coding-agent";
import type { ModelPolicy } from "pi-auto-core/model-policy";
import { injectUserMessage } from "pi-session-inject";
import { guardSystemSection, resumeGuidance } from "../../policy/model-text.ts";
import type { BranchState } from "./model-branch-state.ts";
import { route } from "./model-command.ts";

export function createInputSources(pi: ExtensionAPI, config: ModelPolicy) {
	let injected = new WeakSet<object>();
	// 待入历史的用户消息来源（FIFO）：注入会嵌套触发一次 input 钩子，
	// 单一布尔会把原始消息与注入消息的来源记反。
	const pendingSources: InputSource[] = [];
	let armedSteer = false;
	let injectingSteer = false;

	function discardPending() {
		pendingSources.length = 0;
		armedSteer = false;
		injectingSteer = false;
	}
	function forgetHistory() {
		injected = new WeakSet();
	}
	function accept(event: InputEvent) {
		pendingSources.push(event.source);
		// 只有会启动新一轮的输入才有 before_agent_start；流式插话/后续消息不预先置位。
		if (!injectingSteer && event.streamingBehavior === undefined) armedSteer = true;
	}
	function delivered(message: object) {
		if (pendingSources.shift() === "extension") injected.add(message);
	}

	async function start(event: BeforeAgentStartEvent, ctx: ExtensionContext, branch: BranchState, advise: (ctx: ExtensionContext, note: string) => void) {
		const steer = armedSteer;
		armedSteer = false;
		if (!branch.controlled(ctx.model)) return;
		const s = branch.snapshot(ctx);
		const submittedNote = s.handoff === "submitted" ? s.advice : undefined;
		const sections = (event.systemPromptOptions.sections ??= {});
		sections.pi_auto_model_policy = guardSystemSection(route(pi, ctx, config), config, pi.getActiveTools?.().includes("context_usage"), submittedNote);
		if (submittedNote || ctx.sessionManager.getHeader?.()?.parentSession) sections.pi_auto_model_policy += `\n- ${resumeGuidance}`;
		if (submittedNote) {
			advise(ctx, submittedNote);
			return; // Never queue an extra user message on the old path.
		}
		if (!steer || event.messageType !== "user" || !config.steerOnUserInput) return;
		// 只检查来自用户侧的整体输入：历史 user 消息扣除已知扩展注入，再加本轮；
		// 达到 minUserTurns（默认 2）后不再追加，避免每轮重复提醒。
		const userSide = Math.max(0, s.a.counts.userTurns - s.known) + 1;
		if (s.autoLimitReached || s.terminal || userSide >= config.minUserTurns) return;
		// 此刻宿主已在 run 内（isStreaming=true），deliverAs=steer 才会进队列；
		// 注入的消息会异步再走一次 input 钩子，injectingSteer 防递归。
		injectingSteer = true;
		try { await injectUserMessage(pi, config.steerOnUserInput, { deliverAs: "steer" }); }
		catch { /* 过期 ctx 或宿主拒收不得拦住本轮 */ }
		finally { injectingSteer = false; }
	}

	return { forgetHistory, discardPending, accept, delivered, start, isInjected: (message: object) => injected.has(message) };
}
