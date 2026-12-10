/**
 * brief 这个产物的口径：尺寸上限、落盘归档、交接开场消息。
 *
 * 为什么单独成文件：`session_handoff`（tool）与 `/handoff-new`（命令，pi-auto 也会直接派发）两条通道
 * 共用同一套上限与同一份归档格式 —— 上限写在两处就会漂移成「tool 拒了、命令收了」。
 *
 * 归档只是**审计/复现**用的：交接真正依赖的是内存里的 brief（`Pending`），所以这里写不进去只返回
 * `undefined`，不阻断交接。
 */
import fs from "node:fs";
import path from "node:path";

import { notifyTag } from "pi-plugin-kit";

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
 * 交接开场消息的尾巴：告诉新会话它是被交接出来的，说明哪些东西跟着换了会话、哪些还在。
 * 这段是 `pi-auto` 的 `auto_switch` 与后台命令跨会话存活口径的**唯一**说明点，别删。
 */
const LOOP_HINT =
	"\n\n---\n(This session was created by a handoff from the previous session; the brief above is the task. " +
	"If you need more autonomous rounds, keep the auto switch on yourself (`auto_switch`). Disk-backed timers " +
	"and background commands (pi-auto `auto_timer` / `auto_bg`) live in the process under the same pid, so they " +
	"survive the swap and can still wake you; foreground commands and subagent bindings ended with the previous " +
	"session.)";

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
 * 把 brief 归档到 `<briefDir>/<ISO 时间戳>-<sessionId 前 8 位>.md`（写在文件头里的是这次交接的来源）。
 * 返回路径，失败返回 `undefined`（best-effort：交接本身不依赖这个文件）。
 */
export function saveBrief(
	briefDir: string,
	brief: string,
	meta: { sessionId: string; sessionFile?: string; cwd: string; goal?: string },
	now: Date = new Date(),
): string | undefined {
	try {
		fs.mkdirSync(briefDir, { recursive: true });
		const stamp = now.toISOString().replace(/[:.]/g, "-");
		const file = path.join(briefDir, `${stamp}-${meta.sessionId.slice(0, 8)}.md`);
		const header = [
			`<!-- handoff ${now.toISOString()} -->`,
			`from-session: ${meta.sessionId}`,
			`from-file: ${meta.sessionFile ?? "-"}`,
			`cwd: ${meta.cwd}`,
			meta.goal ? `goal: ${meta.goal}` : "",
			"",
			"",
		].join("\n");
		fs.writeFileSync(file, header + brief + "\n");
		return file;
	} catch {
		return undefined;
	}
}
