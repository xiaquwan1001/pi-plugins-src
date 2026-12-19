/**
 * `index.mjs` 的类型声明（手写；改签名时与实现一起改）。
 * 出口 `pi-bash-guard` 是纯 Node 面（零 runtime 依赖），从 `node_modules` 里可被直接 import。
 */

export type BashMutationKind =
	| "redirect"
	| "append_redirect"
	| "sed_inplace"
	| "perl_inplace"
	| "tee"
	| "dd_of"
	| "truncate";

export const BASH_MUTATION_KINDS: readonly BashMutationKind[];
export const DANGER_ORDER: readonly BashMutationKind[];

export interface BashMutation {
	kind: BashMutationKind;
	snippet: string;
}

export interface RedirectTargetOptions {
	/** 相对目标按此目录解析（调用方传 `ctx.cwd`）。 */
	cwd?: string;
	/** 目标是否存在；缺省 `fs.existsSync`，测试可注入。 */
	exists?: (absolutePath: string) => boolean;
	/** 视为临时目录的前缀。缺省 `[os.tmpdir(), "/tmp", "/var/tmp"]`（去重）。 */
	tmpDirs?: string[];
}

export function defaultTmpDirs(): string[];
export function maskQuoted(command: string): string;
export function detectBashMutations(command: string, options?: RedirectTargetOptions): BashMutation[];
export function detectBashMutation(command: string, options?: RedirectTargetOptions): BashMutation | undefined;
export function bashMutationReason(
	command: string,
	mutation: BashMutation,
	mode?: "block" | "warn" | "warn_after_block" | "off",
): string;

/** 与 `pi-file-write-guard` 的 `CodeMode` 同一枚举；这里定义一份类型供 L1 库独立使用。 */
export type CodeMode = "block" | "warn" | "off" | "warn_after_block";

/** 本面开关名（env `PI_WRITE_GUARD_BASH`）。 */
export const BASH_FACE_ENV: string;

/** 默认按 kind 档位表：`dd_of` / `truncate` 不在表里 ⇒ 落 `codes.bash_mutation`（默认 block）。 */
export const DEFAULT_BASH_KINDS: Partial<Record<BashMutationKind, CodeMode>>;

export function bashFaceModeFromEnv(env?: NodeJS.ProcessEnv): CodeMode | undefined;

/** `resolveBashFaceMode` 只看 `mode` 与 `codes.bash_mutation`；传完整 `GuardConfig` 也兼容。 */
export function resolveBashFaceMode(
	config: { mode: "block" | "warn"; codes: { bash_mutation: CodeMode } },
	env?: NodeJS.ProcessEnv,
): CodeMode;

export interface BashFaceConfig {
	enabled: boolean;
	mode: "block" | "warn";
	codes: { bash_mutation: CodeMode };
	bashKinds: Partial<Record<BashMutationKind, CodeMode>>;
}

export function resolveBashKindMode(
	config: BashFaceConfig,
	kind: BashMutationKind,
	env?: NodeJS.ProcessEnv,
): CodeMode;

export interface BashFaceVerdict {
	mutation: BashMutation;
	mode: CodeMode;
	reason: string;
}

export function evaluateBashFace(input: {
	command: unknown;
	config: BashFaceConfig;
	cwd: string;
	env?: NodeJS.ProcessEnv;
}): BashFaceVerdict | null;
