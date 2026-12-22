/**
 * 交接**目标配置**（model + thinking）的纯判定（spec §10）：无磁盘 / 无环境 / 无 pi 依赖 ——
 * 与 `handoff-api.ts` 同构，调用方组装事实，这里只做结构与判定。
 *
 * 为什么单独成文件：目标配置的「捕获是否完整」「回读是否生效」是交接继承保证（spec §4/§6.3）的
 * 判据核心，散在提交通道与替换侧两边各判一次必然漂移；收在这里，两条通道共用一份口径。
 *
 * ticket 02（继承 tracer bullet）只走「全继承」一支：捕获完整 ⇒ 目标（两个维度都标 `inherit`）；
 * 不完整 ⇒ `config-unavailable`（绝不退化成 Pi 配置的默认值）。ticket 04 接进显式覆盖：
 * 引用串解析（§5.1 文法）、thinking 枚举校验、目标门固定次序（§6.1）、命令道复验、
 * clamp 容忍判定（§6.3 第 3 行）—— 同样保持纯净，事实由调用方组装。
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

/**
 * 解析结果：完整 ⇒ 目标；不完整 ⇒ `config-unavailable`（spec §4 可靠性规则：绝不退化）。
 * ticket 02 的继承支专用；显式覆盖走 `evaluateTargetGate`（它包含这支的全部保证）。
 */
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

/** 判定结果：`applied` = 回读逐项等于目标；`clamped` = 唯一放宽行（显式 model + 继承
 * thinking 的下钳，spec §6.3 第 3 行）；`mismatch` = 其余任何漂移（替换侧据此 withhold kickoff）。 */
export type ApplyVerdict = "applied" | "clamped" | "mismatch";

const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 级别在词表里的次序（越小越低）；不在词表 ⇒ -1（比较时视为不可判定 ⇒ 不放宽）。 */
function thinkingOrder(level: string): number {
	const i = THINKING_LEVELS.indexOf(level);
	return i < 0 ? -1 : i;
}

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
 * 判定（spec §6.3）：model 必须 provider+id **逐项精确**匹配；thinking 必须等于目标级别。
 * 唯一放宽行（§6.3 第 3 行）：「显式 model 覆盖 + 继承 thinking」且回读**向下**钳 ⇒ `clamped`
 *（替换侧照常推进并大声报告，不扣下 kickoff）。其余漂移一律 `mismatch`：
 * - 显式 thinking 被钳 ⇒ mismatch（钳掉显式意图必须收手）；
 * - 继承维漂移 ⇒ mismatch（纯继承没有放宽）；
 * - model 漂移 ⇒ mismatch（放宽只管 thinking 维）。
 */
export function classifyTargetApply(target: HandoffTargetConfig, readback: TargetReadback): ApplyVerdict {
	if (!readback.model) return "mismatch";
	if (readback.model.provider !== target.model.provider || readback.model.id !== target.model.id) return "mismatch";
	if (readback.thinking === target.thinking) return "applied";
	const clamped =
		target.modelSource === "explicit" &&
		target.thinkingSource === "inherit" &&
		readback.thinking !== undefined &&
		thinkingOrder(readback.thinking) >= 0 &&
		thinkingOrder(readback.thinking) < thinkingOrder(target.thinking);
	return clamped ? "clamped" : "mismatch";
}

// ---------------------------------------------------------------------------
// ticket 04：显式 model/thinking 覆盖（spec §5.1 文法、§6.1 门次序、§6.3 优先级）。
// ---------------------------------------------------------------------------

/** 引用串解析结果：无斜杠 ⇒ `provider` 为 undefined（裸 id，唯一性由注册表事实判定）。 */
export interface ModelRefInput {
	provider?: string;
	id: string;
}

/**
 * 解析 model 引用串（spec §5.1 文法）：在**首个** `/` 处分割 —— 首段是 provider，其余**原样**
 * 是 id（id 自身可含 `/`，如 `unsloth/Qwen4-35B-A3B-GGUF`）。无斜杠 ⇒ 裸 id（provider undefined）。
 * 空串 / 空 provider / 空 id ⇒ `undefined`（坏引用）。**不 trim、不小写化、不归一化**：
 * 解析结果拼回引用串再解析必须逐字节一致（§5.1 round-trip）。
 */
export function parseModelRef(ref: string): ModelRefInput | undefined {
	if (ref === "") return undefined;
	const slash = ref.indexOf("/");
	if (slash < 0) return { provider: undefined, id: ref };
	const provider = ref.slice(0, slash);
	const id = ref.slice(slash + 1);
	if (provider === "" || id === "") return undefined;
	return { provider, id };
}

/**
 * 注册表事实（调用方从 `ctx.modelRegistry` / `ctx.scopedModels` 组装；本层不 import pi）。
 * `M` 是宿主 model 对象的不透明令牌 —— 本层只做 `hasAuth(model)` 透传，不解读其形状。
 */
export interface TargetRegistryFacts<M> {
	/** 字节精确查找（`ctx.modelRegistry.find`）；找不到 ⇒ undefined。 */
	find(provider: string, id: string): M | undefined;
	/** 全量目录（裸 id 唯一性判定用，`ctx.modelRegistry.getAll()`）。 */
	catalog(): readonly { provider: string; id: string }[];
	/** 是否有已配置 auth（`ctx.modelRegistry.hasConfiguredAuth`）。 */
	hasAuth(model: M): boolean;
}

/** 会话 scoped model 快照（`ctx.scopedModels` 映射成 provider+id）；空/未设 = 无 scoped 限制。 */
export type ScopedModelSnapshot = readonly { provider: string; id: string }[];

/** 目标门拒收词表（spec §9；与 `handoff-api.ts` 的拒收词表同形，additive）。 */
export type TargetGateReason = "config-unavailable" | "thinking-invalid" | "model-unknown" | "model-no-auth";

/** 目标门判定：`ok` ⇒ 带 provenance 的目标；拒收 ⇒ 词表原因 + 可展示文案（重试语义见文案）。 */
export type TargetGateVerdict =
	| { ok: true; target: HandoffTargetConfig }
	| { ok: false; reason: TargetGateReason; message: string };

/** 目标门输入：捕获事实 + 显式覆盖（原始串，本层校验）+ 注册表/scoped 事实。 */
export interface TargetGateInput<M> {
	/** submit 时捕获的「这次会话正在跑的 model + 有效思考级别」（spec §4）。 */
	capture: TargetCapture;
	/** 显式 model 覆盖引用串（原始；`parseModelRef` 解析）。未设 ⇒ 继承。 */
	model?: string;
	/** 显式 thinking 覆盖（原始串；枚举校验）。未设 ⇒ 继承。 */
	thinking?: string;
	/** 注册表事实；未设 ⇒ 显式 model 覆盖无法校验 ⇒ model-unknown。 */
	registry?: TargetRegistryFacts<M>;
	/** 会话 scoped 快照；非空 ⇒ 解析出的 model 必须在其中，否则 model-unknown。 */
	scoped?: ScopedModelSnapshot;
}

const CONFIG_UNAVAILABLE_MESSAGE =
	"Could not capture this session's active model + thinking level to carry into the replacement; refusing instead of falling back to Pi's configured defaults.";

/**
 * 目标门（spec §6.1 固定次序，§6.3 优先级）：
 *   1. `config-unavailable` —— 未显式覆盖的维度，捕获值必须存在（绝不退化）；
 *   2. `thinking-invalid` —— 生效 thinking（显式或继承）必须在词表内（host 回读不可信时也收手）；
 *   3. `model-unknown` —— 显式引用解析/查找/scoped 校验失败（含裸 id 歧义、无注册表事实）；
 *   4. `model-no-auth` —— 解析出的 model 无已配置 auth。
 * 显式覆盖**只替换该维**（explicit > inherit）：未设维度仍走继承支。拒收零状态（调用方据此
 * 不落 pending / 不盖去抖时钟）；`model-unknown` / `model-no-auth` 可重试（修好引用/凭证再提交）。
 */
export function evaluateTargetGate<M>(input: TargetGateInput<M>): TargetGateVerdict {
	const { capture, model: modelRef, thinking, registry, scoped } = input;

	// 门 1：未覆盖的维度，捕获必须完整（继承支的绝对保证）。
	if (modelRef === undefined && !capture.model) return { ok: false, reason: "config-unavailable", message: CONFIG_UNAVAILABLE_MESSAGE };
	if (thinking === undefined && !capture.thinkingLevel) return { ok: false, reason: "config-unavailable", message: CONFIG_UNAVAILABLE_MESSAGE };

	// 门 2：生效 thinking 必须在词表内（显式串原样校验；继承值同样校验）。
	const effectiveThinking = thinking ?? capture.thinkingLevel!;
	if (!THINKING_LEVELS.includes(effectiveThinking)) {
		return {
			ok: false,
			reason: "thinking-invalid",
			message: `Thinking level "${effectiveThinking}" is not one of: ${THINKING_LEVELS.join(" | ")}.`,
		};
	}

	// model 维：显式覆盖走注册表事实（门 3/4 都在这里收口）；未设 ⇒ 继承捕获值（门 1 已保证存在）。
	let model: HandoffModelRef;
	// 显式支的 auth 判定结果；继承支不需要（来自正在跑的会话，天然有凭证）。
	let explicitAuthOk: boolean | undefined;
	if (modelRef !== undefined) {
		const parsed = parseModelRef(modelRef);
		if (!parsed) {
			return {
				ok: false,
				reason: "model-unknown",
				message: `Model reference "${modelRef}" is not valid: expected provider/id (the id may itself contain "/"); a bare id must be unique in the registry.`,
			};
		}
		if (!registry) {
			return {
				ok: false,
				reason: "model-unknown",
				message: `Model "${modelRef}" cannot be verified: no registry facts are available in this context.`,
			};
		}
		if (parsed.provider === undefined) {
			// 裸 id：目录里恰好一条 ⇒ 解析出它的 provider；0 条或多条 ⇒ 歧义/未知 ⇒ model-unknown。
			const candidates = registry.catalog().filter((c) => c.id === parsed.id);
			if (candidates.length !== 1) {
				return {
					ok: false,
					reason: "model-unknown",
					message:
						candidates.length === 0
							? `Model "${parsed.id}" is not in this session's model registry.`
							: `Model id "${parsed.id}" exists under ${candidates.length} providers; pass the full provider/id form (e.g. ${candidates.map((c) => `${c.provider}/${c.id}`).join(" or ")}).`,
				};
			}
			const found = registry.find(candidates[0].provider, parsed.id);
			if (!found) {
				return {
					ok: false,
					reason: "model-unknown",
					message: `Model "${candidates[0].provider}/${parsed.id}" is not in this session's model registry.`,
				};
			}
			model = { provider: candidates[0].provider, id: parsed.id };
			explicitAuthOk = registry.hasAuth(found);
		} else {
			const found = registry.find(parsed.provider, parsed.id);
			if (!found) {
				return {
					ok: false,
					reason: "model-unknown",
					message: `Model "${parsed.provider}/${parsed.id}" is not in this session's model registry.`,
				};
			}
			model = { provider: parsed.provider, id: parsed.id };
			explicitAuthOk = registry.hasAuth(found);
		}
	} else {
		model = { provider: capture.model!.provider, id: capture.model!.id };
	}

	// 门 3.5：scoped 非空 ⇒ 解析出的 model 也必须在 scoped 内（session 作用域约束；两个 provenance 都查）。
	if (scoped && scoped.length > 0) {
		const inScope = scoped.some((s) => s.provider === model.provider && s.id === model.id);
		if (!inScope) {
			return {
				ok: false,
				reason: "model-unknown",
				message: `Model "${model.provider}/${model.id}" is not available in this session's scoped model list.`,
			};
		}
	}

	// 门 4：已配置 auth（仅显式覆盖需要校验 —— 继承值来自正在跑的会话，天然有凭证；
	// explicitAuthOk 只在显式支计算过，这里只看它的 false）。
	if (explicitAuthOk === false) {
		return {
			ok: false,
			reason: "model-no-auth",
			message: `No configured auth for model "${model.provider}/${model.id}"; the replacement session could not run on it. Configure credentials or pick another model, then retry.`,
		};
	}

	return {
		ok: true,
		target: {
			model,
			thinking: effectiveThinking as HandoffThinkingLevel,
			modelSource: modelRef !== undefined ? "explicit" : "inherit",
			thinkingSource: thinking !== undefined ? "explicit" : "inherit",
		},
	};
}

/**
 * 命令道复验（spec §6.1：提交与落定之间吊销不得漏过）：对 pending 携带的存储目标重跑
 * 注册表事实（find + scoped + hasAuth）与 thinking 枚举校验。次序与目标门一致
 *（thinking-invalid → model-unknown → model-no-auth）。ok ⇒ 目标原样（provenance 保留）；
 * 拒收 ⇒ 零状态变更（调用方不 take / 不 stamp / 不回滚）。
 */
export function revalidateStoredTarget<M>(
	target: HandoffTargetConfig,
	facts: { registry?: TargetRegistryFacts<M>; scoped?: ScopedModelSnapshot },
): TargetGateVerdict {
	const { registry, scoped } = facts;
	if (!THINKING_LEVELS.includes(target.thinking)) {
		return {
			ok: false,
			reason: "thinking-invalid",
			message: `Stored thinking level "${target.thinking}" is not one of: ${THINKING_LEVELS.join(" | ")}.`,
		};
	}
	if (!registry) {
		return {
			ok: false,
			reason: "model-unknown",
			message: `No registry facts available to re-verify model "${target.model.provider}/${target.model.id}"; refusing to let the handoff settle unverified.`,
		};
	}
	const resolved = registry.find(target.model.provider, target.model.id);
	if (!resolved) {
		return {
			ok: false,
			reason: "model-unknown",
			message: `Model "${target.model.provider}/${target.model.id}" is no longer in this session's model registry.`,
		};
	}
	if (scoped && scoped.length > 0 && !scoped.some((s) => s.provider === target.model.provider && s.id === target.model.id)) {
		return {
			ok: false,
			reason: "model-unknown",
			message: `Model "${target.model.provider}/${target.model.id}" is no longer in this session's scoped model list.`,
		};
	}
	if (!registry.hasAuth(resolved)) {
		return {
			ok: false,
			reason: "model-no-auth",
			message: `Credentials for model "${target.model.provider}/${target.model.id}" are no longer configured; the replacement session could not run on it.`,
		};
	}
	return { ok: true, target };
}

// ---------------------------------------------------------------------------
// ticket 05：`/handoff-new` typed 命令道的严格 flag 文法（spec §5.2 / R2-Q3）。
// 只收 `--model <provider/id>`、`--thinking <level>` 与 `--` 终止符；未知 flag、缺值、
// 非法枚举 ⇒ `bad-args`（绝不静默「当作 brief 文本」）。model 引用串原样交回 —— 注册表
// 事实/解析校验在目标门（与 tool 路径同一道），这里不越权。
// ---------------------------------------------------------------------------

/** `/handoff-new` typed 命令道的 flag 解析结果（`parseHandoffCommandArgs` 的产出）。 */
export interface HandoffCommandFlags {
	/** 显式 model 覆盖的**原始引用串**（未解析 —— `parseModelRef`/注册表事在目标门）；未设 ⇒ 继承。 */
	model?: string;
	/** 显式 thinking 覆盖（已校验在枚举内，原样）；未设 ⇒ 继承。 */
	thinking?: string;
	/** flag 区之后的 brief 文本（`--` 终止符后一律原样，可含 `--` 开头的 token）。 */
	brief: string;
}

/**
 * 命令参数解析判定：`ok` ⇒ flag + brief；`bad-args` ⇒ 拒收（spec §9：命令 flag 文法）。
 * 拒收零状态：调用方据此不落 pending / 不盖去抖时钟 / 不落 brief。
 */
export type CommandArgsVerdict =
	| { ok: true; flags: HandoffCommandFlags }
	| { ok: false; reason: "bad-args"; message: string };

/**
 * 严格文法（spec §5.2）：`[--model <provider/id>] [--thinking <level>] [--] [brief text…]`。
 * flag 区在**首个非 flag token**（或 `--` 终止符）处结束，其后一律原样 brief（flag 样式 token
 * 也不再解读）。重复 flag 取后者（文法未禁重复，取确定行为而非发明拒收）。值不得以 `--`
 * 开头（那是 flag/终止符，不是值）⇒ 缺值拒收。非法 thinking 枚举在文法层拒（`bad-args`）；
 * model 引用串的合法性（首个 `/` 分割、裸 id 唯一性）交给目标门（与 tool 路径同口径）。
 */
export function parseHandoffCommandArgs(args: string): CommandArgsVerdict {
	const trimmed = args.trim();
	const tokens = trimmed === "" ? [] : trimmed.split(/\s+/);
	const bad = (message: string): CommandArgsVerdict => ({ ok: false, reason: "bad-args", message });
	let model: string | undefined;
	let thinking: string | undefined;
	let brief = "";
	let i = 0;
	for (; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token === "--") {
			// 终止符：其后一切原样是 brief（brief 可以合法地以 `--` 开头）。
			brief = tokens.slice(i + 1).join(" ");
			break;
		}
		if (token.startsWith("--")) {
			const value = tokens[i + 1];
			const isValue = value !== undefined && !value.startsWith("--");
			if (token === "--model") {
				if (!isValue) return bad("--model requires a value: expected --model <provider/id> (the id itself may contain \"/\").");
				model = value;
				i += 1;
				continue;
			}
			if (token === "--thinking") {
				if (!isValue) return bad("--thinking requires a value: expected --thinking off|minimal|low|medium|high|xhigh|max.");
				if (!THINKING_LEVELS.includes(value)) {
					return bad(`Thinking level "${value}" is not one of: ${THINKING_LEVELS.join(" | ")}.`);
				}
				thinking = value;
				i += 1;
				continue;
			}
			return bad(
				`Unknown flag "${token}": /handoff-new accepts only --model <provider/id>, --thinking <level> and the -- terminator (everything after it is brief text).`,
			);
		}
		// 首个非 flag token：brief 区从这里开始，其后一律原样。
		brief = tokens.slice(i).join(" ");
		break;
	}
	return {
		ok: true,
		flags: {
			...(model !== undefined ? { model } : {}),
			...(thinking !== undefined ? { thinking } : {}),
			brief,
		},
	};
}

/**
 * 调用方 ctx 的目标门事实源（结构化 duck-typing，零 import —— 保持本模块纯净）：真实宿主
 * `ExtensionContext`（`modelRegistry: ModelRegistry` + `scopedModels: readonly ScopedModel[]`）与
 * 测试夹的 ctx 都在运行时满足这个形状。`find` 的返回是宿主 model 对象 —— 对纯层是不透明令牌，
 * 只在 `hasAuth` 透传时交回宿主解读。
 */
export interface TargetFactsSource {
	modelRegistry?: {
		find(provider: string, id: string): { provider: string; id: string } | undefined;
		getAll(): readonly { provider: string; id: string }[];
		hasConfiguredAuth(model: { provider: string; id: string }): boolean;
	};
	/** `ExtensionContext.scopedModels` 形状（`ScopedModel` 的 provider/id/thinkingLevel 子集）。 */
	scopedModels?: readonly { model: { provider: string; id: string }; thinkingLevel?: string }[];
}

/** 组装出的目标门事实：注册表事实 + scoped 快照（任一未设 ⇒ 该维校验不适用）。 */
export interface TargetFacts {
	registry: TargetRegistryFacts<{ provider: string; id: string }> | undefined;
	scoped: ScopedModelSnapshot | undefined;
}

/**
 * 从调用方 ctx 组装目标门/复验需要的注册表事实与 scoped 快照。提交通道（`provider-submit.ts`）
 * 与命令道（`commands.ts`）共用这一处拼法 —— 两边各自组装必然漂移。纯结构转换：无磁盘 /
 * 无环境 / 无 pi import；`getAll()` 的原样返回即目录（裸 id 唯一性判定用）。
 */
export function targetFacts(source: TargetFactsSource): TargetFacts {
	const registry = source.modelRegistry;
	const scoped = source.scopedModels?.map((s) => ({ provider: s.model.provider, id: s.model.id }));
	if (!registry) return { registry: undefined, scoped };
	return {
		registry: {
			find: (provider, id) => registry.find(provider, id),
			catalog: () => registry.getAll(),
			hasAuth: (model) => registry.hasConfiguredAuth(model),
		},
		scoped,
	};
}
