/**
 * brief 这个产物的口径：尺寸上限、落盘归档、交接开场消息。
 *
 * 为什么单独成文件：`session_handoff`（tool）与 `/handoff-new`（命令，pi-auto 也会直接派发）两条通道
 * 共用同一套上限与同一份归档格式 —— 上限写在两处就会漂移成「tool 拒了、命令收了」。
 *
 * 归档只是**审计/复现**用的：交接真正依赖的是内存里的 brief（`Pending`），所以这里写不进去只返回
 * `undefined`，不阻断交接。
 */
import { KICKOFF_POINTER_PREFIX, kickoffBodyFor, kickoffPointerBody, notifyTag, saveKickoffBrief } from "pi-plugin-kit";

/**
 * brief 长度下限的唯一判据：`session_handoff`（tool）与 `/handoff-new`（命令，pi-auto 也会直接派发）都调它。
 *
 * 以前只有 tool 路径查 `minBriefChars`：手敲 `/handoff-new <两个词>`（或拿工具拿不到的旧 brief 重放）
 * 都能绕过它，「brief 必须自包含」的承诺只在模型那条路上成立。返回 `undefined` = 通过，
 * 返回字符串 = 拒收文案（两条路径用同一句话，不各写一份门槛与说法）。
 */
export function assertBriefLength(brief: string, config: { minBriefChars: number }): string | undefined {
	if (brief.length >= config.minBriefChars) return undefined;
	return `Brief is too short (< ${config.minBriefChars} chars) to be self-contained. Include background, paths, to-dos and acceptance checks.`;
}

/** brief 的硬上限（32 KiB）：更大的内容应当写成文件、让 brief 引用路径。 */
export const MAX_BRIEF_BYTES = 32 * 1024;

/**
 * 交接开场消息的尾巴：只说**这个新会话会遇到的事实**（哪些东西跟着换了会话、哪些还在）。
 * 常驻规矩（brief 怎么写、收工口径）在 AGENTS.md/技能里，注入正文只留标签+事实+下一步，
 * 不在这里重复抄一遍 —— 每一条交接开场都背 500 字符的英文说明是白烧上下文。
 */
const LOOP_HINT =
	"\n\n---\n(handoff：上面的 brief 就是任务。后台计时器/后台命令随本进程存活，换会话仍能叫醒你；" +
	"前台命令与子代理绑定已随上一会话结束。)";

/**
 * 指针模式的尾巴：同样的**只有这个新会话会遇到的事实**，但不把「文件就是任务」说成命令 ——
 * 否则又回到「照着清单开工」。
 */
const POINTER_HINT =
	"\n\n---\n(handoff：后台计时器/后台命令随本进程存活，换会话仍能叫醒你；前台命令与子代理绑定已随上一会话结束。)";

/**
 * 指针模式的正文（**不带**来源标签与尾巴）：给 TUI 的 `buildPointerKickoff` 与 hub 的 `POST /v1/sessions/:id/prompt`
 * 的 `brief` 字段共用一份，两边措辞不会漂。
 *
 * 刻意不抄 brief 里的具体待办：这份文字的唯一职责是「告诉新会话文件在哪、什么时候读」，
 * 一旦把目标也列出来，新会话就会跳过规划直接照着干（`kickoffMode:"pointer"` 要解决的正是这个）。
 */
const READ_HINT = "\n先用 handoff_read({}) 读取；不可用时用 read 读上面的路径。";

/** For discovery and matching only. Never use a path parsed from a message for I/O. */
export function kickoffPointerIn(prompt: string): string | undefined {
	if (!prompt.startsWith(notifyTag("handoff", "kickoff"))) return;
	const parts = prompt.split(KICKOFF_POINTER_PREFIX);
	if (parts.length !== 2) return;
	const lines = parts[1].split("\n", 3);
	if (lines[1]?.startsWith("  ") && lines[2] === READ_HINT.trim()) return lines[1].slice(2);
}

export function pointerBody(briefFile: string, briefBytes?: number): string {
	return kickoffPointerBody(briefFile, briefBytes) + READ_HINT;
}

/** 指针模式的 kickoff 消息：来源标签 + `# goal` 标题 + `pointerBody` + 尾巴。 */
export function buildPointerKickoff(body: string, goal?: string): string {
	return `${notifyTag("handoff", "kickoff")} ` + (goal ? `# ${goal}\n\n${body}` : body) + POINTER_HINT;
}

/**
 * 两条通道（provider 的 pending 与 `/handoff-new` 命令）共用的一次「kickoff 怎么发」判定。
 *
 * `pointer` 只有在**文件真的在盘上**时才成立：写不进去就退回全文注入 —— 宁可啰嗦，也不能让新会话
 * 拿到一个读不到文件的指针（那才是丢交接）。
 */
export function kickoffFor(input: {
	mode: "pointer" | "full";
	brief: string;
	goal?: string;
	briefFile?: string;
}): { text: string; mode: "pointer" | "full" } {
	const planned = kickoffBodyFor({ mode: input.mode, brief: input.brief, briefFile: input.briefFile });
	if (planned.mode === "pointer") {
		return { text: buildPointerKickoff(planned.body + READ_HINT, input.goal), mode: "pointer" };
	}
	return { text: buildKickoff(input.brief, input.goal), mode: "full" };
}

/**
 * 新会话的第一条消息：来源标签 + `# goal` 标题（有 goal 时）+ brief + 交接说明。
 *
 * 标签（`【pi:handoff:kickoff】`）是**机械区分**用的：这条不是人敲的，是上一个会话交接过来的。
 * 标签只在消息里，不进 brief 归档文件（归档的是 brief 正文，标签属于投递面）。
 */
export function buildKickoff(brief: string, goal?: string): string {
	return `${notifyTag("handoff", "kickoff")} ` + (goal ? `# ${goal}\n\n${brief}` : brief) + LOOP_HINT;
}

/**
 * 用来源、规范目录、目标与正文生成稳定的归档路径。重试保留原文件与指针；
 * 目录或任务变化不共用归档。写失败返回 undefined，由调用方改发全文。
 */
export function saveBrief(
	briefDir: string,
	brief: string,
	meta: { sessionId: string; sessionFile?: string; cwd: string; goal?: string; source?: string },
	now: Date = new Date(),
): string | undefined {
	return saveKickoffBrief(briefDir, brief, meta, now);
}
