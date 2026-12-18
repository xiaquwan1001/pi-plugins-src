/**
 * bash 变异面（**可选面**）：write/edit 的守门之外，唯一还能把同样字节写进磁盘的路径就是 bash。
 *
 * 为什么单独成文件（2026-12-12 职责收敛）：
 *   - 它与本包另外三个门是**两个 threat model**：`not_read` / `modified_since_read` / `truncated_write`
 *     防的是「覆盖别人 / 覆盖自己没读过的东西」；本面防的是「绕过 gate 本身」（heredoc、`sed -i`、
 *     `tee`、`>`）。误报率天然存在（任意 shell 是图灵完备的，`bashgate.ts` 自己写了 false negative 是预期），
 *     所以它必须有**一个独立开关**，让只想守 write 的人整块关掉，而不是被迫逐个门调。
 *   - 扩展只留「拿到 verdict → 走 releaseOrBlock」，判据全在这两个文件里，便于单独复核。
 *
 * 开关有三层，都只影响本面（不碰另外三个门）：
 *   1. 进程级：环境变量 `PI_WRITE_GUARD_BASH=off|warn|block`（临时试、CI、或某台机器不想要）；
 *   2. 配置级按 kind：`bashKinds.<kind>`（`write-guard.json`，档位 B 默认表：dd_of/truncate=block，
 *      sed_inplace/perl_inplace/redirect/append_redirect/tee=warn_after_block）；
 *   3. 配置级兜底：`codes.bash_mutation`（kind 没配时用它；显式写它会清掉默认按 kind 表，见 config.ts）；
 *   env 优先（它更像「这次运行」而不是「这个仓的规矩」）。env `off` 直接跳过（连检测都不跑）；
 *   配置级 `off` 仍会跑一次检测，但所有 kind 都判为不拦/不报（结果等价于关）。
 */
import { bashMutationReason, detectBashMutations } from "./bashgate.ts";
import type { BashMutation, BashMutationKind } from "./bashgate.ts";
import type { CodeMode, GuardConfig } from "./config.ts";

/** 进程级开关的名字（写进 README/诊断文案）。 */
export const BASH_FACE_ENV = "PI_WRITE_GUARD_BASH";

/** 从 env 读本面档位：只认三个合法值；空/未设/写错一律 `undefined`（不覆盖配置，也不报错）。 */
export function bashFaceModeFromEnv(env: NodeJS.ProcessEnv = process.env): CodeMode | undefined {
	const raw = (env[BASH_FACE_ENV] ?? "").trim().toLowerCase();
	if (raw === "off" || raw === "warn" || raw === "block") return raw;
	return undefined;
}

/** 本面的兜底档位（不区分 kind）：env 优先，其次 `codes.bash_mutation`。 */
export function resolveBashFaceMode(config: GuardConfig, env: NodeJS.ProcessEnv = process.env): CodeMode {
	const envMode = bashFaceModeFromEnv(env);
	if (envMode) return envMode;
	if (config.mode === "warn") return "warn";
	return config.codes.bash_mutation;
}

/**
 * 某一种 bash 变异形状的实际档位：env（整面覆盖）> legacy `mode: "warn"` > `bashKinds[kind]` >
 * `codes.bash_mutation` 兜底。
 */
export function resolveBashKindMode(
	config: GuardConfig,
	kind: BashMutationKind,
	env: NodeJS.ProcessEnv = process.env,
): CodeMode {
	const envMode = bashFaceModeFromEnv(env);
	if (envMode) return envMode;
	if (config.mode === "warn") return "warn";
	return config.bashKinds[kind] ?? config.codes.bash_mutation;
}

export interface BashFaceVerdict {
	mutation: BashMutation;
	/** 该 kind 解析出的档位；调用方据此决定 block / warn / warn_after_block。 */
	mode: CodeMode;
	/** 给模型的完整理由（`releaseOrBlock` 直接用它做展示文本）。 */
	reason: string;
}

/**
 * 判定一次 bash 调用要不要进本面。
 *
 * 返回 `null` = 与本面无关（不是变异的命令 / 整包关了 / 每个命中 kind 的档位都是 `off`）。
 * 返回 verdict = 最危险的那个**非 off** 命中（`detectBashMutations` 已按危险度排序，dd_of 在
 * sed_inplace 之前），档位随 verdict.mode 返回（`releaseOrBlock` 已有「第三次放行」的逃生门）。
 */
export function evaluateBashFace({
	command,
	config,
	cwd,
	env = process.env,
}: {
	command: unknown;
	config: GuardConfig;
	cwd: string;
	env?: NodeJS.ProcessEnv;
}): BashFaceVerdict | null {
	if (!config.enabled) return null;
	if (bashFaceModeFromEnv(env) === "off") return null;
	if (typeof command !== "string" || !command.trim()) return null;
	for (const mutation of detectBashMutations(command, { cwd })) {
		const mode = resolveBashKindMode(config, mutation.kind, env);
		if (mode === "off") continue;
		return { mutation, mode, reason: bashMutationReason(command, mutation, mode) };
	}
	return null;
}
