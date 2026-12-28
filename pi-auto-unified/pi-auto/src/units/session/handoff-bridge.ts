/**
 * 交棒的**调用面**：pi-auto 只问交接实现「能不能交 / 收不收这份 brief」。
 * 交接的判据、brief 合成、pending、换手与结果审计都在实现方（`pi-agent-handoff/src/provider.ts`），
 * 本文件只做三件事：找 provider（`globalThis[Symbol.for("pi.handoff.provider")]`）、转发调用、
 * 落一条触发面审计（`handoff-submitted` / `handoff-refused`）。每个失败只在这里记一次，调用方不再重复记。
 *
 * 刻意**不** import `pi-agent-handoff`：两个包各自独立发布，没装它时 pi-auto 仍要能收工/提醒。
 * 类型是本文件里的结构性最小面（duck typing），不是对方的类型导出。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit } from "pi-auto-core";

/** 与 `pi-agent-handoff` 的 `HANDOFF_PROVIDER_KEY` 同键（`Symbol.for` 保证跨模块实例相同）。 */
export const HANDOFF_PROVIDER_KEY = Symbol.for("pi.handoff.provider");

/**
 * 本包认得（并只认）的 provider 契约版本。
 * **镜像常量**：`pi-auto` 刻意不 import `pi-agent-handoff`（没装它的时候收工/提醒也得能跑），
 * 所以两边的值靠失配诊断兜底 —— 对不上时报 `version-mismatch:<got>:<want>`，不再静默降级成「没装」。
 * 注册侧的真源是 `pi-agent-handoff/src/provider.ts` 的 `HANDOFF_API_VERSION`。
 */
export const HANDOFF_PROVIDER_API_VERSION = 1;

const NO_PROVIDER = "pi-agent-handoff 没有加载（当前会话里没有交接服务）";

/** provider 查找结果：没装与「装了但版本不认」分开报（版本失配以前被说成没装，诊断方向是错的）。 */
export type HandoffProviderLookup =
	| { ok: true; provider: HandoffProviderLike }
	| { ok: false; reason: string; message: string };

/** provider 的 capability：结构性不可用（`child-process` / `not-tui` / 没装）与时间窗分开报。 */
export interface HandoffCapabilityLike {
	available: boolean;
	mode?: string;
	provider?: string;
	/** 不可用原因：`not-tui` / `child-process` / `debounce` / `same-session` / `no-provider` / `version-mismatch:<got>:<want>`。 */
	reason?: string;
	message?: string;
	retryAt?: number;
	minBriefChars?: number;
	maxBriefBytes?: number;
}

export interface HandoffSubmitLike {
	ok: boolean;
	reason?: string;
	message?: string;
	briefBytes?: number;
	briefFile?: string;
	/** 交接实现说「这个失败可能只是时序」（hub 的 `old_busy` / 5xx）：调用方可错开一两秒再试一次。 */
	retryable?: boolean;
}

/** provider 的最小面（见 `pi-agent-handoff/src/provider.ts`）。 */
export interface HandoffProviderLike {
	version: number;
	/** TUI 已收下 brief，等待 agent_settled 派发；只观察，不消费。 */
	pending?(): { cwd: string } | undefined;
	/** 允许返回 Promise（hub provider 要发 `GET /v1/sessions`）；本包一律 await，对同步值也成立。 */
	capability(ctx: ExtensionContext): HandoffCapabilityLike | Promise<HandoffCapabilityLike>;
	submit(
		ctx: ExtensionContext,
		input: { kind: "renew" | "auto"; done?: string; todo?: string; human?: string; percent?: number; threshold?: number },
	): HandoffSubmitLike | Promise<HandoffSubmitLike>;
}

/**
 * 解析交接 provider：`{ok:true, provider}` 或 `{ok:false, reason, message}`。
 * `reason` 只有两种前缀：`no-provider`（没装/已注销）与 `version-mismatch:<got>:<want>`（装了但版本不认）。
 */
export function resolveHandoffProvider(): HandoffProviderLookup {
	const found = (globalThis as Record<symbol, unknown>)[HANDOFF_PROVIDER_KEY] as HandoffProviderLike | undefined;
	if (!found) return { ok: false, reason: "no-provider", message: NO_PROVIDER };
	if (found.version !== HANDOFF_PROVIDER_API_VERSION) {
		return {
			ok: false,
			reason: `version-mismatch:${String(found.version)}:${HANDOFF_PROVIDER_API_VERSION}`,
			message: `交接服务版本不认识（pi.handoff.provider v${String(found.version)}，pi-auto 只认 v${HANDOFF_PROVIDER_API_VERSION}）：升级 pi-agent-handoff 或 pi-auto 其一`,
		};
	}
	return { ok: true, provider: found };
}

/** 兼容封装：只返回 provider（没装/版本不认都是 `undefined`）；需要区分原因用 `resolveHandoffProvider()`。 */
export function handoffProvider(): HandoffProviderLike | undefined {
	const found = resolveHandoffProvider();
	return found.ok ? found.provider : undefined;
}

/** 能力查询：没有 provider 时如实报「没有交接实现」，不猜、不退回命令表探测。 */
export async function handoffCapability(ctx: ExtensionContext): Promise<HandoffCapabilityLike> {
	const found = resolveHandoffProvider();
	if (!found.ok) return { available: false, mode: ctx.mode, reason: found.reason, message: found.message };
	const provider = found.provider;
	try {
		return await provider.capability(ctx);
	} catch (error) {
		audit({ kind: "handoff-capability-error", cwd: ctx.cwd, error: String(error) });
		return { available: false, mode: ctx.mode, reason: "error", message: String(error) };
	}
}

/** 提交一次交棒；成败、brief 归档、pending 与换手确认都在 provider 里，这里只落触发面审计。 */
export async function handoffSubmit(
	ctx: ExtensionContext,
	input: { kind: "renew" | "auto"; done?: string; todo?: string; human?: string; percent?: number; threshold?: number },
): Promise<HandoffSubmitLike> {
	const found = resolveHandoffProvider();
	if (!found.ok) {
		// 能力已经不可用还来提交：同一个失败只在调用方记一次（`handoff-skip` / 显式失败文案），这里不重复落账。
		return { ok: false, reason: found.reason, message: found.message };
	}
	const provider = found.provider;
	try {
		const result = await provider.submit(ctx, input);
		if (result.ok) audit({ kind: "handoff-submitted", cwd: ctx.cwd, kindWanted: input.kind, briefBytes: result.briefBytes ?? null });
		else audit({ kind: "handoff-refused", cwd: ctx.cwd, kindWanted: input.kind, reason: result.reason ?? null });
		return result;
	} catch (error) {
		audit({ kind: "handoff-refused", cwd: ctx.cwd, kindWanted: input.kind, reason: "error", error: String(error) });
		return { ok: false, reason: "error", message: String(error) };
	}
}
