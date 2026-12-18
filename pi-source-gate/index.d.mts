/**
 * `index.mjs` 的类型声明（手写；改签名时与实现一起改）。
 * 出口 `pi-source-gate` 是纯 Node 面（零依赖），从 `node_modules` 里可被直接 import。
 */

/** 来源闸库对外接口版本。 */
export const SOURCE_GATE_API_VERSION: number;

/** 无值守来源词表（必须显式放行或 allow.json 开启）。 */
export const UNATTENDED_SOURCES: string[];

/** 解析后的 allow.json；坏文档 fail-closed 且带 `problem` 码，成功时不带 `problem` 键。 */
export type AllowDocument = {
	defaultEnabled: boolean;
	workspaces: Record<string, boolean>;
	problem?: string;
};

/** `resolveAllowFile` 选项：`taskboardEnv:false` 关闭 `PI_TASKBOARD_ALLOW_FILE` 这一层。 */
export type ResolveAllowFileOptions = {
	taskboardEnv?: boolean;
};

/** 解析 allow.json 文档；任何不确定形态 ⇒ `{defaultEnabled:false, workspaces:{}, problem}`。 */
export function parseAllowDocument(doc: unknown): AllowDocument;

/** 这个 realpath 在 allow 里开不开（调用方负责 realpath）。 */
export function allowWorkspace(allow: Pick<AllowDocument, "defaultEnabled" | "workspaces">, cwdReal: string): boolean;

/** allow.json 路径：`PI_SPAWN_ALLOW_FILE` > `PI_TASKBOARD_ALLOW_FILE` > 默认 `state/auto/takeover/allow.json`。 */
export function resolveAllowFile(
	env?: Record<string, string | undefined>,
	opts?: ResolveAllowFileOptions,
): string;

/** 来源闸：`tool`/`cli` 默认放行；无值守来源要 explicitAllow 或 allow.json 开启。 */
export function sourceAllowed(input: {
	source: string;
	explicitAllow?: boolean;
	allow?: Pick<AllowDocument, "defaultEnabled" | "workspaces">;
	cwdReal?: string;
}): boolean;
