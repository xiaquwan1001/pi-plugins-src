/** Generic v1 session policy, validated at the boundary. */
export type IdleNudgePolicy = {
	enabled: boolean;
	initialDelayMs: number;
	backoffMs: number[];
	maxPerSession: number;
	maxPerDay: number;
	text: string;
};
export type ErrorNudgePolicy = {
	enabled: boolean;
	delayMs: number;
	maxAttempts: number;
	attemptBudget: number;
	text: string;
};
export type ModelProfile = Pick<ModelPolicy, "label" | "models"> & Partial<Omit<ModelPolicy,
	"schemaVersion" | "profiles" | "profileId" | "label" | "models" | "blockCompaction" | "blockModelSwitch" |
	"redactSecrets" | "blockDuplicateDispatch">> & { id: string };
export type ModelPolicy = {
	schemaVersion: 1;
	label: string;
	guidelines: string[];
	blockModelSwitch: boolean;
	enabled: boolean;
	models: string[];
	minUserTurns: number;
	minAssistantTurns: number;
	minToolCalls: number;
	handoffAssistantTurns: number;
	handoffToolCalls?: number;
	handoffContextTokens: number;
	maxAssistantTurns: number;
	maxToolCalls?: number;
	maxAutoContinue: number;
	blockCompaction: boolean;
	redactSecrets: boolean;
	blockDuplicateDispatch: boolean;
	autoHandoff: boolean;
	steerOnUserInput: string;
	profiles?: ModelProfile[];
	/** Present only on a policy resolved for one matching profile. */
	profileId?: string;
	idleNudge?: IdleNudgePolicy;
	errorNudge?: ErrorNudgePolicy;
};

export function parseModelPolicy(value: unknown): ModelPolicy;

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

export function modelProfile(model: string | { id?: string; provider?: string } | null | undefined, config: ModelPolicy): ModelProfile | null;
export function resolveModelPolicy(model: string | { id?: string; provider?: string } | null | undefined, config: ModelPolicy): ModelPolicy;
export function matchesModel(model: string | { id?: string; provider?: string } | null | undefined, config: ModelPolicy): boolean;
export function assessSession(input: {
	counts: Partial<TurnCounts> | null | undefined;
	model?: string | { id?: string; provider?: string } | null;
	contextTokens?: number | null;
	config: ModelPolicy;
}): Assessment;
export function redactText(text: string, secrets?: string[]): { text: string; changed: boolean; hits: number };
export function redactDeep(value: unknown, secrets?: string[]): { value: unknown; changed: boolean; hits: number };
export type InspectionPolicy = { secrets?: string[]; modalities?: readonly string[] | null; tool?: boolean; credentials?: boolean; urlUserinfo?: boolean };
export type InspectionDecision = {
	action: "allow" | "review" | "stop" | "isolate";
	category: "credential_risk" | "unsupported_modality" | null;
	counts: { exact: number; structure: number; candidate: number; media: number; unchecked: number; urlUserinfo: number };
};
export function inspectContent(value: unknown, options?: InspectionPolicy): {
	value: unknown; changed: boolean; decision: InspectionDecision;
};
export function normalizeDispatchText(text: unknown): string;
export function findDuplicateDispatch(tasks: string[], seen?: Set<string>): string | null;
