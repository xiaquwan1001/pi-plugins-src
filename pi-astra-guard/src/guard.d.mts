/** pi-astra-guard 纯判据层类型声明（手写；与实现一起改）。 */
export const GUARD_API_VERSION: number;
export const HANDOFF_TYPE: string;
export const CONTINUE_TYPE: string;
export const HANDOFF_MARKER: string;
export const CONTINUE_MARKER: string;
export const DEFAULT_MODELS: readonly string[];

export type GuardConfig = {
	enabled: boolean;
	models: string[];
	minUserTurns: number;
	minAssistantTurns: number;
	minToolCalls: number;
	handoffAssistantTurns: number;
	handoffToolCalls: number;
	handoffContextTokens: number;
	maxAssistantTurns: number;
	maxToolCalls: number;
	maxAutoContinue: number;
	blockCompaction: boolean;
	redactSecrets: boolean;
	blockDuplicateDispatch: boolean;
	autoHandoff: boolean;
};

export const GUARD_DEFAULTS: GuardConfig;

export type TurnCounts = {
	userTurns: number;
	assistantTurns: number;
	validAssistantTurns: number;
	toolCalls: number;
	totalCalls: number;
	modelIds: string[];
};

export type Assessment = {
	active: boolean;
	counts: TurnCounts;
	contextTokens: number | null;
	needsHandoff: boolean;
	handoffReasons: string[];
	atHardCap: boolean;
	capReasons: string[];
	short: boolean;
	shortReasons: string[];
};

export function resolveConfig(env?: Record<string, string | undefined>): GuardConfig;
export function isTrainingModel(model: string | { id?: string; provider?: string } | null | undefined, config?: GuardConfig): boolean;
export function assessSession(input: {
	counts: Partial<TurnCounts> | null | undefined;
	model?: string | { id?: string; provider?: string } | null;
	contextTokens?: number | null;
	config?: GuardConfig;
}): Assessment;
export function formatGuardStatus(a: Assessment | null | undefined, config?: GuardConfig): string | null;
export function continueInstruction(a: Assessment, config?: GuardConfig): string;
export type HandoffRoute = "tool" | "manual" | "report";
export function handoffInstruction(a: Assessment, route?: HandoffRoute): string;
export function guardSystemSection(route: HandoffRoute, config?: GuardConfig, meter?: boolean): string;
export function redactText(text: string, secrets?: string[]): { text: string; changed: boolean; hits: number };
export function redactDeep(value: unknown, secrets?: string[]): { value: unknown; changed: boolean; hits: number };
export type InspectionPolicy = { secrets?: string[]; modalities?: readonly string[]; tool?: boolean; credentials?: boolean };
export type InspectionDecision = {
	action: "allow" | "review" | "stop" | "isolate";
	category: "credential_risk" | "unsupported_modality" | null;
	counts: { exact: number; structure: number; candidate: number; media: number; unchecked: number };
};
export function inspectContent(value: unknown, options?: InspectionPolicy): {
	value: unknown; changed: boolean; decision: InspectionDecision;
};
export function loadKnownSecrets(
	env?: Record<string, string | undefined>,
	paths?: { keys?: string; auth?: string },
): string[];
export function normalizeDispatchText(text: unknown): string;
export function extractDispatchTasks(toolName: string, input: unknown): string[];
export function findDuplicateDispatch(tasks: string[], seen?: Set<string>): string | null;
