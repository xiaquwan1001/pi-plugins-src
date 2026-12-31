/** 无值守来源词表（必须显式放行或 allow.json 开启）。 */
export const UNATTENDED_SOURCES: string[];

/** 解析后的 allow.json；坏文档 fail-closed 且带 `problem` 码，成功时不带 `problem` 键。 */
export type AllowDocument = {
	defaultEnabled: boolean;
	workspaces: Record<string, boolean>;
	problem?: string;
};
/** 解析 allow.json 文档；任何不确定形态 ⇒ `{defaultEnabled:false, workspaces:{}, problem}`。 */
export function parseAllowDocument(doc: unknown): AllowDocument;

/** 这个 realpath 在 allow 里开不开（调用方负责 realpath）。 */
export function allowWorkspace(allow: Pick<AllowDocument, "defaultEnabled" | "workspaces">, cwdReal: string): boolean;


export function resolveAllowFile(env?: Record<string, string | undefined>): string;

/** 来源闸：`tool`/`cli` 默认放行；无值守来源要 explicitAllow 或 allow.json 开启。 */
export function sourceAllowed(input: {
	source: string;
	explicitAllow?: boolean;
	allow?: Pick<AllowDocument, "defaultEnabled" | "workspaces">;
	cwdReal?: string;
}): boolean;
