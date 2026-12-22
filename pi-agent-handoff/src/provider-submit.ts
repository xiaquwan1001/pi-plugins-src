/**
 * 交接 provider 的提交/重试/错误清理 helper（`createHandoffProvider` 闭包之外的纯逻辑段）。
 *
 * 为什么单独成文件：`provider.ts` 的 `createHandoffProvider()` 只做「状态 + 装配」——
 * pending 定时器、hub 探活缓存、capability 与 pending 生命周期留在闭包里；本文件承接 submit 的
 * 编排（brief 合成 → 校验 → 归档 → hub 重试或本地 pending）与失败后的 keepAlive 清理，
 * 让闭包保持薄装配，也方便单测直接锁定重试/清理口径。
 */
import { clearKeepAliveState, getAutoControl } from "pi-auto-core";

import { appendHandoffAudit, clampGoal } from "./audit-log.ts";
import { MAX_BRIEF_BYTES, kickoffFor, pointerBody, saveBrief } from "./brief.ts";
import { unclosedItems } from "./brief-compose.ts";
import { submit as submitOf } from "./handoff-api.ts";
import type { HandoffFacts } from "./handoff-api.ts";
import { evaluateTargetGate, targetFacts } from "./target-config.ts";
import { hubModelControlGate, hubSubmit, isLocalEndpoint, relationFor } from "./providers/hub.ts";
import type { HubCapability, HubEndpoint, HubSubmitInput, HubSubmitResult } from "./providers/hub.ts";
import type {
	HandoffCallerContext,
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

/** Q8：失败/拒收路径自查自清 keepAlive（优先 pi-auto 控制面；否则核心状态写口）。 */
export function clearKeepAliveOnRefusal(ctx: HandoffCallerContext, note: string): boolean {
	try {
		const control = getAutoControl();
		if (control?.clearKeepAlive?.(ctx, note)) return true;
	} catch {
		/* 控制面异常则回落共享状态写口 */
	}
	try {
		const sessionId = ctx.sessionManager?.getSessionId?.();
		return clearKeepAliveState({ pid: process.pid, sessionId: sessionId || undefined, note });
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
): Promise<{ posted: HubSubmitResult; attempts: number }> {
	let posted: HubSubmitResult | undefined;
	let attempts = 0;
	for (let retry = 0; retry <= 3; retry += 1) {
		attempts += 1;
		posted = await hubSubmit(endpoint, input);
		if (posted.ok) break;
		const retryableStatus =
			posted.status === 429 || (typeof posted.status === "number" && posted.status >= 500) || posted.reason === "hub-unreachable";
		if (!posted.retryable || !retryableStatus || retry >= 3) break;
		const waitMs = Math.min(Math.max(posted.retryAfterMs ?? 250 * 2 ** retry, 0), 30_000);
		if (waitMs > 0) await sleepFn(waitMs);
	}
	if (!posted) posted = { ok: false, reason: "hub-unreachable", message: "no handoff attempt made", retryable: false };
	return { posted, attempts };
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
	// hub 代管 + rpc：能力来自 `GET /v1/handoff`，提交走 `POST /v1/handoff`（原子）。
	const hub = await runtime.hubReady(ctx);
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
	// hub 路径把「结构门」换成交接服务本身（`not-tui` 不再否决）；brief 门仍按本包口径先判，
	// 结构/预算理由则由下面的 hub 门抢先说话（§6.1 门序：hub 门在结构/预算之前）。
	const result = submitOf(hub ? { ...baseFacts, mode: "tui" } : baseFacts, { brief });
	// 目标门（ticket 04 / spec §6.1，additive）：submit 时捕获「这次会话正在跑的 model + 有效
	// 思考级别」作为继承目标（spec §4）；显式 `model`/`thinking` 覆盖**只替换该维**（§6.3 优先级：
	// explicit > inherit），未设维度仍走继承。门次序「brief first, environment later」：submitOf 把
	// brief 门 / 结构门 / 预算窗门 bundled 在一起，拒收理由决定谁先说话 —— brief 理由 ⇒ brief 门赢
	// （today 口径不变）；结构/预算窗理由 ⇒ brief 已过，目标门必须先说话（否则 rpc 会话里坏
	// thinking 会报 not-tui，调用方改完 thinking 还得再撞一次）。校验全走纯层 `evaluateTargetGate`
	//（固定次序 config-unavailable → thinking-invalid → model-unknown → model-no-auth；注册表事实
	// 来自本地 `ctx.modelRegistry` + `ctx.scopedModels`，**无网络调用**）。
	// hub 路径：替换会话由 hub 侧拉起，本地注册表事实决定不了它的配置能力 ⇒ model 维校验只在
	// 本地路径跑，hub 门接管（合并进来的 hub 测试钉死：hub + 显式覆盖 ⇒ hub-model-unsupported，
	// 不是 model-unknown）；config-unavailable / thinking-invalid 是调用方自身的合法性校验，
	// 与路径无关，仍在 hub 门之前。拒收零状态变更：不落 brief、不盖去抖时钟、无 pending。
	const gateFacts = hub ? undefined : targetFacts(ctx);
	const targetGate = evaluateTargetGate({
		capture: { model: ctx.model, thinkingLevel: ctx.thinkingLevel },
		model: hub ? undefined : input.model,
		thinking: input.thinking,
		registry: gateFacts?.registry,
		scoped: gateFacts?.scoped,
	});
	const briefRefusal = !result.ok && ["no-brief", "brief-too-short", "brief-too-large"].includes(result.reason);
	if (!targetGate.ok && !briefRefusal) {
		const clearedKeepAlive = clearKeepAliveOnRefusal(ctx, `handoff-refused:${targetGate.reason}`);
		appendHandoffAudit(deps.stateDir, {
			event: "refuse",
			via,
			reason: targetGate.reason,
			cwd: ctx.cwd,
			sessionId,
			briefBytes: result.briefBytes,
			briefSource: composed.source,
			...humanAudit,
			clearedKeepAlive,
		});
		return { ok: false, reason: targetGate.reason, message: targetGate.message };
	}
	// hub 严格拒收门（spec §8；决策 R2-Q4/R3-Q1 选项 A）＝ §6.1 target 门的终点：排在纯目标门之后、
	// 结构/预算门之前 —— hub 交接同时撞上结构/预算门时，hub 理由优先（结局同样是拒收，只是报出的
	// reason 按 §6.1 取 hub 的）。r1 契约无法验证配置保持 ⇒ **任何** hub 交接在替换前拒收（含纯
	// inherit-only 与显式覆盖 —— 门不区分两者，同一个 reason），零状态变更：不落 brief、不盖去抖
	// 时钟、无 pending、不发 POST（hub submit 保持原子：hub 失败 ⇒ 无本地 pending；拒收连 hub 往返
	// 都没有）。brief 拒收仍然优先（§6.1 brief 门在最前）：`briefRefusal` 守卫在此。目标门已在上面
	// 评过（config-unavailable / thinking-invalid 先于本门 —— 调用方自身的合法性校验与路径无关）；
	// model 维的本地注册表校验不适用于 hub 路径（替换会话由 hub 侧拉起），本门就是 hub 路径的目标门
	// 终点。门本体与 r2 解禁条件（capability 协商 **且** hub 侧传输+应用+验证）见 `providers/hub.ts` 注释。
	if (hub && !briefRefusal) {
		const gate = hubModelControlGate(hub.cap);
		if (!gate.ok) {
			const clearedKeepAlive = clearKeepAliveOnRefusal(ctx, `handoff-refused:${gate.reason}`);
			appendHandoffAudit(deps.stateDir, {
				event: "refuse",
				via,
				reason: gate.reason,
				cwd: ctx.cwd,
				sessionId,
				briefBytes: result.briefBytes,
				briefSource: composed.source,
				...humanAudit,
				clearedKeepAlive,
			});
			return { ok: false, reason: gate.reason, message: gate.message };
		}
	}
	if (!result.ok) {
		// 结构性不可用（子进程 / 非 TUI）或预算窗挡下：brief 本身是好的，拒收也要保住它 —— 事后能人工接手。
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
		return { ok: false, reason: result.reason, message: result.message, briefFile };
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
	deps.store.stamp(runtime.now(), sessionId, ctx.cwd);
	if (hub) {
		// 原子路径：建新会话 + 投 kickoff +（stopOld）abort 旧会话，全在 hub 侧完成，本进程没有 pending。
		// hub 自己会加前缀（`【pi:handoff:kickoff】 # goal` + 来路），所以这里只发**正文**：
		// 指针模式下正文 `指针`（全文在盘上），否则仍是 brief 全文。
		const hubBrief = kickoff.mode === "pointer" && briefFile ? pointerBody(briefFile, result.briefBytes) : result.brief;
		const { posted, attempts } = await postHubWithRetry(
			hub.endpoint,
			{
				from: sessionId,
				cwd: ctx.cwd,
				brief: hubBrief,
				goal: input.goal,
				kind: input.kind,
				stopOld: true,
				// Q8c：按 kind 推导 relation（显式 input.relation 优先；无 relay 调用方时恒 handoff）。
				relation: relationFor({ kind: input.kind, relation: input.relation }),
			},
			runtime.sleepFn,
		);
		const clearedKeepAlive = posted.ok ? false : clearKeepAliveOnRefusal(ctx, `handoff-refused:${posted.reason}`);
		appendHandoffAudit(deps.stateDir, {
			event: posted.ok ? "dispatch" : "refuse",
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
			...(posted.ok
				? { provider: "hub", toSessionId: posted.id, parentId: posted.parentId ?? null, briefHash: posted.briefHash ?? null, dedupe: posted.dedupe, attempts }
				: { provider: "hub", reason: posted.reason, retryable: posted.retryable, ...(posted.retryAfterMs === undefined ? {} : { retryAfterMs: posted.retryAfterMs }), attempts, clearedKeepAlive }),
		});
		if (!posted.ok) return { ok: false, reason: posted.reason, message: posted.message, briefFile };
		return { ok: true, briefBytes: result.briefBytes, briefFile, queued: true, provider: "hub" };
	}
	runtime.setPending({
		brief: result.brief,
		goal: input.goal,
		kind: input.kind,
		seq: runtime.nextSeq(),
		cwd: ctx.cwd,
		briefFile,
		kickoff: kickoff.text,
		kickoffMode: kickoff.mode,
		// 目标盖进 pending（spec §5.3）：命令通道换手时把它盖进 last-handoff.json，替换侧
		// session_start 读出并应用+验证。submit 时捕获/校验（绝不到派发再读）；每维带
		// provenance（`explicit` = 本次显式覆盖，`inherit` = 继承本会话 —— ticket 04）。
		// 三元只过类型关：上面的守卫（目标拒收 + brief 拒收先出口）保证此处必 ok，false 支不可达。
		target: targetGate.ok ? targetGate.target : undefined,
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
	});
	return { ok: true, briefBytes: result.briefBytes, briefFile, queued: true };
}
