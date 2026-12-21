/**
 * 交接**目标配置**（model + thinking）的纯判定（spec §10）：无磁盘 / 无环境 / 无 pi 依赖 ——
 * 与 `handoff-api.ts` 同构，调用方组装事实，这里只做结构与判定。
 *
 * 为什么单独成文件：目标配置的「捕获是否完整」「回读是否生效」是交接继承保证（spec §4/§6.3）的
 * 判据核心，散在提交通道与替换侧两边各判一次必然漂移；收在这里，两条通道共用一份口径。
 *
 * ticket 02（继承 tracer bullet）只走「全继承」一支：捕获完整 ⇒ 目标（两个维度都标 `inherit`）；
 * 不完整 ⇒ `config-unavailable`（绝不退化成 Pi 配置的默认值）。显式覆盖（引用串解析、枚举校验、
 * clamp 容忍判定）在 ticket 04/05 才接进来 —— 本文件现在不预设它们的形状。
 */

/** Pi 的思考级别词表（`@earendil-works/pi-agent-core` 的 `ThinkingLevel`，本包不 import 它，保持纯净）。 */
export type HandoffThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** model 引用 = provider + id。**字节精确**：不归一化、不小写化（spec §5.1 round-trip 规则）。 */
export interface HandoffModelRef {
	provider: string;
	id: string;
}

/**
 * 交接目标配置：值 + provenance。provenance 记录每个维度来自「显式」还是「继承」，
 * 供审计（`config-applied` 带 target + provenance）与后续判定（clamp 容忍只在
 * 「显式 model + 继承 thinking」时生效 —— ticket 04/05）。
 */
export interface HandoffTargetConfig {
	model: HandoffModelRef;
	thinking: HandoffThinkingLevel;
	modelSource: "explicit" | "inherit";
	thinkingSource: "explicit" | "inherit";
}

/** 捕获事实：submit 时从调用方上下文抓到的原始值（可能不完整 —— 不完整 ⇒ 拒收，见下）。 */
export interface TargetCapture {
	model?: HandoffModelRef;
	thinkingLevel?: HandoffThinkingLevel;
}

/** 解析结果：完整 ⇒ 目标；不完整 ⇒ `config-unavailable`（spec §4 可靠性规则：绝不退化）。 */
export type TargetResolution =
	| { ok: true; target: HandoffTargetConfig }
	| { ok: false; reason: "config-unavailable" };

/**
 * 继承解析：把捕获值解析成目标配置。两个维度都必须完整 —— 缺任何一个 ⇒ `config-unavailable`，
 * 绝不退化成 Pi 配置的默认值（那正是本 spec 要修的 bug：换手后悄悄跑回默认模型）。
 * 解析出的两个维度都标 `inherit`（ticket 02 没有显式覆盖）。
 */
export function resolveInheritedTarget(capture: TargetCapture): TargetResolution {
	if (!capture.model || !capture.thinkingLevel) return { ok: false, reason: "config-unavailable" };
	return {
		ok: true,
		target: {
			model: { provider: capture.model.provider, id: capture.model.id },
			thinking: capture.thinkingLevel,
			modelSource: "inherit",
			thinkingSource: "inherit",
		},
	};
}

/** 判定用的回读事实：替换会话上 apply+verify 之后**实际生效**的 model / thinking。 */
export interface TargetReadback {
	model?: HandoffModelRef;
	thinking?: HandoffThinkingLevel;
}

/** 判定结果：`applied` = 回读逐项等于目标；`mismatch` = 任何一项漂移（含被 clamp）。 */
export type ApplyVerdict = "applied" | "mismatch";

const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * 把**外部来源**（`last-handoff.json` 盘上记录）的目标配置收窄成类型化的 `HandoffTargetConfig`。
 * 形状不对（坏记录 / 旧版本写的记录）⇒ `undefined`：替换侧据此跳过应用（kickoff 由旧侧的
 * 回读判定兑底）。这是纯校验（无磁盘 / 无 pi），与 spec §10 「enum validation」同一职责。
 */
export function asTargetConfig(value: unknown): HandoffTargetConfig | undefined {
	if (!value || typeof value !== "object") return undefined;
	const v = value as { model?: unknown; thinking?: unknown; modelSource?: unknown; thinkingSource?: unknown };
	if (!v.model || typeof v.model !== "object") return undefined;
	const m = v.model as { provider?: unknown; id?: unknown };
	if (typeof m.provider !== "string" || m.provider === "" || typeof m.id !== "string" || m.id === "") return undefined;
	if (typeof v.thinking !== "string" || !THINKING_LEVELS.includes(v.thinking)) return undefined;
	const provenance = (s: unknown): s is "explicit" | "inherit" => s === "explicit" || s === "inherit";
	if (!provenance(v.modelSource) || !provenance(v.thinkingSource)) return undefined;
	return {
		model: { provider: m.provider, id: m.id },
		thinking: v.thinking as HandoffThinkingLevel,
		modelSource: v.modelSource,
		thinkingSource: v.thinkingSource,
	};
}

/**
 * 判定（spec §6.3 的纯继承行）：model 必须 provider+id **逐项精确**匹配；thinking 必须等于捕获级别。
 * 纯继承下没有 clamp 容忍（那需要「显式 model 覆盖 + 继承 thinking」—— ticket 04/05）：
 * 回读低于捕获级别 = apply 没生效 ⇒ `mismatch`（替换侧据此 withhold kickoff）。
 */
export function classifyTargetApply(target: HandoffTargetConfig, readback: TargetReadback): ApplyVerdict {
	if (!readback.model) return "mismatch";
	if (readback.model.provider !== target.model.provider || readback.model.id !== target.model.id) return "mismatch";
	if (readback.thinking !== target.thinking) return "mismatch";
	return "applied";
}
