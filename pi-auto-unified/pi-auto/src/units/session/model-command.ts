/** UI for one policy installation. Commands only update the active leaf's local evidence. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Assessment, ModelPolicy } from "pi-auto-core/model-policy";
import { inChildProcess } from "pi-plugin-kit";
import { formatGuardStatus, toolCount, type HandoffRoute } from "../../policy/model-text.ts";
import type { Verdict } from "../../policy/pool-error.ts";
import { childSummary } from "./children.ts";
import type { BranchState } from "./model-branch-state.ts";

export const recovery = "停止重放、摘要和重派。先确认子任务停稳、无其他写者并核查外部副作用。经授权在原会话保留旧分支，回退至最近安全且整组调用/结果成对的边界；复核新分支后仅由父会话显式 resume 并跟踪新 run，不重做已完成项。边界不明则人工安全交接；确认暴露先撤销或更换凭据。";
export const displayName = "pi-auto";
export function guidance(reason: Verdict, guards: boolean) {
	const cause = reason.classification;
	if (reason.request_scoped === false) return "提供方提示该会话已停止，未证实泄露。不要继续、回退试发或复制历史。只核对分叉元数据、产物和副作用；确认暴露先撤销凭据，获授权后用脱敏摘要在新会话收尾。";
	if (cause === "credential_risk") return "疑似凭据，不等于泄露。仅核查分叉元数据和副作用，不读整份会话、不重放；去掉结果仍可能保留工具参数。" + (guards ? recovery : "");
	if (cause === "request_cancelled") return "尊重取消，不重试。";
	if (cause === "conversation_limit") return "已达会话轮次限额，请开新会话继续。先核对已完成工作和外部副作用，不重放。";
	if (cause === "context_limit") {
		return "提供方返回限额，本轮不自动续做或重放。请整理上下文或换新会话；后续请求由网关判定。";
	}
	return guards ? recovery : "本轮已停止，未自动重试。请核对结果和外部副作用。";
}
export function notify(ctx: ExtensionContext, text: string, kind: "info" | "warning" = "warning") {
	try { ctx.ui?.notify?.(displayName + " " + text, kind); } catch { /* no UI */ }
}
export function reportOnly(ctx: ExtensionContext) {
	return inChildProcess() || ctx.mode === "print" || ctx.mode === "json";
}
export function route(pi: ExtensionAPI, ctx: ExtensionContext, config: ModelPolicy): HandoffRoute {
	if (reportOnly(ctx)) {
		if (!inChildProcess() && ctx.mode === "print" && process.env.PI_TASKBOARD_WORKER === "1" && config.autoHandoff &&
			pi.getActiveTools?.().includes("session_handoff")) {
			const probe = { ctx, available: false };
			pi.events?.emit?.("pi-agent-handoff:worker:v1", probe);
			if (probe.available) return "worker";
		}
		return "report";
	}
	return config.autoHandoff && pi.getActiveTools?.().includes("session_handoff") ? "tool" : "manual";
}

export function paint(ctx: ExtensionContext, a: Assessment, config: ModelPolicy) {
	try { ctx.ui?.setStatus?.("pi-auto:model-policy", formatGuardStatus(a, config) ?? undefined); } catch { /* no UI */ }
}

type GuardStatus = { readonly requestMatched: boolean; readonly registration: "失败" | "已请求" | "未启用" };

export function registerModelCommand(pi: ExtensionAPI, branch: BranchState, redactUrls: boolean, guards?: GuardStatus) {
	const { controlled, snapshot } = branch;
	pi.registerCommand("astra-guard", {
		description: "分支计数与守卫开关状态；显式 pending / verify / progress / waiting / done / confirmed",
		handler: async (args, ctx) => {
			let s = snapshot(ctx);
			const action = args.trim();
			if (s.a.active && !s.blocked && !reportOnly(ctx)) {
				if (action === "done") branch.setTask({ state: "completed" });
				if (action === "confirmed" && s.handoff === "submitted") branch.setTask({ state: "handed-off" });
				if (action === "waiting") branch.setTask({ state: "active", waiting: true });
				if (action === "pending" || action === "verify") branch.setTask({ state: "active", remaining: action === "pending", verification: action === "verify" ? "pending" : undefined, progress: s.task?.progress ?? 0 });
				if (action === "progress" && s.task?.state === "active") branch.setTask({ ...s.task, progress: (s.task.progress ?? 0) + 1 });
				s = snapshot(ctx);
			}
			const effective = s.policy;
			const c = s.a.counts;
			const prev = branch.previous(s);
			const lines = [
				"状态 · " + s.phase + " · 当前模型" + (controlled(ctx.model) ? "受控" : "不受控") + (guards ? " · 受控请求钩子" + (guards.requestMatched ? "已命中" : "未确认") : " · 本地守卫已关闭") + " · 工具 URL 脱敏" + (redactUrls ? "开" : "关"),
				"本地 user " + c.userTurns + "（已知扩展来源 " + s.known + "、来源不明 " + (c.userTurns - s.known) + "；不证明真人次数）· 另有已知注入 " + s.injected,
				"助手 " + c.assistantTurns + "/" + effective.maxAssistantTurns + " · 工具拟调用 " + toolCount(c.toolCalls, effective) + " · 已返回 " + s.results + " · 嵌套 " + s.nested + " · 上下文估算 " + (s.horizon.tokens ?? "未知"),
				"预警 助手 " + effective.handoffAssistantTurns + (effective.handoffToolCalls === undefined ? "" : " · 工具 " + effective.handoffToolCalls) + " · 上下文 " + effective.handoffContextTokens + " · 续做 " + s.attempts + "/" + effective.maxAutoContinue + " · 交接 " + (s.handoff ?? route(pi, ctx, effective)) + "（提交≠已换手）",
				...(guards ? ["必载注册：" + guards.registration + "\n" + childSummary(s.runs)] : []),
			];
			if (s.advice) lines.push(s.advice);
			if (prev) lines.push("已离开路径：" + prev.phase + " · user " + prev.users + " · 助手 " + prev.turns);
			lines.push(s.terminal ? s.terminal.classification + " · " + guidance(s.terminal, !!guards) : s.autoLimitReached ? "本地到线，暂停自动续轮；请求预算由网关判定。" : s.a.needsHandoff ? "仅收尾并回报。" : "仅处理有证据的未完成项；缺反馈则等待。");
			notify(ctx, lines.join("\n"), "info");
		},
	});
}
