/** 生命周期事件面：`agent_settled` 派发、`before_agent_start` 重置本轮预算、`session_shutdown`/`session_start`。 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claimSettleDispatch } from "pi-plugin-kit";
import { injectCommand } from "pi-session-inject";

import { appendHandoffAudit } from "../../src/audit-log.ts";
import { recordSwapOnStart } from "../../src/confirm.ts";
import { lookupHandoffProvider, registerHandoffProvider } from "../../src/provider.ts";
import type { HandoffTargetConfig } from "../../src/target-config.ts";
import type { HandoffRuntime } from "./runtime.ts";

/**
 * 替换侧应用继承目标（spec §6.2 强制顺序：先 `setModel` 后 `setThinkingLevel` —— setModel 会按新 model
 * 重新解析 thinking）。`getThinkingLevel()` 是唯一可靠的验证 oracle：clamp 是静默且按 model 的，
 * `thinking_level_changed` 事件只在电平真变时才发，拿事件当成功信号会漏掉 clamp。
 *
 * 验证不过（model 解析不出 / setModel 失败 / thinking 被 clamp 或漂移）⇒ **不写** `config-applied`、
 * 不发 notify —— 旧侧 `withSession` 的二次实况检查（`replacementCtx.model`/`.thinkingLevel`）会把
 * kickoff 扣下（spec §7：替换会话**不带** kickoff 启动）。完整的扣下编排（`config-apply-failed` 审计、
 * target-vs-actual 错误 notify、就地恢复程序、`configOutcome` 单向态、apply-timeout 竞态）归 ticket 03。
 */
async function applyInheritedTarget(pi: ExtensionAPI, ctx: ExtensionContext, runtime: HandoffRuntime, target: HandoffTargetConfig): Promise<void> {
	// 字节精确回环：捕获的 provider+id 经 registry 重新解析成 Model —— 不归一化、不小写化（spec §5.1）。
	const model = ctx.modelRegistry.find(target.model.provider, target.model.id);
	if (!model) return; // 解析不出 ⇒ 没应用；旧侧扣下 kickoff。
	// setModel 对未配 auth 的 provider 会 throw / 返回 false（与 §6.1 hasConfiguredAuth 同款）⇒ 应用失败。
	let modelSet = false;
	try {
		modelSet = await pi.setModel(model);
	} catch {
		modelSet = false;
	}
	if (!modelSet) return; // auth 没配 ⇒ 应用失败；旧侧扣下 kickoff。
	// 先 model 后 thinking（setModel 已按新 model 重解析过 thinking，这里再落到捕获级别）。
	pi.setThinkingLevel(target.thinking);
	// 验证：getThinkingLevel() 读回**生效**（post-clamp）电平；与捕获级别不等 ⇒ 被 clamp 或漂移 ⇒ 扣下。
	if (pi.getThinkingLevel() !== target.thinking) return;
	// 成功（spec §6.4）：config-applied 审计（target + 每维 provenance）+ 替换侧 UI 一条 info notify。
	appendHandoffAudit(runtime.stateDir, {
		event: "config-applied",
		via: "auto",
		cwd: ctx.cwd,
		sessionId: ctx.sessionManager.getSessionId(),
		target,
	});
	ctx.ui.notify(
		`Continuing on ${target.model.provider}/${target.model.id} at thinking "${target.thinking}" — carried over from the handing-off session.`,
		"info",
	);
}

export function registerHandoffEvents(pi: ExtensionAPI, runtime: HandoffRuntime): void {
	// The tool cannot replace a session while the agent runs; do it once the run has settled.
	// 这一次派发会被 `/handoff-new` 以 `via: "auto"` 记进审计（`replay=true`），这里不重复记录。
	// 同一 settle 周期只许一个派发者（kit `claimSettleDispatch`）：pi-reload-queue 也会在 settle 后
	// 派 `/reload-later`，两个命令撞一条 deferred 队列时谁也不比谁重要，以前靠扩展注册顺序分先后。
	// 拿不到仲裁**不清 pending、不发**：下一个 settle 周期会重试（pending 与 brief 都在盘上）。
	pi.on("agent_settled", (event, ctx) => {
		// 不清 pending：`/handoff-new` 的 replay 判定与回滚都要看它，由命令通道 `take()`。
		if (!runtime.provider.pending()) return;
		const claim = claimSettleDispatch(event, "handoff");
		if (!claim.ok) {
			// 这一周期派发权归别人（典型：pi-reload-queue 的 `/reload-later`）。不发、也不清 pending：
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
	pi.on("before_agent_start", (_event, ctx) => {
		runtime.usedThisRun = false;
		runtime.provider.clear("new-turn", ctx.cwd);
	});

	// 会话结束（含换会话、进程退出）：pending 与兜底计时器一起撤，并把全局 provider 摘掉，
	// 免得下一个实例（或测试）拿到指向死 store 的服务。
	pi.on("session_shutdown", () => {
		runtime.provider.clear("session-shutdown");
		if (lookupHandoffProvider() === runtime.provider) registerHandoffProvider(undefined);
	});

	pi.on("session_start", async (_event, ctx) => {
		// 换会话会 reload 本扩展：去抖时钟的初值取自磁盘（上一次交接真正开始的时刻），不只是 0
		runtime.lastHandoff.adopt(ctx.cwd);
		const consumed = recordSwapOnStart(runtime.stateDir, runtime.lastHandoff, ctx.cwd, ctx.sessionManager.getSessionId() ?? "");
		// 交棒确认带着目标配置 ⇒ 在**本（替换）实例**上应用并验证继承目标。宿主的顺序保证：替换会话的
		// 全部 session_start handler 跑完后才进旧侧 withSession，所以这里的应用/验证结果在 kickoff 决策时已定。
		if (consumed?.target) await applyInheritedTarget(pi, ctx, runtime, consumed.target);
		// Read-only: pi-subagents owns its switch policy; we only say what is missing (once per process).
		runtime.notifySwitchBridge(ctx);
	});
}
