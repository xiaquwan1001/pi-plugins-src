/**
 * 交接的**程序化接口**（纯函数、无副作用）：别的包（首先是 pi-auto）判断「能不能交棒 / 这份 brief 收不收」，
 * 不用再去猜命令表、也不用自己复制一份门槛。
 *
 * 为什么要有这层：pi-auto 2.2.3 之前只查 `pi.getCommands()` 里有没有 `/handoff-new`，于是
 * rpc 会话（hub / pi-web 拉起的**全部**会话，`pi-hub/src/pi-args.mjs` 固定 `--mode rpc`）里
 * 「命令在、换不了手」被判成可用 —— 派发出去、15 s 后才靠轮询发现没换手，空转两轮
 * （2026-12-10 早上现场，`state/agent-handoff/audit.log`）。能力判定属于实现方，不属于调用方。
 *
 * 边界（本层刻意不碰的东西）：归档、写 `last-handoff.json`、审计、`ctx.newSession()` —— 那些要有
 * 宿主 ctx 与磁盘副作用，留在 `extensions/pi-agent-handoff.ts`。这里只回答两个问题：
 *   1. `capability(facts)` —— 现在这个会话能不能交棒？不能的话是哪条门挡的、什么时候能再试？
 *   2. `submit(facts, input)` —— 这份 brief 收不收？拒收的话用哪个 `reason`（与 `audit.log` 同名词表）？
 *
 * `reason` 词表与 `src/audit-log.ts` 的 `HandoffAuditEvent.reason` 一致，跨包读审计时不需要翻译。
 */
import { MAX_BRIEF_BYTES, assertBriefLength } from "./brief.ts";
import { DEBOUNCE_MS } from "./last-handoff.ts";

/** 拒收原因（与 `audit.log` 的 `refuse.reason` 同名词表；`switch-cancelled`/`timeout`/`error` 发生在换手阶段，不在本层）。 */
export type HandoffRefusalReason =
	| "child-process"
	| "not-tui"
	| "no-brief"
	| "brief-too-short"
	| "brief-too-large"
	| "debounce"
	| "same-session"
	| "used-this-run"
	/**
	 * 目标配置捕获不全（spec §4/§6.1 的 target gate）：submit 时 `ctx.model` 或思考级别没抓全 ⇒ 拒收，
	 * 绝不退化成 Pi 配置的默认值（那正是本 spec 要修的 bug）。门本体在 `provider-submit.ts`（需要宿主
	 * ctx 的 `model`/`thinkingLevel`，本纯层的 `HandoffFacts` 拿不到）；词表 additive（spec §9）。
	 */
	| "config-unavailable"
	/**
	 * hub 严格拒收（spec §8）：hub-handoff-r1 契约无法验证配置保持 ⇒ 任何 hub 交接在替换前拒收。
	 * 词表 additive（spec §9「additions only」）；门本体在 `src/providers/hub.ts`（共享词表）。
	 */
	| "hub-model-unsupported";

/** 判据需要的事实（调用方凑齐；本层不读磁盘、不读 env、不认识 pi）。 */
export interface HandoffFacts {
	/** `ctx.mode`：只有 `"tui"` 能换会话（宿主契约）。 */
	mode: string;
	/** 子 agent / async runner：换的是别人的会话，一律不可用。 */
	child: boolean;
	sessionId: string;
	cwd: string;
	/** 当前时刻（毫秒）；测试可注入。 */
	now: number;
	/** 配置里的 brief 下限（`agent-handoff.json: minBriefChars`）。 */
	minBriefChars: number;
	/** 去抖窗（默认 15 s）；测试可注入。 */
	debounceMs?: number;
	/** 本次交接的去抖基线（`lastHandoff.clock(cwd)`；0 = 没有记录）。 */
	lastHandoffAt: number;
	/** 同一会话窗口命中的时刻（`lastHandoff.sameSessionAt(cwd, sessionId)`）；`undefined` = 没命中。 */
	sameSessionAt?: number;
	/** tool 路径的「本轮已交接过一次」（命令/自动派发路径不传）。 */
	usedThisRun?: boolean;
}

export type HandoffCapability =
	| {
			available: true;
			mode: string;
			/** 谁在服务这次交棒：`tui`（本包换会话）/ `hub`（代管交接服务，实现方填）。 */
			provider?: string;
			minBriefChars: number;
			maxBriefBytes: number;
			/** 去抖还剩多久（毫秒）；0 = 现在就能交。 */
			debounceRemainingMs: number;
	  }
	| {
			available: false;
			mode: string;
			// additive 成员：`hub-model-unsupported` 是 hub 严格拒收门的 capability 口径（spec §8：
			// capability 报同一个 reason 的 not-available）。既有成员不变；pi-auto 只按
			// `version-mismatch:` 前缀分支、reason 当不透明字符串 ⇒ 兼容（已只读核验）。
			reason: Extract<HandoffRefusalReason, "child-process" | "not-tui" | "debounce" | "same-session" | "hub-model-unsupported">;
			message: string;
			/** 去抖/同会话窗：到这一刻就能再试（毫秒时间戳）；不可恢复的门没有这个字段。 */
			retryAt?: number;
	  };

/**
 * 同会话窗内**不建议**重试；`retryAt` 只作为「这条门什么时候会自己松开」的信息（窗口 30 min），
 * 不代表等到了就能交（同一个 sessionId 再交只会把这个会话自己换掉）。
 */
const SAME_SESSION_RETRY_HINT_MS = 30 * 60_000;

function debounceWindow(facts: HandoffFacts): number {
	const n = Number(facts.debounceMs ?? DEBOUNCE_MS);
	return Number.isFinite(n) && n > 0 ? n : DEBOUNCE_MS;
}

type Gate = { ok: true } | { ok: false; reason: HandoffRefusalReason; message: string; retryAt?: number };

/** 结构门：重试没用，换模式/换进程才解决。 */
function structuralGate(facts: HandoffFacts): Gate {
	if (facts.child) {
		return {
			ok: false,
			reason: "child-process",
			message: "A subagent child must never replace its parent's session; run the handoff in the parent.",
		};
	}
	if (String(facts.mode ?? "").trim() !== "tui") {
		const mode = String(facts.mode ?? "").trim() || "unknown";
		return {
			ok: false,
			reason: "not-tui",
			message: `session_handoff needs an interactive session (current mode=${mode}); session replacement is TUI-only.`,
		};
	}
	return { ok: true };
}

/** 时间窗：过一会儿/换个会话就能再试。 */
function windowGate(facts: HandoffFacts): Gate {
	const window = debounceWindow(facts);
	const elapsed = facts.now - facts.lastHandoffAt;
	if (facts.lastHandoffAt > 0 && elapsed >= 0 && elapsed < window) {
		return {
			ok: false,
			reason: "debounce",
			message: `Less than ${window / 1000}s since the last handoff; refusing.`,
			retryAt: facts.lastHandoffAt + window,
		};
	}
	if (facts.sameSessionAt !== undefined) {
		return {
			ok: false,
			reason: "same-session",
			message:
				"本会话已经交接过（sessionId 相同），换会话不解决任何问题；确实要再交一次就 /reload 或开新会话",
			retryAt: facts.sameSessionAt + SAME_SESSION_RETRY_HINT_MS,
		};
	}
	return { ok: true };
}

/**
 * 1. 能力查询：这个会话现在能不能交棒。
 *
 * 顺序有意：先判「结构上做不到」（子进程 / 非 TUI），再判「时间窗」。前两条重试也没用，
 * 调用方应当换路径（写 brief 收工、等 TUI 会话接手），而不是过一会儿再来问。
 * 注意 `retryAt` 只为时间窗给：结构性不可用永远不带「等一会儿」的暗示。
 */
export function capability(facts: HandoffFacts): HandoffCapability {
	const mode = String(facts.mode ?? "").trim() || "unknown";
	const blocked = [structuralGate(facts), windowGate(facts)].find((gate) => !gate.ok);
	if (blocked && !blocked.ok) {
		return { available: false, mode, reason: blocked.reason as never, message: blocked.message, retryAt: blocked.retryAt };
	}
	return {
		available: true,
		mode,
		minBriefChars: facts.minBriefChars,
		maxBriefBytes: MAX_BRIEF_BYTES,
		debounceRemainingMs: 0,
	};
}

type HandoffSubmitResult =
	| { ok: true; brief: string; briefBytes: number }
	| { ok: false; reason: HandoffRefusalReason; message: string; briefBytes: number };

/**
 * 2. 提交（校验）一次交接：**只判收不收**，不归档、不派发、不换手。
 *
 * 两条既有通道（tool / 命令）的门的顺序在这里固定下来，第三方（pi-auto）也走同一份：
 * no-brief → brief-too-short → brief-too-large → child/mode → 本轮已用 → 去抖 → 同会话窗。
 * `brief-too-large` 排在能力之前，是为了让「brief 本身不合法」永远先报出来（否则在 rpc 会话里
 * 会先报 not-tui，调用方改完 brief 还是得再撞一次）。
 */
export function submit(facts: HandoffFacts, input: { brief: string }): HandoffSubmitResult {
	const brief = String(input.brief ?? "").trim();
	const briefBytes = Buffer.byteLength(brief, "utf8");
	if (!brief) {
		return { ok: false, reason: "no-brief", message: "No brief: a handoff needs a self-contained brief.", briefBytes };
	}
	const tooShort = assertBriefLength(brief, { minBriefChars: facts.minBriefChars });
	if (tooShort) return { ok: false, reason: "brief-too-short", message: tooShort, briefBytes };
	if (briefBytes > MAX_BRIEF_BYTES) {
		return {
			ok: false,
			reason: "brief-too-large",
			message: `Brief is too large (> ${MAX_BRIEF_BYTES / 1024} KiB); write the long part to a file and reference its path.`,
			briefBytes,
		};
	}
	// 顺序与既有两条通道一致：结构门（换模式才解决）→ 本轮预算（下一轮就放开）→ 时间窗（等 15 s/换会话）。
	for (const gate of [structuralGate(facts)]) {
		if (!gate.ok) return { ok: false, reason: gate.reason, message: gate.message, briefBytes };
	}
	if (facts.usedThisRun) {
		return {
			ok: false,
			reason: "used-this-run",
			message: "A handoff already happened in this run; refusing a second one (no session ping-pong).",
			briefBytes,
		};
	}
	const window = windowGate(facts);
	if (!window.ok) return { ok: false, reason: window.reason, message: window.message, briefBytes };
	return { ok: true, brief, briefBytes };
}
