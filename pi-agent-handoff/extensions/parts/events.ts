/** 生命周期事件面：`agent_settled` 派发、`before_agent_start` 重置本轮预算、`session_shutdown`/`session_start`。 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claimSettleDispatch } from "pi-plugin-kit";
import { injectCommand } from "pi-session-inject";

import { appendHandoffAudit } from "../../src/audit-log.ts";
import { kickoffPointerIn } from "../../src/brief.ts";
import { recordSwapOnStart } from "../../src/confirm.ts";
import { findHandoffModel, HANDOFF_MODEL_ENTRY, matchesHandoffModel } from "../../src/model.ts";
import { lookupHandoffProvider, registerHandoffProvider } from "../../src/provider.ts";
import type { HandoffRuntime } from "./runtime.ts";

export function registerHandoffEvents(pi: ExtensionAPI, runtime: HandoffRuntime): void {
	// The tool cannot replace a session while the agent runs; do it once the run has settled.
	// 这一次派发会被 `/handoff-new` 以 `via: "auto"` 记进审计（`replay=true`），这里不重复记录。
	// 同一 settle 周期只许一个派发者（kit `claimSettleDispatch`），与旧扩展共享仲裁。
	// 拿不到仲裁**不清 pending、不发**：下一个 settle 周期会重试（pending 与 brief 都在盘上）。
	pi.on("agent_settled", (event, ctx) => {
		runtime.modelCorrection = undefined;
		// 工具内 hub 交接：投递已成功、旧轮在本地请求 abort 后落到 settle。只记一次旧轮终止结果
		// （兜底/独立于新会话投递成功），消费掉即不再重复记。
		const settlement = runtime.toolSettlement;
		if (settlement) {
			runtime.toolSettlement = undefined;
			appendHandoffAudit(runtime.stateDir, {
				event: "settled",
				via: "tool",
				cwd: settlement.cwd,
				sessionId: settlement.sessionId,
				toSessionId: settlement.toSessionId,
				aborted: Boolean(event.aborted),
				...(settlement.oldStop ? { oldStop: settlement.oldStop } : {}),
			});
		}
		// 不清 pending：`/handoff-new` 的 replay 判定与回滚都要看它，由命令通道 `take()`。
		if (!runtime.provider.pending()) return;
		const claim = claimSettleDispatch(event, "handoff");
		if (!claim.ok) {
			// 这一周期派发权归别人。不发、也不清 pending：
			// 下一个 settle 周期会重试（brief 与 pending 都在盘上）。落一条审计，否则「那次自动换手怎么晚了一轮」无从归因。
			appendHandoffAudit(runtime.stateDir, {
				event: "deferred",
				via: "auto",
				reason: `settle-claimed:${claim.winner}`,
				cwd: ctx.cwd,
				sessionId: ctx.sessionManager.getSessionId(),
				replay: true,
			});
			return;
		}
		// `expandPromptTemplates` makes this dispatch as a command instead of reaching the model.
		injectCommand(pi, "/handoff-new", { deliverAs: "followUp" });
	});

	// A new user turn re-arms the one-handoff-per-run budget; a handoff queued in a previous run
	// (dispatch refused / host never settled) must not survive into it.
	pi.on("before_agent_start", (event, ctx) => {
		// A pointer is a discovery hint only. The reader verifies the session's receipt on use.
		if (event.messageType === "user" && kickoffPointerIn(event.prompt)) {
			const selected = event.systemPromptOptions.selectedTools;
			if (selected.includes("read") && selected.includes("session_handoff") && !selected.includes("handoff_read")) {
				selected.push("handoff_read");
			}
		}
		runtime.modelCorrection = undefined;
		runtime.usedThisRun = false;
		runtime.attemptedThisRun = false;
		runtime.toolSettlement = undefined;
		runtime.provider.clear("new-turn", ctx.cwd);
	});

	// 会话结束（含换会话、进程退出）：pending 与兜底计时器一起撤，并把全局 provider 摘掉，
	// 免得下一个实例（或测试）拿到指向死 store 的服务。
	pi.on("session_shutdown", () => {
		runtime.modelCorrection = undefined;
		runtime.toolSettlement = undefined;
		runtime.provider.clear("session-shutdown");
		if (lookupHandoffProvider() === runtime.provider) registerHandoffProvider(undefined);
	});

	pi.on("session_start", async (event, ctx) => {
		// 换会话会 reload 本扩展：去抖时钟的初值取自磁盘（上一次交接真正开始的时刻），不只是 0
		runtime.lastHandoff.adopt(ctx.cwd);
		recordSwapOnStart(runtime.stateDir, runtime.lastHandoff, ctx.cwd, ctx.sessionManager.getSessionId() ?? "");
		// Read-only: pi-subagents owns its switch policy; we only say what is missing (once per process).
		runtime.notifySwitchBridge(ctx);
		// `setup` writes the request before TUI binds the new instance. Apply only on creation,
		// never on reload/resume: users may select a different model later in this session.
		if (event.reason !== "new") return;
		const entry = ctx.sessionManager.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === HANDOFF_MODEL_ENTRY);
		const requested: unknown = entry?.type === "custom" ? entry.data : undefined;
		if (typeof requested !== "string" || matchesHandoffModel(ctx.model, requested)) return;
		const model = findHandoffModel(ctx.modelRegistry, requested);
		if (model) await pi.setModel(model);
	});
}
