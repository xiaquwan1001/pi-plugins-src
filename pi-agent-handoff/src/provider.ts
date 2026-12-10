/**
 * 交接的**进程内服务**：谁都可以在这里问「能不能交棒」，也可以直接交棒，不必再复制一份门槛、
 * 也不必自己拿字符串派发 `/handoff-new` 再猜结果。
 *
 * 为什么需要它（2026-12-10 审查 `pi-plugins/.pi/plans/pi-auto-handoff-decoupling/AUDIT.md`）：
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
import { appendHandoffAudit } from "./audit-log.ts";
import { MAX_BRIEF_BYTES, saveBrief } from "./brief.ts";
import { mechanicalBrief, renewBrief } from "./brief-compose.ts";
import type { FactsExec, RenewFacts } from "./brief-compose.ts";
import type { HandoffConfig } from "./config.ts";
import { capability as capabilityOf, submit as submitOf } from "./handoff-api.ts";
import type { HandoffCapability, HandoffRefusalReason } from "./handoff-api.ts";
import type { LastHandoffStore } from "./last-handoff.ts";

/** 全局注册键：`Symbol.for` 保证跨模块实例（同一进程里各方 import 路径不同也算同一个键）。 */
export const HANDOFF_PROVIDER_KEY = Symbol.for("pi.handoff.provider");

/** 待派发的交棒。`seq` 是代际号：旧兜底回调只处理自己那一代。 */
export interface PendingHandoff {
	brief: string;
	goal?: string;
	kind: HandoffKind;
	seq: number;
	cwd: string;
	briefFile?: string;
	/** 置位前的 `last-handoff.json` 快照：换手被取消/超时要连去抖时钟一起回滚（见 `rollback`）。 */
	debounceBefore: { at: number; fromSessionId?: string };
}

export type HandoffKind = "tool" | "renew" | "auto";

/** `submit` 的入参：三选一决定 brief 从哪来。 */
export type HandoffSubmitInput = {
	kind: HandoffKind;
	/** 现成的 brief（tool 路径、调用方自己写好时用）。 */
	brief?: string;
	goal?: string;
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
};

export type HandoffSubmitResult =
	| { ok: true; briefBytes: number; briefFile?: string; queued: true }
	| { ok: false; reason: HandoffRefusalReason; message: string; briefFile?: string };

export interface HandoffProvider {
	version: 1;
	/** 现在能不能交棒（不产生副作用）。 */
	capability(ctx: HandoffCallerContext): HandoffCapability;
	/** 直接交棒：校验 + 归档 + 去掉抖时钟 + 置 pending；本扩展在 `agent_settled` 派发。 */
	submit(ctx: HandoffCallerContext, input: HandoffSubmitInput): HandoffSubmitResult;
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

	const compose = (ctx: HandoffCallerContext, input: HandoffSubmitInput): string => {
		if (input.brief && input.brief.trim()) return input.brief.trim();
		const exec = deps.factsExec;
		const sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
		if (input.kind === "renew") {
			const renewal: RenewFacts = {
				done: String(input.done ?? "").trim() || "（调用方没写：按下面的单一出处自己核实）",
				todo: input.todo,
				human: input.human,
			};
			return renewBrief(ctx.cwd, sessionId, renewal, exec);
		}
		return mechanicalBrief(ctx.cwd, sessionId, Number(input.percent ?? 0), Number(input.threshold ?? 0), exec);
	};

	return {
		version: 1,

		capability(ctx) {
			return capabilityOf(facts(ctx));
		},

		submit(ctx, input) {
			const brief = compose(ctx, input);
			const sessionId = ctx.sessionManager?.getSessionId?.() ?? "unknown";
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
			const result = submitOf(facts(ctx, input.usedThisRun), { brief });
			if (!result.ok) {
				// 结构性不可用（子进程 / 非 TUI）：brief 本身是好的，拒收也要保住它 —— 事后能人工接手。
				const structural = result.reason === "child-process" || result.reason === "not-tui";
				const briefFile = structural
					? saveBrief(deps.briefDir, brief, { sessionId, sessionFile: ctx.sessionManager?.getSessionFile?.(), cwd: ctx.cwd, goal: input.goal }, new Date(now()))
					: undefined;
				appendHandoffAudit(deps.stateDir, {
					event: "refuse",
					via: input.kind === "tool" ? "tool" : "auto",
					reason: result.reason,
					cwd: ctx.cwd,
					sessionId,
					briefBytes: result.briefBytes,
				});
				return { ok: false, reason: result.reason, message: result.message, briefFile };
			}

			const briefFile = saveBrief(
				deps.briefDir,
				result.brief,
				{ sessionId, sessionFile: ctx.sessionManager?.getSessionFile?.(), cwd: ctx.cwd, goal: input.goal },
				new Date(now()),
			);
			const debounceBefore = deps.store.snapshot(ctx.cwd);
			// 去掉抖时钟：交接从这一刻开始（命令通道真正换手时会再盖一次，那次才是权威时刻）
			deps.store.stamp(now(), sessionId, ctx.cwd);
			pending = { brief: result.brief, goal: input.goal, kind: input.kind, seq: ++seq, cwd: ctx.cwd, briefFile, debounceBefore };
			arm(ctx.cwd);
			appendHandoffAudit(deps.stateDir, {
				event: "dispatch",
				via: input.kind === "tool" ? "tool" : "auto",
				cwd: ctx.cwd,
				sessionId,
				briefBytes: result.briefBytes,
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
	return found && found.version === 1 ? found : undefined;
}

export { MAX_BRIEF_BYTES };
