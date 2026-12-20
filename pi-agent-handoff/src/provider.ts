/**
 * 交接的**进程内服务**：谁都可以在这里问「能不能交棒」，也可以直接交棒，不必再复制一份门槛、
 * 也不必自己拿字符串派发 `/handoff-new` 再猜结果。
 *
 * 为什么需要它（2026-12-10 的交接解耦审查：交接实现散在触发器里，能力/结果都靠猜）：
 * 交接的实现在 pi-auto 里散成四份（能力猜测、brief 合成、pending 状态机、换手确认），两边各自记
 * 同一个操作的状态；rpc 会话里「命令在、换不了手」被判成可用，于是派发 → 拒收 → 重试 → 再拒收。
 * 现在把「能不能 + 怎么做 + 结果」收在本包，触发器只保留「何时」。
 *
 * 对外只暴露一个对象，挂在 `globalThis[Symbol.for("pi.handoff.provider")]`：
 *   capability(ctx)  → 现在能不能交棒（结构门不带 retryAt，时间窗带）
 *   submit(ctx,input)→ 直接交棒：合成/校验 brief、归档、去掉抖时钟、置 pending；
 *                      本扩展的 `agent_settled` 会把 `/handoff-new` 派给自己，换手的成败由命令通道落审计。
 *
 * 为什么用全局符号而不是 `import`：两个包各自是 npm 包，谁也**不该**硬依赖谁（没装交接插件时 pi-auto
 * 仍要能收工/提醒）。查找失败 = 没有交接能力，调用方退化成「写 brief + off」。
 * 将来的 provider（例如 hub 侧「建新会话 + 投 kickoff」的服务）注册同一个符号即可，调用方不用改。
 */
import { clearKeepAliveState, getAutoControl } from "pi-auto-core";

import { appendHandoffAudit, clampGoal } from "./audit-log.ts";
import { MAX_BRIEF_BYTES, saveBrief } from "./brief.ts";
import { closingSection, mechanicalBrief, mergeHumanSection, renewBrief, unclosedItems } from "./brief-compose.ts";
import type { FactsExec, RenewFacts } from "./brief-compose.ts";
import type { HandoffConfig } from "./config.ts";
import { capability as capabilityOf, submit as submitOf } from "./handoff-api.ts";
import type { HandoffCapability, HandoffRefusalReason } from "./handoff-api.ts";
import { hubCapability, hubManaged, hubSubmit, isLocalEndpoint, relationFor, resolveHubEndpoint } from "./providers/hub.ts";
import type { HubCapability, HubEndpoint, HubRelation } from "./providers/hub.ts";
import type { LastHandoffStore } from "./last-handoff.ts";
import { kickoffFor, pointerBody } from "./brief.ts";

/** 全局注册键：`Symbol.for` 保证跨模块实例（同一进程里各方 import 路径不同也算同一个键）。 */
export const HANDOFF_PROVIDER_KEY = Symbol.for("pi.handoff.provider");

/**
 * 交接 provider 契约版本（规范名，2026-12-14 统一口径 `<面>_API_VERSION`）。
 * 注册（本文件 `createHandoffProvider()`）与消费方（`pi-auto` 的 handoff-bridge，镜像常量
 * `HANDOFF_PROVIDER_API_VERSION`）都必须指它：改版本 = 改对外契约，失配时消费方报
 * `version-mismatch:<got>:<want>`（升级前是静默降级成「没装」）。
 */
export const HANDOFF_API_VERSION = 1;

/** 待派发的交棒。`seq` 是代际号：旧兜底回调只处理自己那一代。 */
export interface PendingHandoff {
	brief: string;
	goal?: string;
	kind: HandoffKind;
	seq: number;
	cwd: string;
	briefFile?: string;
	/**
	 * 这一份交接**已经算好的 kickoff 消息**（指针模式 = 短指针，全文模式 = 全文）：
	 * pending 是「brief 已经定型」的时刻，kickoff 的形态不该到命令通道再判一次（两条通道各判一次必漂）。
	 * `undefined` = 命令通道按自己的入口（手敲的 brief）现场合成。
	 */
	kickoff?: string;
	/** 与 `kickoff` 配套的形态（只进审计：`pointer` = 只发了路径，`full` = 全文注入）。 */
	kickoffMode?: "pointer" | "full";
	/** 置位前的 `last-handoff.json` 快照：换手被取消/超时要连去抖时钟一起回滚（见 `rollback`）。 */
	debounceBefore: { at: number; fromSessionId?: string };
}

export type HandoffKind = "tool" | "renew" | "auto" | "relay";

/** `submit` 的入参：三选一决定 brief 从哪来。 */
export type HandoffSubmitInput = {
	kind: HandoffKind;
	/** 现成的 brief（tool 路径、调用方自己写好时用）。非空时优先于 `done/todo/human`。 */
	brief?: string;
	goal?: string;
	/**
	 * 入口来源（只进审计的 `via`）：`tool` = `session_handoff` 工具，`auto` = 触发器（pi-auto）。
	 * 缺省按 kind 推：`tool` ⇒ `tool`，其余 ⇒ `auto`。为什么独立于 kind：`session_handoff` 也会
	 * 用 `kind:"renew"` 交棒，那时 brief 是合成的、入口仍是工具。
	 */
	via?: "tool" | "auto";
	/** `kind:"renew"`：按完成语义拼 brief 的三段事实。 */
	done?: string;
	todo?: string;
	human?: string;
	/** `kind:"auto"`：到线自动交接用的读数（只进 brief 标题）。 */
	percent?: number;
	threshold?: number;
	/**
	 * 调用方自己的「本轮已交接过」预算（tool 通道）。provider 不管这个预算，只把它并入判据，
	 * 因为它是「同一轮不许交两次」这条门的一部分，两边各判一次必然漂移。
	 */
	usedThisRun?: boolean;
	/** 显式验收标准（可执行命令/期望/可核实指针），写进 brief 的验收章节。 */
	acceptance?: string;
	/**
	 * Q8c（DECISIONS-R2）：显式关系分流；**永远优先于 `kind`**（`kind:"relay"` 不会覆盖它）。
	 * 不传时由 `relationFor` 推导：`kind:"relay"` ⇒ `relay`，其余 ⇒ `handoff`（旧行为不变）。
	 */
	relation?: HubRelation;
};

export type HandoffSubmitResult =
	| { ok: true; briefBytes: number; briefFile?: string; queued: true; provider?: "tui" | "hub" }
	/**
	 * 拒收原因：本包判据用 `HandoffRefusalReason` 的词表；hub 路径会带上 hub 错误码映射后的值
	 * （`old-busy`/`prompt-rejected`/`same-session`/`hub-unreachable`…），所以这里是宽 string ——
	 * 调用方只把它写进审计与提示，不按字符串分支。
	 */
	| { ok: false; reason: string; message: string; briefFile?: string };

export interface HandoffProvider {
	version: 1;
	/**
	 * 现在能不能交棒（不产生副作用）。
	 * 允许返回 Promise：hub provider 要 `GET /v1/handoff` 才知道能力；调用方一律 `await`（对同步值也成立）。
	 */
	capability(ctx: HandoffCallerContext): HandoffCapability | Promise<HandoffCapability>;
	/**
	 * 直接交棒：校验 + 归档 + 去掉抖时钟 + 置 pending（TUI）或 `POST /v1/handoff`（hub）。
	 * hub 路径是原子的，没有 pending；旧会话由 hub abort（`stopOld:true`）。
	 */
	submit(ctx: HandoffCallerContext, input: HandoffSubmitInput): HandoffSubmitResult | Promise<HandoffSubmitResult>;
	/** 供本扩展的命令通道（`/handoff-new` 的 replay 判定与回滚）。 */
	pending(): PendingHandoff | undefined;
	take(): PendingHandoff | undefined;
	/** 回滚（换手被取消/超时）：把 pending 放回去并重新挂兜底。 */
	restore(pending: PendingHandoff | undefined): void;
	/** 回滚到这次尝试之前：pending + 去抖时钟（含 `fromSessionId`）一起还原，让「马上重试」不是空话。 */
	rollback(pending: PendingHandoff | undefined): void;
	/** 丢掉 pending（新的一轮开始 / 会话结束 / 兜底超时）。 */
	clear(reason: string, cwd?: string): void;
}

/**
 * 只用到这几个成员的宿主上下文（结构性类型）：本包不依赖宿主别处的形状，
 * 调用方（pi-auto）把自己的 ctx 直接传进来即可。
 */
export interface HandoffCallerContext {
	mode: string;
	cwd: string;
	sessionManager?: { getSessionId?: () => string | undefined; getSessionFile?: () => string | undefined };
	ui?: { notify?: (message: string, kind?: "warning" | "info" | "error") => void };
}

export interface ProviderDeps {
	store: LastHandoffStore;
	briefDir: string;
	stateDir: string;
	config: () => HandoffConfig;
	/** 子进程判据（宿主 env），由入口注入以便测试。 */
	child?: () => boolean;
	/** pending 悬挂兜底（默认 60 s；`PI_AGENT_HANDOFF_PENDING_MS`）。 */
	pendingMs?: number;
	/** 注入时间源（测试）。 */
	now?: () => number;
	/** 注入 git 采集（测试）；不注入时两个 brief 合成函数用自己的默认实现。 */
	factsExec?: FactsExec;
	/** hub provider 的探测（测试可注入 env/fetch/TTL；生产走 process.env + 全局 fetch）。 */
	env?: NodeJS.ProcessEnv;
	fetchImpl?: Parameters<typeof hubCapability>[1];
	/** hub 能力探测的缓存时长（默认 60 s；0 = 每次都问，测试用）。 */
	hubProbeTtlMs?: number;
	/** 可重试错误的退避等待（测试注入；默认 setTimeout）。 */
	sleep?: (ms: number) => Promise<void>;
}

/** pending 悬挂兜底的默认窗口：`agent_settled` 没来（宿主 abort / 崩溃路径）时别把 pending 永远挂着。 */
export const DEFAULT_PENDING_MS = 60_000;

function pendingWindow(deps: ProviderDeps): number {
	if (deps.pendingMs !== undefined) return deps.pendingMs;
	const raw = String(process.env.PI_AGENT_HANDOFF_PENDING_MS ?? "").trim();
	const n = Number(raw);
	// `Number("") === 0`：未设置必须回落默认，不能静默变成「零窗口」
	return raw === "" || !Number.isFinite(n) || n <= 0 ? DEFAULT_PENDING_MS : n;
}

export function createHandoffProvider(deps: ProviderDeps): HandoffProvider {
	const now = () => (deps.now ? deps.now() : Date.now());
	let pending: PendingHandoff | undefined;
	let seq = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const disarm = () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	};

	const facts = (ctx: HandoffCallerContext, usedThisRun?: boolean) => {
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
		return {
			mode: ctx.mode,
			child: deps.child ? deps.child() : false,
			sessionId,
			cwd: ctx.cwd,
			now: now(),
			minBriefChars: deps.config().minBriefChars,
			lastHandoffAt: deps.store.clock(ctx.cwd),
			sameSessionAt: deps.store.sameSessionAt(ctx.cwd, sessionId),
			usedThisRun: Boolean(usedThisRun),
		};
	};

	/** pending 的兜底：到点还挂着 ⇒ 清掉并留审计（不静默）。 */
	const arm = (cwd: string) => {
		disarm();
		const window = pendingWindow(deps);
		timer = setTimeout(() => {
			timer = undefined;
			const lost = pending;
			if (!lost) return;
			pending = undefined;
			appendHandoffAudit(deps.stateDir, {
				event: "refuse",
				via: "auto",
				reason: "pending-lost",
				cwd,
				briefBytes: Buffer.byteLength(lost.brief, "utf8"),
			});
		}, window);
		// 不让兜底计时器把进程留住（后台 pi 会话退出时不该等 60 s）
		(timer as unknown as { unref?: () => void }).unref?.();
	};

	const env = deps.env ?? process.env;
	const sleepFn = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	/** Q8：失败/拒收路径自查自清 keepAlive（优先 pi-auto 控制面；否则核心状态写口）。 */
	const clearKeepAliveOnRefusal = (ctx: HandoffCallerContext, note: string): boolean => {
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
	};
	let hubCache: { at: number; endpoint: HubEndpoint; cap: HubCapability } | undefined;
	const hubTtl = deps.hubProbeTtlMs ?? 60_000;

	/**
	 * hub provider 探活：只在「hub 代管 + 非 TUI」时才值得问（TUI 会话有自己的换会话路径）。
	 * 结果缓存 `hubTtl`（默认 60 s）：settle 会反复调 `capability`，每次都发 HTTP 太吵。
	 * 端点不存在/401/坏 JSON ⇒ `undefined`，调用方退回 `not-tui` 的明确失败。
	 */
	const hubReady = async (ctx: HandoffCallerContext): Promise<{ endpoint: HubEndpoint; cap: HubCapability } | undefined> => {
		if (String(ctx.mode ?? "").trim() === "tui") return undefined;
		if (!hubManaged(env)) return undefined;
		if (hubCache && now() - hubCache.at < hubTtl) return hubCache;
		const endpoint = resolveHubEndpoint(env);
		if (!endpoint) return undefined;
		const cap = await hubCapability(endpoint, deps.fetchImpl);
		if (!cap) return undefined;
		hubCache = { at: now(), endpoint, cap };
		return hubCache;
	};

	/** brief 从哪来（进审计 `briefSource`）：写好的 / 按 done·todo·human 合成 / 到线机械。 */
	const compose = (ctx: HandoffCallerContext, input: HandoffSubmitInput): { brief: string; source: "written" | "renew" | "mechanical" } => {
		const exec = deps.factsExec;
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
		// 自动收尾段（验收标准 + taskboard 快照 + 未收尾项）附在 brief 末尾；短 brief 仍先按原长撞最小长度门，
		// 否则自动附加的模板文字会把一段空话「凑够」40 字符。
		const withClosing = (base: string): string => {
			if (!base || base.length < deps.config().minBriefChars) return base;
			return `${base}\n\n${closingSection(ctx.cwd, exec, input.acceptance, base)}`;
		};
		if (input.brief && input.brief.trim()) {
			// 手写 brief 与 human 同时给：human 并入 `## 卡人的项（不要再试，等用户）`（正文已有该节则不重复）。
			return { brief: withClosing(mergeHumanSection(input.brief.trim(), input.human)), source: "written" };
		}
		if (input.kind === "renew") {
			const renewal: RenewFacts = {
				done: String(input.done ?? "").trim() || "（调用方没写：按下面的单一出处自己核实）",
				todo: input.todo,
				human: input.human,
			};
			return { brief: withClosing(renewBrief(ctx.cwd, sessionId, renewal, exec)), source: "renew" };
		}
		// `kind:"tool"` 没给 brief ⇒ 原样交空串：让 submit 报 `no-brief`（工具三个参数都空时就是这个形状）。
		if (input.kind === "tool") return { brief: "", source: "written" };
		return {
			brief: withClosing(mechanicalBrief(ctx.cwd, sessionId, Number(input.percent ?? 0), Number(input.threshold ?? 0), exec)),
			source: "mechanical",
		};
	};

	return {
		version: HANDOFF_API_VERSION,

		async capability(ctx): Promise<HandoffCapability> {
			const cap = capabilityOf(facts(ctx));
			if (cap.available) return cap;
			// rpc 会话：hub 的代管交接服务可能还在（`GET /v1/handoff` 200 ⇒ 能力翻转）。
			if (cap.reason !== "not-tui") return cap;
			const hub = await hubReady(ctx);
			if (!hub) return cap;
			return {
				available: true,
				mode: hub.cap.mode ?? "rpc",
				provider: hub.cap.provider ?? "hub",
				minBriefChars: hub.cap.minBriefChars ?? facts(ctx).minBriefChars,
				maxBriefBytes: hub.cap.maxBriefBytes ?? MAX_BRIEF_BYTES,
				debounceRemainingMs: 0,
			};
		},

		async submit(ctx, input): Promise<HandoffSubmitResult> {
			const composed = compose(ctx, input);
			const brief = composed.brief;
			// 入口来源独立于 kind：`session_handoff` 用 kind:"renew" 交棒时 via 仍是 tool。
			const via = input.via ?? (input.kind === "tool" ? "tool" : "auto");
			const sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
			const humanProvided = Boolean(String(input.human ?? "").trim());
			const humanAudit = humanProvided ? { humanProvided: true } : {};
			const baseFacts = facts(ctx, input.usedThisRun);
			// hub 代管 + rpc：能力来自 `GET /v1/handoff`，提交走 `POST /v1/handoff`（原子）。
			const hub = await hubReady(ctx);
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
			const result = submitOf(hub ? { ...baseFacts, mode: "tui" } : baseFacts, { brief });
			if (!result.ok) {
				// 结构性不可用（子进程 / 非 TUI）：brief 本身是好的，拒收也要保住它 —— 事后能人工接手。
				const structural = result.reason === "child-process" || result.reason === "not-tui";
				const briefFile = structural
					? saveBrief(deps.briefDir, brief, { sessionId, sessionFile: ctx.sessionManager?.getSessionFile?.(), cwd: ctx.cwd, goal: input.goal }, new Date(now()))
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
				new Date(now()),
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
			deps.store.stamp(now(), sessionId, ctx.cwd);
			if (hub) {
				// 原子路径：建新会话 + 投 kickoff +（stopOld）abort 旧会话，全在 hub 侧完成，本进程没有 pending。
				// hub 自己会加前缀（`【pi:handoff:kickoff】 # goal` + 来路），所以这里只发**正文**：
				// 指针模式下正文 `指针`（全文在盘上），否则仍是 brief 全文。
				const hubBrief = kickoff.mode === "pointer" && briefFile ? pointerBody(briefFile, result.briefBytes) : result.brief;
				// Q8：429/5xx/hub-unreachable 有限退避（最多 3 次重试，尊重 retryAfterMs）；400/409/门禁即时清 keepAlive。
				let posted: Awaited<ReturnType<typeof hubSubmit>> | undefined;
				let attempts = 0;
				for (let retry = 0; retry <= 3; retry += 1) {
					attempts += 1;
					posted = await hubSubmit(hub.endpoint, {
						from: sessionId,
						cwd: ctx.cwd,
						brief: hubBrief,
						goal: input.goal,
						kind: input.kind,
						stopOld: true,
						// Q8c：按 kind 推导 relation（显式 input.relation 优先；无 relay 调用方时恒 handoff）。
						relation: relationFor({ kind: input.kind, relation: input.relation }),
					});
					if (posted.ok) break;
					const retryableStatus = posted.status === 429 || (typeof posted.status === "number" && posted.status >= 500) || posted.reason === "hub-unreachable";
					if (!posted.retryable || !retryableStatus || retry >= 3) break;
					const waitMs = Math.min(Math.max(posted.retryAfterMs ?? 250 * 2 ** retry, 0), 30_000);
					if (waitMs > 0) await sleepFn(waitMs);
				}
				if (!posted) posted = { ok: false, reason: "hub-unreachable", message: "no handoff attempt made", retryable: false };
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
			pending = {
				brief: result.brief,
				goal: input.goal,
				kind: input.kind,
				seq: ++seq,
				cwd: ctx.cwd,
				briefFile,
				kickoff: kickoff.text,
				kickoffMode: kickoff.mode,
				debounceBefore,
			};
			arm(ctx.cwd);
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
		},

		pending: () => pending,

		take() {
			const taken = pending;
			pending = undefined;
			disarm();
			return taken;
		},

		restore(next) {
			pending = next;
			if (next) arm(next.cwd);
			else disarm();
		},

		rollback(next) {
			if (!next) {
				pending = undefined;
				disarm();
				return;
			}
			deps.store.stamp(next.debounceBefore.at, next.debounceBefore.fromSessionId, next.cwd);
			pending = next;
			arm(next.cwd);
		},

		clear(reason, cwd) {
			const lost = pending;
			pending = undefined;
			disarm();
			if (!lost) return;
			appendHandoffAudit(deps.stateDir, {
				event: "refuse",
				via: "auto",
				reason,
				cwd,
				briefBytes: Buffer.byteLength(lost.brief, "utf8"),
			});
		},
	};
}

/** 注册/注销全局 provider（入口调用；测试可传入自定义 global）。 */
type ProviderRegistry = { [HANDOFF_PROVIDER_KEY]?: HandoffProvider };

/** 注册/注销全局 provider（入口调用；测试可传入自定义 registry）。 */
export function registerHandoffProvider(provider: HandoffProvider | undefined, target: ProviderRegistry = globalThis as ProviderRegistry): void {
	if (provider) target[HANDOFF_PROVIDER_KEY] = provider;
	else delete target[HANDOFF_PROVIDER_KEY];
}

/** 查找 provider：没装/版本不认识 ⇒ `undefined`（调用方退化成「写 brief + off」）。 */
export function lookupHandoffProvider(target: ProviderRegistry = globalThis as ProviderRegistry): HandoffProvider | undefined {
	const found = target[HANDOFF_PROVIDER_KEY];
	return found && found.version === HANDOFF_API_VERSION ? found : undefined;
}

export { MAX_BRIEF_BYTES };
