/**
 * 把收件箱消息里的附件路径引用（`attachments[]`，契约 §2）变成 pi 原生 user content：
 * 图片读成 base64 的 `ImageContent`，其余只把 `[附件] <path>` 追加进正文 —— 读方**不复制字节**，
 * 也不把非图片塞进 content（pi 没有通用文件附件输入）。
 *
 * 安全边界（硬要求）：路径必须是绝对路径，且 realpath 后落在 `mailboxRoot()` 或上传目录白名单
 * （`uploadsDirs()`，见 `docs/contract-mailbox.md` §2）的子树内 —— 比前缀而不是比字符串，挡 `../` 穿越
 * 与符号链接绕过；不存在 / 非普通文件 / 超过上限 / 读失败 ⇒ 该条降级为正文引用，
 * 记一行 `logs/error.log`，**不让整条消息失败**。
 *
 * 纯 TS 模块（index.ts 装配、Node 直接剥类型运行；不 import pi 的运行时，只用结构化类型）。
 */
import fs from "node:fs";
import path from "node:path";

import { agentDir, expandHome } from "pi-plugin-kit";

import type { InboxAttachment } from "./delivery.ts";
import { logLine } from "./log.mjs";
import { expandHomeTilde, mailboxRoot } from "./paths.mjs";

/** 单附件上限：默认不限制（0 = 无限）；`PI_MAILBOX_MAX_ATTACHMENT_BYTES` 设正数才启用。 */
export function maxAttachmentBytes(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): number {
	const n = Number(env.PI_MAILBOX_MAX_ATTACHMENT_BYTES ?? "");
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** pi 原生 content 数组的元素（形状与 `TextContent` / `ImageContent` 一致，不依赖 pi-ai 的类型包）。 */
export type UserContentPart =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

/** `pi.sendUserMessage(content)` 接受的形状：无附件时仍是纯字符串（零回归）。 */
export type UserContent = string | UserContentPart[];

const IMAGE_MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".bmp": "image/bmp",
	".heic": "image/heic",
};

/**
 * 附件白名单根（见 `docs/contract-mailbox.md` §2）：
 * - `PI_MAILBOX_UPLOAD_DIRS` 设了 ⇒ 按 `path.delimiter` 拆成多个根（每项 trim、展开 `~`、resolve）后只认这些；
 * - 否则回退兼容旧的 `PI_HUB_UPLOAD_DIR`（单根；hub 拉起的子进程继承 env 的旧形态）；
 * - 两者都没设 ⇒ 默认 `<agentDir>/uploads`（本包默认根）+ `~/.cache/pi-hub/uploads`（**兼容旧路径**：
 *   旧 hub 项目留下的附件路径仍可读，新调用方应设 `PI_MAILBOX_UPLOAD_DIRS`）。
 */
export function uploadsDirs(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string[] {
	const configured = env.PI_MAILBOX_UPLOAD_DIRS?.trim();
	if (configured) {
		const roots = configured
			.split(path.delimiter)
			.map((part) => part.trim())
			.filter(Boolean)
			.map((part) => path.resolve(expandHomeTilde(part, env)));
		if (roots.length > 0) return roots;
	}
	// 兼容（deprecated）：旧 hub 私有 env；新调用方用 PI_MAILBOX_UPLOAD_DIRS。
	const legacy = env.PI_HUB_UPLOAD_DIR?.trim();
	if (legacy) return [path.resolve(expandHomeTilde(legacy, env))];
	// `HOME` 优先（与 `agentDir()` 同口径）：单元能在一份临时家目录里同时造出两个根。
	// kit 的 `homeDir(env)` 未导出；`expandHome("~", env)` 与它共用同一实现（env.HOME trim 后优先，否则系统家目录）。
	const home = expandHome("~", env);
	return [path.join(agentDir(env), "uploads"), path.join(home, ".cache", "pi-hub", "uploads")].map((root) =>
		path.resolve(root),
	);
}

/** 缺 `mimeType` 时按扩展名猜；不是已知图片扩展名 ⇒ undefined（走正文引用）。 */
export function guessImageMimeType(filePath: string): string | undefined {
	return IMAGE_MIME_BY_EXT[path.extname(filePath).toLowerCase()];
}

function realpathOrResolve(target: string): string {
	try {
		return fs.realpathSync(target);
	} catch {
		return path.resolve(target);
	}
}

/** `target` 是否等于根或在根子树内（都已是绝对/realpath 形态）。 */
function isWithin(root: string, target: string): boolean {
	const resolvedRoot = realpathOrResolve(root);
	return target === resolvedRoot || target.startsWith(`${resolvedRoot}${path.sep}`);
}

type ResolvedAttachment =
	| { ok: true; realPath: string; mimeType: string }
	| { ok: false; reason: string };

/** 校验 + 定 mime；不读内容（读只发生在确定是图片之后）。 */
function resolveAttachment(rawPath: unknown, declaredMime: unknown): ResolvedAttachment {
	if (typeof rawPath !== "string" || !rawPath.trim()) return { ok: false, reason: "empty-path" };
	if (!path.isAbsolute(rawPath)) return { ok: false, reason: "not-absolute" };
	let realPath: string;
	try {
		realPath = fs.realpathSync(rawPath);
	} catch {
		return { ok: false, reason: "not-found" };
	}
	if (![mailboxRoot(), ...uploadsDirs()].some((root) => isWithin(root, realPath))) {
		return { ok: false, reason: "outside-allowlist" };
	}
	let stat: fs.Stats;
	try {
		stat = fs.statSync(realPath);
	} catch {
		return { ok: false, reason: "not-found" };
	}
	if (!stat.isFile()) return { ok: false, reason: "not-regular-file" };
	const cap = maxAttachmentBytes();
	if (cap > 0 && stat.size > cap) return { ok: false, reason: "too-large" };
	const mimeType =
		(typeof declaredMime === "string" && declaredMime.trim() ? declaredMime.trim() : guessImageMimeType(realPath)) ?? "";
	if (!mimeType) return { ok: false, reason: "unknown-mime" };
	return { ok: true, realPath, mimeType };
}

function logAttachmentFallback(attachmentPath: string, reason: string): void {
	logLine("error", { where: "attachment", path: attachmentPath, reason });
}

/**
 * 组装本次注入的 content。
 *
 * - 无附件（或空数组）⇒ 原样返回 `text`（与改动前完全一致的纯字符串，零回归）；
 * - 图片附件 ⇒ `[{type:"text",text: 正文+非图片附件路径}, {type:"image",…}, …]`，文本在前；
 * - 非图片附件 ⇒ 不进数组，路径以 `[附件] <path>` 追加到正文尾部（最后那个文本元素里）；
 * - 解析/读取失败的每条都降级成同样的正文引用，并记一行 `error.log`（不让整条消息 `.bad`）。
 */
export function buildUserContent(text: string, attachments?: InboxAttachment[] | null): UserContent {
	const list = Array.isArray(attachments) ? attachments : [];
	if (!list.length) return text;
	const refs: string[] = [];
	const images: UserContentPart[] = [];
	for (const attachment of list) {
		const rawPath = typeof attachment?.path === "string" ? attachment.path : "";
		const resolved = resolveAttachment(rawPath, attachment?.mimeType);
		if (!resolved.ok) {
			logAttachmentFallback(rawPath, resolved.reason);
			refs.push(rawPath);
			continue;
		}
		const mimeType = resolved.mimeType.toLowerCase();
		if (!mimeType.startsWith("image/")) {
			refs.push(rawPath); // pi 没有通用文件附件输入：只给路径
			continue;
		}
		try {
			images.push({ type: "image", data: fs.readFileSync(resolved.realPath).toString("base64"), mimeType });
		} catch (error) {
			logAttachmentFallback(rawPath, `read:${String(error)}`);
			refs.push(rawPath);
		}
	}
	const body = refs.length ? [text, ...refs.map((ref) => `[附件] ${ref}`)].filter(Boolean).join("\n") : text;
	if (!images.length) return body;
	const parts: UserContentPart[] = body ? [{ type: "text", text: body }] : [];
	parts.push(...images);
	return parts;
}
