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
 * 开关有两层，都只影响本面（不碰另外三个门）：
 *   1. 进程级：环境变量 `PI_WRITE_GUARD_BASH=off|warn|block`（临时试、CI、或某台机器不想要）；
 *   2. 配置级：`codes.bash_mutation`（`write-guard.json`，按项目）；
 *   env 优先（它更像「这次运行」而不是「这个仓的规矩」）。两级都是 `off` 就整块跳过（连检测都不跑）。
 */
import { bashMutationReason, detectBashMutation } from "./bashgate.ts";
import type { BashMutation } from "./bashgate.ts";
import type { CodeMode, GuardConfig } from "./config.ts";

/** 进程级开关的名字（写进 README/诊断文案）。 */
export const BASH_FACE_ENV = "PI_WRITE_GUARD_BASH";

/** 从 env 读本面档位：只认三个合法值；空/未设/写错一律 `undefined`（不覆盖配置，也不报错）。 */
export function bashFaceModeFromEnv(env: NodeJS.ProcessEnv = process.env): CodeMode | undefined {
	const raw = (env[BASH_FACE_ENV] ?? "").trim().toLowerCase();
	if (raw === "off" || raw === "warn" || raw === "block") return raw;
	return undefined;
}

/** 本面这次运行的实际档位：env 优先，其次配置里的 `codes.bash_mutation`。 */
export function resolveBashFaceMode(config: GuardConfig, env: NodeJS.ProcessEnv = process.env): CodeMode {
	return bashFaceModeFromEnv(env) ?? config.codes.bash_mutation;
}

export interface BashFaceVerdict {
	mutation: BashMutation;
	/** 给模型的完整理由（`releaseOrBlock` 直接用它做展示文本）。 */
	reason: string;
}

/**
 * 判定一次 bash 调用要不要进本面。
 *
 * 返回 `null` = 与本面无关（不是变异的命令 / 整包关了 / 本面档位是 `off`）。
 * 返回 verdict = 命中；`block` 还是 `warn` 由调用方按 `resolveBashFaceMode()` 决定
 * （`releaseOrBlock` 已有那套「同一命令第三次放行」的逃生门，不在这里重复）。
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
	if (resolveBashFaceMode(config, env) === "off") return null;
	if (typeof command !== "string" || !command.trim()) return null;
	const mutation = detectBashMutation(command, { cwd });
	if (!mutation) return null;
	return { mutation, reason: bashMutationReason(command, mutation) };
}
