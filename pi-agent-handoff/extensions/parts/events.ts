/** 生命周期事件面：`agent_settled` 派发、`before_agent_start` 重置本轮预算、`session_shutdown`/`session_start`。 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claimSettleDispatch } from "pi-plugin-kit";
import { injectCommand } from "pi-session-inject";

import { appendHandoffAudit, readConfigVerdict } from "../../src/audit-log.ts";
import { recordSwapOnStart } from "../../src/confirm.ts";
import { lookupHandoffProvider, registerHandoffProvider } from "../../src/provider.ts";
import { classifyTargetApply } from "../../src/target-config.ts";
import type { HandoffTargetConfig } from "../../src/target-config.ts";
import type { HandoffRuntime } from "./runtime.ts";

/**
 * 替换侧应用交接目标（继承或显式覆盖 —— ticket 04；spec §6.2 强制顺序：先 `setModel` 后
 * `setThinkingLevel` —— setModel 会按新 model 重新解析 thinking）。`getThinkingLevel()` 是唯一可靠的
 * 验证 oracle：clamp 是静默且按 model 的，`thinking_level_changed` 事件只在电平真变时才发，拿事件
 * 当成功信号会漏掉 clamp。
 *
 * 验证不过（model 解析不出 / setModel 失败 / thinking 被钳或漂移 —— 非容忍形状）⇒ **不写**
 * `config-applied`，落一条 `config-apply-failed`（`reason` + target-vs-actual，§7.1）宣告应用失败 ——
 * 旧侧 `withSession` 的二次实况检查会把 kickoff 扣下（spec §7：替换会话**不带** kickoff 启动）；
 * target-vs-actual 错误 notify 与就地恢复程序由旧侧发（它才有 brief 落盘路径），替换侧只落审计。
 * 唯一放宽行（spec §6.3：显式 model 覆盖 + 继承 thinking、生效电平**向下**钳）⇒ 容忍：落
 * `config-clamped`（target 带 provenance + 生效电平）+ 一条大声 info notify，kickoff 照常入队。
 *
 * **单向终态**（ticket 03 / spec §6.2.1）：本函数唯一的 await 是 `pi.setModel`。旧侧可能在它挂住期间先到
 * 上界、宣告 `config-apply-failed(reason:"apply-timeout")`（换手已落地、应用未达终态的竞态）。verdict 行
 * 带 `fromSessionId`（被交棒的会话）、按 `(cwd, fromSessionId)` 作用域到一次交接尝试 —— 生产里旧侧与替换侧
 * 是两个扩展实例，审计文件是唯一跨实例通道。所以唯一的 await 之后要立即重读 verdict：一旦 `failed`，马上
 * 停手 —— 不再 setThinkingLevel、不再验证、不再落任何配置审计（`failed → verified` 永不发生，迟到的成功
 * resolve 不许把已宣告的失败「复活」）。
 */
/**
 * notify 的出处感知尾句（spec §6.4：explicit 与 inherit 同样覆盖）。inherit/inherit 形状逐字保持
 * today 文案（`test/inheritance.test.mjs` 钉死 `/carried over from the handing-off session/`）；
 * 显式维度点名自己。钳形状同样用它（钳的前置是显式 model 覆盖 —— spec §6.3 唯一放宽行）。
 */
function provenanceClause(target: HandoffTargetConfig): string {
	const dims: string[] = [];
	if (target.modelSource === "explicit") dims.push("model");
	if (target.thinkingSource === "explicit") dims.push("thinking level");
	if (dims.length === 0) return " — carried over from the handing-off session";
	if (dims.length === 1) return ` — ${dims[0]} was explicitly requested for this handoff`;
	return ` — ${dims.join(" and ")} were explicitly requested for this handoff`;
}

async function applyHandoffTarget(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	runtime: HandoffRuntime,
	target: HandoffTargetConfig,
	fromSessionId: string,
): Promise<void> {
	// 字节精确回环：捕获的 provider+id 经 registry 重新解析成 Model —— 不归一化、不小写化（spec §5.1）。
	const model = ctx.modelRegistry.find(target.model.provider, target.model.id);
	if (!model) {
		// 解析不出 ⇒ 没应用；落 failed verdict（actual 缺省：替换侧一次配置都没改，没有可比实况）。
		appendHandoffAudit(runtime.stateDir, {
			event: "config-apply-failed",
			via: "auto",
			cwd: ctx.cwd,
			sessionId: ctx.sessionManager.getSessionId(),
			fromSessionId,
			reason: "model-unresolvable",
			target,
		});
		return; // 旧侧扣下 kickoff。
	}
	// setModel 对未配 auth 的 provider 会 throw / 返回 false（与 §6.1 hasConfiguredAuth 同款）⇒ 应用失败。
	let modelSet = false;
	try {
		modelSet = await pi.setModel(model);
	} catch {
		modelSet = false;
	}
	// **唯一的 await 之后立即重读 verdict**（ticket 03 单向终态）：旧侧可能已在挂住期间宣告 apply-timeout。
	// 一旦 failed ⇒ 停手：不做任何配置变更、不落任何配置审计（迟到 resolve 不复活已宣告的失败）。
	if (readConfigVerdict(runtime.stateDir, ctx.cwd, fromSessionId) === "failed") return;
	if (!modelSet) {
		appendHandoffAudit(runtime.stateDir, {
			event: "config-apply-failed",
			via: "auto",
			cwd: ctx.cwd,
			sessionId: ctx.sessionManager.getSessionId(),
			fromSessionId,
			reason: "set-model-failed",
			target,
		});
		return; // auth 没配 ⇒ 应用失败；旧侧扣下 kickoff。
	}
	// 先 model 后 thinking（setModel 已按新 model 重解析过 thinking，这里再落到捕获级别）。
	pi.setThinkingLevel(target.thinking);
	// 验证（spec §6.3 验证矩阵）：getThinkingLevel() 读回**生效**（post-clamp）电平；纯层
	// classifyTargetApply 裁定 —— mismatch ⇒ 扣下（today 口径）；唯一放宽行（显式 model 覆盖 +
	// 继承 thinking、向下钳）⇒ 容忍：config-clamped + 大声报告，kickoff 照常入队（旧侧二次实况
	// 检查同样只在 mismatch 扣下 —— 两侧口径一致）。
	const readback = { model: { provider: target.model.provider, id: target.model.id }, thinking: pi.getThinkingLevel() };
	const verdict = classifyTargetApply(target, readback);
	if (verdict === "mismatch") {
		appendHandoffAudit(runtime.stateDir, {
			event: "config-apply-failed",
			via: "auto",
			cwd: ctx.cwd,
			sessionId: ctx.sessionManager.getSessionId(),
			fromSessionId,
			reason: "thinking-mismatch",
			target,
			// model 已应用（setModel 成功）⇒ actual.model = 目标；actual.thinking = 生效（post-clamp）电平。
			actual: readback,
		});
		return; // thinking 被钳/漂移（非容忍形状）⇒ 旧侧扣下 kickoff。
	}
	if (verdict === "clamped") {
		// 唯一放宽行（spec §6.3/§6.4）：容忍下钳 ⇒ config-clamped（target 带 provenance + 生效电平）
		// + 替换侧一条大声 info notify；kickoff 照常入队（旧侧只在 mismatch 扣下）。
		appendHandoffAudit(runtime.stateDir, {
			event: "config-clamped",
			via: "auto",
			cwd: ctx.cwd,
			sessionId: ctx.sessionManager.getSessionId(),
			fromSessionId,
			target,
			actual: readback,
		});
		ctx.ui.notify(
			`Continuing on ${target.model.provider}/${target.model.id} at thinking "${readback.thinking}" — ` +
				`thinking level was clamped down from "${target.thinking}" by this handoff's model; ` +
				`the handoff proceeds with what applies${provenanceClause(target)}.`,
			"info",
		);
		return;
	}
	// 成功（spec §6.4）：config-applied 审计（target + 每维 provenance + fromSessionId 作用域）+ 替换侧 UI 一条 info notify。
	appendHandoffAudit(runtime.stateDir, {
		event: "config-applied",
		via: "auto",
		cwd: ctx.cwd,
		sessionId: ctx.sessionManager.getSessionId(),
		fromSessionId,
		target,
	});
	ctx.ui.notify(
		`Continuing on ${target.model.provider}/${target.model.id} at thinking "${target.thinking}"${provenanceClause(target)}.`,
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
		// 交棒确认带着目标配置（继承或显式覆盖 —— ticket 04）⇒ 在**本（替换）实例**上应用并验证。
		// 宿主的顺序保证：替换会话的全部 session_start handler 跑完后才进旧侧 withSession，所以这里的
		// 应用/验证结果在 kickoff 决策时已定。
		if (consumed?.target) await applyHandoffTarget(pi, ctx, runtime, consumed.target, consumed.fromSessionId);
		// Read-only: pi-subagents owns its switch policy; we only say what is missing (once per process).
		runtime.notifySwitchBridge(ctx);
	});
}
