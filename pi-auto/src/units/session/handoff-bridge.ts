/**
 * 交棒的**调用面**：pi-auto 只问交接实现「能不能交 / 收不收这份 brief」，不再自己派发 `/handoff-new`、
 * 不再自己记 pending、也不再自己判「换手成功了没有」。
 *
 * 为什么改成服务调用（2026-12-10 审查 `.pi/plans/pi-auto-handoff-decoupling/AUDIT.md`）：
 * 旧实现用字符串命令派发 + 回读自己的状态文件判结果，能力只能靠「命令表里有没有 `/handoff-new`」猜。
 * rpc 会话里命令在、换手做不到，于是「已接受 → 拒收 → 重试 → 再拒收」空转两轮才被人发现。
 *
 * 谁是实现：`pi-agent-handoff` 在入口注册 `globalThis[Symbol.for("pi.handoff.provider")]`；
 * 将来 hub 侧提供等价服务时注册同一个键即可（provider 自己决定 `mode=rpc` 时能不能交）。
 * 查找失败 = 没装交接插件 = 没有能力，这里退化成「写 brief + off」，绝不假装交棒成功。
 *
 * 刻意**不** import `pi-agent-handoff`：两个包各自独立发布，pi-auto 必须能在没装它的环境里工作。
 * 类型是本文件里的结构性最小面（duck typing），不是对方的类型导出。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { audit } from "../../kit/paths.ts";

/** 与 `pi-agent-handoff` 的 `HANDOFF_PROVIDER_KEY` 同键（`Symbol.for` 保证跨模块实例相同）。 */
export const HANDOFF_PROVIDER_KEY = Symbol.for("pi.handoff.provider");

/** provider 的 capability：结构性不可用（`child-process` / `not-tui` / 没装）与时间窗分开报。 */
export interface HandoffCapabilityLike {
	available: boolean;
	mode?: string;
	provider?: string;
	/** 不可用原因：`not-tui` / `child-process` / `debounce` / `same-session` / `no-provider`。 */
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
	/** 允许返回 Promise（hub provider 要发 `GET /v1/handoff`）；本包一律 await，对同步值也成立。 */
	capability(ctx: ExtensionContext): HandoffCapabilityLike | Promise<HandoffCapabilityLike>;
	submit(
		ctx: ExtensionContext,
		input: { kind: "renew" | "auto"; done?: string; todo?: string; human?: string; percent?: number; threshold?: number },
	): HandoffSubmitLike | Promise<HandoffSubmitLike>;
}

export function handoffProvider(): HandoffProviderLike | undefined {
	const found = (globalThis as Record<symbol, unknown>)[HANDOFF_PROVIDER_KEY] as HandoffProviderLike | undefined;
	return found && found.version === 1 ? found : undefined;
}

/** 能力查询：没有 provider 时如实报「没有交接实现」，不猜、不退回命令表探测。 */
export async function handoffCapability(ctx: ExtensionContext): Promise<HandoffCapabilityLike> {
	const provider = handoffProvider();
	if (!provider) {
		return {
			available: false,
			mode: ctx.mode,
			reason: "no-provider",
			message: "pi-agent-handoff 没有加载（当前会话里没有交接服务）",
		};
	}
	try {
		return await provider.capability(ctx);
	} catch (error) {
		audit({ kind: "handoff-capability-error", cwd: ctx.cwd, error: String(error) });
		return { available: false, mode: ctx.mode, reason: "error", message: String(error) };
	}
}

/**
 * 提交一次交棒。成败、brief 归档、pending 与换手确认都在 provider 里；这里只落一条 pi-auto 侧的审计
 * （`handoff-submitted` / `handoff-refused`），方便回答「pi-auto 什么时候要求的、对方怎么答的」。
 */
export async function handoffSubmit(
	ctx: ExtensionContext,
	input: { kind: "renew" | "auto"; done?: string; todo?: string; human?: string; percent?: number; threshold?: number },
): Promise<HandoffSubmitLike> {
	const provider = handoffProvider();
	if (!provider) {
		const missing = { ok: false, reason: "no-provider", message: "pi-agent-handoff 没有加载（当前会话里没有交接服务）" };
		audit({ kind: "handoff-refused", cwd: ctx.cwd, kindWanted: input.kind, reason: missing.reason });
		return missing;
	}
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
