/**
 * 交接 provider 的提交/重试/错误清理 helper（`createHandoffProvider` 闭包之外的纯逻辑段）。
 *
 * 为什么单独成文件：`provider.ts` 的 `createHandoffProvider()` 只做「状态 + 装配」——
 * pending 定时器、hub 探活缓存、capability 与 pending 生命周期留在闭包里；本文件承接 submit 的
 * 编排（brief 合成 → 校验 → 归档 → hub 重试或本地 pending）与失败后的 keepAlive 清理，
 * 让闭包保持薄装配，也方便单测直接锁定重试/清理口径。
 */
import { clearKeepAliveState } from "pi-auto-core/state";
import { getAutoControl } from "pi-auto-core/ports";

import { appendHandoffAudit, clampGoal } from "./audit-log.ts";
import { MAX_BRIEF_BYTES, kickoffFor, pointerBody, saveBrief } from "./brief.ts";
import { unclosedItems } from "./brief-compose.ts";
import { capability, submit as submitOf } from "./handoff-api.ts";
import type { HandoffFacts } from "./handoff-api.ts";
import { parseHandoffModel } from "./model.ts";
import { hubSubmit, isLocalEndpoint, relationFor } from "./providers/hub.ts";
import type { HubCapability, HubEndpoint, HubSubmitInput, HubSubmitResult } from "./providers/hub.ts";
import type {
	HandoffCallerContext,
	HandoffOldStop,
	HandoffSubmitInput,
	HandoffSubmitResult,
	PendingHandoff,
	ProviderDeps,
} from "./provider.ts";

export type ComposedBrief = { brief: string; source: "written" | "renew" | "mechanical" };

/** `submitHandoff()` 需要闭包提供的装配面（状态/事实采集/缓存都在 `createHandoffProvider` 里）。 */
export type SubmitRuntime = {
	deps: ProviderDeps;
	now: () => number;
	facts: (ctx: HandoffCallerContext, usedThisRun?: boolean) => HandoffFacts;
	compose: (ctx: HandoffCallerContext, input: HandoffSubmitInput) => ComposedBrief;
	hubReady: (ctx: HandoffCallerContext) => Promise<{ endpoint: HubEndpoint; cap: HubCapability } | undefined>;
	getPending: () => PendingHandoff | undefined;
	setPending: (next: PendingHandoff) => void;
	nextSeq: () => number;
	arm: (cwd: string) => void;
	sleepFn: (ms: number) => Promise<void>;
};

/**
 * Q8：失败/拒收路径自查自清 keepAlive。
 *
 * 直写共享状态文件（`clearKeepAliveState` → `session-<pid>.json`）**只在 pi-auto 未装**时回落：
 * `getAutoControl() === undefined` 表示槽里没有控制面。控制面在场却返回 false 或抛错，说明
 * pi-auto 的权威内存快照没接受这次清理 —— 此时直写会被它整份覆写、掩盖故障，所以按控制面失败
 * 处理（返回 false，由调用方拒收审计记 `clearedKeepAlive:false`），不碰状态文件。
 */
export function clearKeepAliveOnRefusal(ctx: HandoffCallerContext, note: string): boolean {
	let control: ReturnType<typeof getAutoControl>;
	try {
		control = getAutoControl();
	} catch {
		return false; // 读控制面槽本身失败 ≠ pi-auto 未装：不回落直写
	}
	if (control === undefined) {
		try {
			const sessionId = ctx.sessionManager?.getSessionId?.();
			return clearKeepAliveState({ pid: process.pid, sessionId: sessionId || undefined, note });
		} catch {
			return false;
		}
	}
	try {
		return control.clearKeepAlive?.(ctx, note) === true;
	} catch {
		return false;
	}
}

/**
 * hub 提交 + 有限退避重试（Q8：429/5xx/hub-unreachable 最多 3 次重试，尊重 retryAfterMs）。
 * 纯参数化（endpoint/input/sleep 全由调用方给），便于测试注入等待函数；返回末次结果与尝试次数（进审计）。
 */
export async function postHubWithRetry(
	endpoint: HubEndpoint,
	input: HubSubmitInput,
	sleepFn: (ms: number) => Promise<void>,
): Promise<{ posted: HubSubmitResult; attempts: number; allBeforeKickoff: boolean }> {
	let posted: HubSubmitResult | undefined;
	let attempts = 0;
	let allBeforeKickoff = true;
	// W1：create 成功但 prompt 失败后，重试只用同一 clientMessageId 重投 prompt，绝不自动再次建会话。
	let existingSessionId = typeof input.existingSessionId === "string" ? input.existingSessionId.trim() : "";
	for (let retry = 0; retry <= 3; retry += 1) {
		attempts += 1;
		posted = await hubSubmit(endpoint, existingSessionId ? { ...input, existingSessionId } : input);
		if (posted.ok) break;
		if (posted.sessionCreated === true && typeof posted.sessionId === "string" && posted.sessionId) existingSessionId = posted.sessionId;
		allBeforeKickoff &&= posted.beforeKickoff === true;
		const retryableStatus =
			posted.status === 429 || (typeof posted.status === "number" && posted.status >= 500) || posted.reason === "hub-unreachable";
		if (!posted.retryable || !retryableStatus || retry >= 3) break;
		const waitMs = Math.min(Math.max(posted.retryAfterMs ?? 250 * 2 ** retry, 0), 30_000);
		if (waitMs > 0) await sleepFn(waitMs);
	}
	if (!posted) posted = { ok: false, reason: "hub-unreachable", message: "no handoff attempt made", retryable: false };
	return { posted, attempts, allBeforeKickoff };
}

/** 提交一次交接：brief 合成/校验/归档/去抖时钟/pending 或 hub POST（闭包只提供 runtime 注入面）。 */
export async function submitHandoff(
	runtime: SubmitRuntime,
	ctx: HandoffCallerContext,
	input: HandoffSubmitInput,
): Promise<HandoffSubmitResult> {
	const { deps } = runtime;
	const composed = runtime.compose(ctx, input);
	const brief = composed.brief;
	// 入口来源独立于 kind：`session_handoff` 用 kind:"renew" 交棒时 via 仍是 tool。
	const via = input.via ?? (input.kind === "tool" ? "tool" : "auto");
	const sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
	const humanProvided = Boolean(String(input.human ?? "").trim());
	const humanAudit = humanProvided ? { humanProvided: true } : {};
	const baseFacts = runtime.facts(ctx, input.usedThisRun);
	// hub 代管 + rpc：能力来自 `GET /v1/sessions`，提交走 `POST /v1/sessions` → prompt →（stopOld）abort（原子）。
	const worker = input.worker;
	const hub = worker ? undefined : await runtime.hubReady(ctx);
	const pending = runtime.getPending();
	// 已挂着一份待派发的交棒时再提交：**允许覆盖**（上一份是不是刚被取消/失败后回滚放回来的，
	// 这里分不清），但把「被替换」落一条审计 —— 旧实现里这条覆盖是静默的，事后查不出谁盖了谁。
	if (pending) {
		appendHandoffAudit(deps.stateDir, {
			event: "refuse",
			via: "auto",
			reason: "pending-replaced",
			cwd: ctx.cwd,
			sessionId,
			briefBytes: Buffer.byteLength(pending.brief, "utf8"),
		});
	}
	// 可选收尾闸（`closingGate:"block"`）：未收尾项非空就拒收，逼收尾或显式改配置；默认 `warn` 只写进 brief。
	if (deps.config().closingGate === "block" && input.kind !== "auto") {
		const unclosed = unclosedItems(ctx.cwd, deps.factsExec);
		if (unclosed.length) {
			const clearedKeepAlive = clearKeepAliveOnRefusal(ctx, "handoff-refused:unclosed-work");
			appendHandoffAudit(deps.stateDir, {
				event: "refuse",
				via,
				reason: "unclosed-work",
				cwd: ctx.cwd,
				sessionId,
				briefBytes: Buffer.byteLength(brief, "utf8"),
				briefSource: composed.source,
				...humanAudit,
				error: unclosed.join("; "),
				clearedKeepAlive,
			});
			return {
				ok: false,
				reason: "unclosed-work",
				message: `Closing gate blocked handoff: ${unclosed.join("; ")}. 收尾后再交，或把 agent-handoff.json 的 closingGate 设为 "warn"。`,
			};
		}
	}
	// hub 路径把「结构门」换成交接服务本身（`not-tui` 不再否决），brief/去抖/同会话窗仍按本包口径先判。
	// Local workers share a cwd with their dispatcher and siblings. Debounce this
	// assignment's own chain; don't take or update the workspace TUI clock.
	const facts = worker ? { ...baseFacts, worker: true, sameSessionAt: undefined,
		lastHandoffAt: Number((deps.env ?? process.env).PI_TASKBOARD_HANDOFF_AT) || 0,
	} : hub ? { ...baseFacts, mode: "tui" } : baseFacts;
	const result = submitOf(facts, { brief });
	if (!result.ok) {
		// 结构性不可用（子进程 / 非 TUI）：brief 本身是好的，拒收也要保住它 —— 事后能人工接手。
		const structural = result.reason === "child-process" || result.reason === "not-tui";
		const briefFile = structural
			? saveBrief(
					deps.briefDir,
					brief,
					{ sessionId, sessionFile: ctx.sessionManager?.getSessionFile?.(), cwd: ctx.cwd, goal: input.goal },
					new Date(runtime.now()),
				)
			: undefined;
		const inputRefusal = ["no-brief", "brief-too-short", "brief-too-large"].includes(result.reason);
		const clearedKeepAlive = inputRefusal ? false : clearKeepAliveOnRefusal(ctx, `handoff-refused:${result.reason}`);
		appendHandoffAudit(deps.stateDir, {
			event: "refuse",
			via,
			reason: result.reason,
			cwd: ctx.cwd,
			sessionId,
			briefBytes: result.briefBytes,
			briefSource: composed.source,
			...humanAudit,
			clearedKeepAlive,
		});
		// Brief validation precedes the other gates. Don't invite a retry through a closed channel.
		const correctable = inputRefusal && !facts.usedThisRun && !pending && capability(facts).available;
		return { ok: false, reason: result.reason, message: result.message, briefFile,
			...(correctable ? { retryAfterCorrection: "brief" as const } : {}) };
	}

	if (worker) {
		const model = ctx.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const inherited = parseHandoffModel(model);
		const audit = { via, cwd: ctx.cwd, sessionId, provider: "taskboard" as const, briefBytes: result.briefBytes,
			briefSource: composed.source, goal: clampGoal(input.goal), model, ...humanAudit };
		if (!inherited || (input.model !== undefined && input.model.trim() !== model)) {
			appendHandoffAudit(deps.stateDir, { ...audit, event: "refuse", reason: "invalid-model" });
			return { ok: false, reason: "invalid-model", message: "Worker handoff must inherit the current model.",
				...(inherited ? { retryAfterCorrection: "model" as const } : {}) };
		}
		const moved = await worker.transfer({ brief: result.brief, model: inherited, signal: worker.signal });
		if (!moved.ok) {
			appendHandoffAudit(deps.stateDir, { ...audit, event: "refuse", reason: moved.reason });
			return { ok: false, reason: moved.reason, message: "未转移任务绑定。先核查原租约和派发状态，按原约定回报，不自行派单。" };
		}
		appendHandoffAudit(deps.stateDir, { ...audit, event: "swapped", replacementSessionId: moved.sessionId,
			briefFile: moved.briefFile, kickoffMode: "pointer", modelSource: "inherited", promptFailed: !moved.delivered });
		return { ...moved, queued: true, provider: "taskboard", model, briefBytes: result.briefBytes };
	}

	let model: string | undefined;
	let modelSource: "explicit" | "inherited" | undefined;
	if (input.model !== undefined) {
		const target = parseHandoffModel(input.model);
		model = target ? `${target.provider}/${target.id}` : undefined;
		modelSource = "explicit";
		const failure = !target
			? { reason: "invalid-model", message: "Expected an exact provider/model ID for the handoff model." }
			: !hub && !ctx.modelRegistry?.getAvailable().some((available) => available.provider === target.provider && available.id === target.id)
				? { reason: "model-unavailable", message: `Handoff model ${model} is not available in Pi. Check /model or omit the model argument.` }
				: undefined;
		if (failure) {
			appendHandoffAudit(deps.stateDir, { event: "refuse", via, cwd: ctx.cwd, sessionId, reason: failure.reason, model });
			return { ok: false, ...failure, ...(!pending ? { retryAfterCorrection: "model" as const } : {}) };
		}
	} else if (hub && ctx.model && typeof ctx.model.provider === "string" && typeof ctx.model.id === "string") {
		// Hub 默认会选 settings.defaultModel，易静默换后端：省略 model 时继承父会话当前模型。
		const candidate = `${ctx.model.provider}/${ctx.model.id}`;
		if (parseHandoffModel(candidate)) {
			model = candidate;
			modelSource = "inherited";
		}
	}

	const briefFile = saveBrief(
		deps.briefDir,
		result.brief,
		{ sessionId, sessionFile: ctx.sessionManager?.getSessionFile?.(), cwd: ctx.cwd, goal: input.goal },
		new Date(runtime.now()),
	);
	// kickoff 形态在这里一次定死（两条通道 + hub 共用）：`pointer` 需要 brief 真的在盘上；
	// hub 端点不在本机时，路径对它那边的 pi 进程没意义 ⇒ 退回全文（`isLocalEndpoint`）。
	const pointerUsable = deps.config().kickoffMode === "pointer" && Boolean(briefFile) && (!hub || isLocalEndpoint(hub.endpoint.url));
	const kickoff = kickoffFor({
		mode: pointerUsable ? "pointer" : "full",
		brief: result.brief,
		goal: input.goal,
		briefFile,
	});
	const debounceBefore = deps.store.snapshot(ctx.cwd);
	// 去掉抖时钟：交接从这一刻开始（命令通道真正换手时会再盖一次，那次才是权威时刻）
	const stampedAt = runtime.now();
	deps.store.stamp(stampedAt, sessionId, ctx.cwd);
	if (hub) {
		// hub 通用路径：建新会话 + 投 kickoff +（非工具入口）HTTP abort 旧会话，本进程没有 pending。
		// 工具 execute 期间不能向 hub 请求 abort 自己：Pi RPC abort 要等当前工具返回、会话 idle，
		// 而工具正等这个 HTTP 请求 ⇒ 30s 互相等待。工具入口改为 stopOld:false，投递成功后同步
		// 请求本地 ctx.abort()（不等待 idle），由 agent_settled 审计确认结果。
		// hub 自己会加前缀（`【pi:handoff:kickoff】 # goal` + 来路），所以这里只发**正文**：
		// 指针模式下正文 `指针`（全文在盘上），否则仍是 brief 全文。
		const toolExecution = via === "tool";
		const relation = relationFor(input);
		const hubBrief = kickoff.mode === "pointer" && briefFile ? pointerBody(briefFile, result.briefBytes) : result.brief;
		const { posted, attempts, allBeforeKickoff } = await postHubWithRetry(
			hub.endpoint,
			{
				from: sessionId,
				cwd: ctx.cwd,
				brief: hubBrief,
				goal: input.goal,
				model,
				...(modelSource ? { modelSource } : {}),
				kind: input.kind,
				stopOld: !toolExecution,
				relation,
			},
			runtime.sleepFn,
		);
		let oldStop: HandoffOldStop = posted.ok ? (posted.oldStop ?? "not-requested") : "not-run";
		let stoppedOld = posted.ok ? posted.stoppedOld : undefined;
		let oldStopError = posted.ok ? posted.oldStopError : undefined;
		if (posted.ok && toolExecution) {
			// 投递已完成，旧会话终止是独立结果：本地 abort 是同步请求，不把「已请求」说成「已确认 idle」。
			stoppedOld = undefined;
			if (typeof ctx.abort === "function") {
				try {
					ctx.abort();
					oldStop = "local-abort-requested";
				} catch (error) {
					oldStop = "local-abort-failed";
					oldStopError = String((error as { message?: unknown })?.message ?? error);
				}
			} else {
				oldStop = "local-abort-unavailable";
			}
		}
		const auditModel = posted.ok ? (posted.model ?? (posted.modelFallback ? (posted.modelFallback.actual ?? undefined) : model)) : model;
		const clearedKeepAlive = posted.ok ? false : clearKeepAliveOnRefusal(ctx, `handoff-refused:${posted.reason}`);
		appendHandoffAudit(deps.stateDir, {
			event: posted.ok ? "dispatch" : "refuse",
			relation,
			via,
			cwd: ctx.cwd,
			sessionId,
			briefBytes: result.briefBytes,
			briefSource: composed.source,
			...humanAudit,
			briefFile,
			kickoffMode: kickoff.mode,
			kickoffBytes: Buffer.byteLength(kickoff.text, "utf8"),
			// 成功/拒收都带 goal：混合链下「这次想干什么」与「被哪条判据挡下」一样重要
			goal: clampGoal(input.goal),
			...(auditModel ? { model: auditModel } : {}),
			...(modelSource ? { modelSource } : {}),
			...(posted.ok && posted.modelFallback ? { modelFallback: posted.modelFallback } : {}),
			...(posted.ok
				? { provider: "hub", toSessionId: posted.id, parentId: posted.parentId ?? null, briefHash: posted.briefHash ?? null, dedupe: posted.dedupe, ...(typeof posted.createDedupe === "boolean" ? { createDedupe: posted.createDedupe } : {}), ...(typeof posted.promptDedupe === "boolean" ? { promptDedupe: posted.promptDedupe } : {}), oldStop, ...(typeof stoppedOld === "boolean" ? { stoppedOld } : {}), ...(oldStopError ? { oldStopError } : {}), attempts }
				: { provider: "hub", reason: posted.reason, retryable: posted.retryable, ...(posted.retryAfterMs === undefined ? {} : { retryAfterMs: posted.retryAfterMs }), ...(posted.sessionId ? { toSessionId: posted.sessionId } : {}), ...(posted.sessionCreated === true ? { sessionCreated: true } : {}), ...(posted.promptFailed === true ? { promptFailed: true } : {}), ...(posted.operationKey ? { operationKey: posted.operationKey } : {}), oldStop, attempts, clearedKeepAlive }),
		});
		if (!posted.ok) {
			// No kickoff or abort occurred: allow a corrected model (or default) to be retried immediately.
			const canRollback = allBeforeKickoff && deps.store.sameSessionAt(ctx.cwd, sessionId) === stampedAt;
			if (canRollback) {
				deps.store.stamp(debounceBefore.at, debounceBefore.fromSessionId, ctx.cwd);
			}
			// The same Hub error code can come from create *or* prompt. Never infer delivery from the code.
			const correctable = canRollback && ["invalid-model", "model-unavailable", "model-not-applied", "model-unsupported"].includes(posted.reason);
			return {
				ok: false,
				reason: posted.reason,
				message: posted.message,
				briefFile,
				...(correctable ? { retryAfterCorrection: "model" as const } : {}),
				...(posted.sessionId ? { sessionId: posted.sessionId } : {}),
				...(posted.sessionCreated === true ? { sessionCreated: true } : {}),
				...(posted.promptFailed === true ? { promptFailed: true } : {}),
				...(posted.operationKey ? { operationKey: posted.operationKey } : {}),
			};
		}
		return {
			ok: true,
			briefBytes: result.briefBytes,
			briefFile,
			queued: true,
			provider: "hub",
			sessionId: posted.id,
			parentId: posted.parentId ?? null,
			dedupe: posted.dedupe,
			...(typeof posted.createDedupe === "boolean" ? { createDedupe: posted.createDedupe } : {}),
			...(typeof posted.promptDedupe === "boolean" ? { promptDedupe: posted.promptDedupe } : {}),
			...(posted.operationKey ? { operationKey: posted.operationKey } : {}),
			...(auditModel ? { model: auditModel } : {}),
			...(modelSource ? { modelSource } : {}),
			...(posted.modelFallback ? { modelFallback: posted.modelFallback } : {}),
			oldStop,
			...(typeof stoppedOld === "boolean" ? { stoppedOld } : {}),
			...(oldStopError ? { oldStopError } : {}),
		};
	}
	runtime.setPending({
		brief: result.brief,
		goal: input.goal,
		model,
		kind: input.kind,
		seq: runtime.nextSeq(),
		cwd: ctx.cwd,
		briefFile,
		kickoff: kickoff.text,
		kickoffMode: kickoff.mode,
		debounceBefore,
	});
	runtime.arm(ctx.cwd);
	appendHandoffAudit(deps.stateDir, {
		event: "dispatch",
		via,
		cwd: ctx.cwd,
		sessionId,
		briefBytes: result.briefBytes,
		briefSource: composed.source,
		...humanAudit,
		briefFile,
		kickoffMode: kickoff.mode,
		kickoffBytes: Buffer.byteLength(kickoff.text, "utf8"),
		goal: clampGoal(input.goal),
		model,
	});
	return { ok: true, briefBytes: result.briefBytes, briefFile, queued: true };
}
