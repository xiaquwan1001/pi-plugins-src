/**
 * 开机简报的**纯策略**（`policy/` 层：只 import kit，零 fs、零 pi 宿主、零状态）。
 *
 * 输入是「已经读到手的文本」，输出是要注入的那一条消息（或 `null` = 什么都不投）。
 * 读文件、认领、注入的顺序与回滚全在 `units/boot/index.ts`；这里只判「内容够不够、怎么排版」。
 *
 * 为什么策略这么薄（2026-12-08 复核结论）：
 *   - 项目文档文法归项目自己（`AGENTS.md`），本包**不解析** `TASKS §7` 之类的标题层级；
 *     项目要指什么就在 `.pi/boot/pointers` 里逐行写 `path` 或 `path:N`，这里只认这两种形态。
 *   - 「空内容不许发空消息」是硬口径（`criterion-self-proof`：空夹具必 SKIP，不得 PASS）：
 *     INBOX 空白、指针全读不到 ⇒ 返回 `null`，调用方记 `skip` 而不是投一条空简报。
 */

import { notifyTag } from "pi-plugin-kit";

/** 指针缺省取多少行（与 `.pi/boot/pointers` 里不写 `:N` 时同口径）。 */
export const BOOT_POINTER_DEFAULT_LINES = 20;
/** 单条指针最多取多少行（防一次开机把整份文件塞进上下文）。 */
export const BOOT_POINTER_MAX_LINES = 200;

export interface BootPointerSpec {
	/** 相对项目根的路径（绝对路径与 `..` 越界一律拒绝，见 `parseBootPointers`）。 */
	path: string;
	/** 取头部多少行。 */
	lines: number;
}

/** 已读到手的一条指针内容；`text` 为 `null` 表示读不到/为空（不撑起简报）。 */
export interface BootPointerContent extends BootPointerSpec {
	text: string | null;
}

export interface BootBriefInput {
	/** `.pi/boot/INBOX.md` 的原文；`null` = 文件不存在。 */
	inbox: string | null;
	pointers: BootPointerContent[];
}

/**
 * 解析 `.pi/boot/pointers`：一行一个条目，`path` 或 `path:N`。
 * 空白行与 `#` 开头的注释行跳过；绝对路径 / 含 `..` / `N` 不是正整数 ⇒ 丢弃该行（由调用方审计条数）。
 */
export function parseBootPointers(raw: string | null): { specs: BootPointerSpec[]; dropped: number } {
	if (!raw) return { specs: [], dropped: 0 };
	const specs: BootPointerSpec[] = [];
	let dropped = 0;
	for (const line of raw.split("\n")) {
		const entry = line.trim();
		if (!entry || entry.startsWith("#")) continue;
		const m = /^(.*?)(?::(\d+))?$/.exec(entry);
		const file = (m?.[1] ?? "").trim();
		const n = m?.[2] === undefined ? BOOT_POINTER_DEFAULT_LINES : Number(m[2]);
		const relative = file && !file.startsWith("/") && !file.split("/").includes("..");
		if (!relative || !Number.isInteger(n) || n <= 0) {
			dropped += 1;
			continue;
		}
		specs.push({ path: file, lines: Math.min(n, BOOT_POINTER_MAX_LINES) });
	}
	return { specs, dropped };
}

/** 取前 `lines` 行（保留原文缩进/行尾空白差异不敏感：只按行切，不 trim 每一行）。 */
export function headLines(text: string, lines: number): string {
	const all = text.split("\n");
	// 末尾换行会多切出一个空串，别让它占一行配额。
	const end = all.length > 0 && all[all.length - 1] === "" ? all.length - 1 : all.length;
	return all.slice(0, Math.max(0, Math.min(lines, end))).join("\n").replace(/\s+$/, "");
}

/**
 * 拼一条开机简报；**没有任何可用内容时返回 `null`**（调用方据此记 skip，绝不投空消息）。
 *
 * 形态：抬头 → `[一次性指令]`（若 INBOX 非空）→ `[工作面指针]`（若至少一条非空）→ 结尾一行收口口径。
 * 指针只输出「路径 + 行数」指针行，不内联正文（与 kickoff 同型：先读文件再动手）；
 * `p.text` 仍参与「可读且非空」判定，避免投出指向空文件/不存在文件的指针。
 */
export function assembleBootBrief({ inbox, pointers }: BootBriefInput): string | null {
	const inboxText = inbox?.trim() ? inbox.trim() : null;
	const usable = pointers.filter((p) => (p.text ?? "").trim().length > 0);
	if (!inboxText && usable.length === 0) return null;

	const parts = [`${notifyTag("auto", "boot")} 开机简报：直接按下面的内容继续（不用再问「做什么」）。`];
	if (inboxText) {
		parts.push(`\n[一次性指令] .pi/boot/INBOX.md（读完已被认领，不会重发）\n${inboxText}`);
	}
	if (usable.length) {
		const sections = usable.map((p) => `--- ${p.path}（前 ${p.lines} 行）---\n先读 ${p.path} 前 ${p.lines} 行`);
		parts.push(`\n[工作面指针] 只读，按项目自己的时间权重规则判断新旧\n${sections.join("\n\n")}`);
	}
	parts.push("\n收口：指针只是入口，工作面以项目文档为准。");
	return parts.join("\n");
}
