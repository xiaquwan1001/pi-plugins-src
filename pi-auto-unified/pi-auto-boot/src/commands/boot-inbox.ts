/**
 * `/boot-inbox` TUI 命令的实现（`status` / `set` / `clear` / `pointers`）。
 *
 * hub 侧 per-plugin boot GUI 与 `/v1/ops/boot-list`、`/v1/workspaces/boot-inbox` 路由已删除后，
 * `.pi/boot/INBOX.md` 的库存/写入能力保留在这里：用户显式执行 TUI 命令，不依赖 `PI_BOOT` 开关位。
 * 写入路径复用 `pi-auto-boot/contract` 的 `saveBootInbox`（路径闸 / 原子写 / 备份 / 大小上限），
 * 写前用 `ctx.ui.confirm` 二次确认；环境不支持确认时 fail-closed 拒绝写入。
 */
import path from "node:path";

import {
	HttpError,
	readBootInbox,
	saveBootInbox,
	type BootInboxSaveResult,
	type BootInboxState,
} from "../contract.mjs";

export interface BootInboxCommandUi {
	notify?(message: string, type?: "info" | "warning" | "error"): void;
	confirm?(title: string, message: string): Promise<boolean>;
	input?(title: string, placeholder?: string): Promise<string | undefined>;
}

export interface BootInboxCommandContext {
	cwd: string;
	ui?: BootInboxCommandUi;
}

export interface BootInboxCommandDeps {
	readBootInbox?: typeof readBootInbox;
	saveBootInbox?: typeof saveBootInbox;
	autoStateRoot?: string | null;
}

export const BOOT_INBOX_USAGE =
	"用法：/boot-inbox [status] | /boot-inbox set <文本...> | /boot-inbox clear | /boot-inbox pointers";

function notify(ctx: BootInboxCommandContext, message: string, type: "info" | "warning" | "error" = "info"): void {
	ctx.ui?.notify?.(message, type);
}

function indent(text: string): string {
	return text
		.replace(/\s+$/, "")
		.split("\n")
		.map((line) => `    ${line}`)
		.join("\n");
}

function formatAge(ageMs: number): string {
	const minutes = Math.max(0, Math.floor(ageMs / 60_000));
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
	return `${Math.floor(hours / 24)}d${hours % 24 ? `${hours % 24}h` : ""}`;
}

function formatPointers(view: BootInboxState): string {
	const lines = [`pointers（只读）：${view.pointers.path}`];
	lines.push(`  exists=${view.pointers.exists}；bytes=${view.pointers.bytes ?? 0}；mtime=${view.pointers.mtime ?? "(无)"}`);
	if (view.pointers.tooLarge) lines.push("  内容：(超过大小上限，未读取)");
	else if (view.pointers.readError) lines.push(`  readError：${view.pointers.readError}`);
	else if (!view.pointers.exists) lines.push("  内容：(文件不存在)");
	else if (view.pointers.content === null) lines.push("  内容：(不可读)");
	else if (view.pointers.content.trim() === "") lines.push("  内容：(空)");
	else lines.push(`  内容：\n${indent(view.pointers.content)}`);
	return lines.join("\n");
}

export function formatBootInboxStatus(view: BootInboxState): string {
	const lines = [`pi-auto-boot /boot-inbox · workspace=${view.cwd}`];
	lines.push(`INBOX.md：${view.inbox.path}`);
	lines.push(
		`  状态：${view.inbox.state}` +
			(view.inbox.stale ? "（stale：超过 24h）" : "") +
			(view.inbox.willInject ? "（下次开机注入）" : ""),
	);
	if (view.inbox.ageMs !== null) lines.push(`  年龄：${formatAge(view.inbox.ageMs)}`);
	lines.push(`  mtime：${view.inbox.mtime ?? "(无)"}；bytes=${view.inbox.bytes ?? 0}；tooLarge=${view.inbox.tooLarge}`);
	if (view.inbox.reason) lines.push(`  reason：${view.inbox.reason}`);
	if (view.inbox.readError) lines.push(`  readError：${view.inbox.readError}`);
	if (view.inbox.tooLarge) lines.push("  内容：(超过大小上限，未读取)");
	else if (!view.inbox.exists) lines.push("  内容：(文件不存在)");
	else if (view.inbox.content === null) lines.push("  内容：(不可读)");
	else if (view.inbox.content.trim() === "") lines.push("  内容：(空)");
	else lines.push(`  内容：\n${indent(view.inbox.content)}`);
	lines.push(
		`消费归档（只读）：mapped=${view.consumption.mapped}；dir=${view.consumption.dir ?? "(无)"}；` +
			`count=${view.consumption.archiveCount ?? "?"}；latest=${view.consumption.latestArchive ?? "(无)"}` +
			(view.consumption.latestConsumedAt ? `（${view.consumption.latestConsumedAt}）` : "") +
			(view.consumption.reason ? `；reason=${view.consumption.reason}` : ""),
	);
	lines.push(formatPointers(view));
	return lines.join("\n");
}

function describeError(err: unknown): string {
	if (err instanceof HttpError) {
		return `${err.message}（status=${err.status}${err.code ? `, code=${err.code}` : ""}）`;
	}
	if (err && typeof err === "object" && "message" in err) return String((err as { message: unknown }).message);
	return String(err);
}

function preview(text: string, max = 400): string {
	const trimmed = text.trim();
	return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

type ConfirmOutcome = "yes" | "no" | "unavailable";

async function confirmWrite(ctx: BootInboxCommandContext, title: string, message: string): Promise<ConfirmOutcome> {
	const confirm = ctx.ui?.confirm;
	if (typeof confirm !== "function") return "unavailable";
	const answer = await confirm.call(ctx.ui, title, message);
	return answer === true ? "yes" : "no";
}

export async function runBootInboxCommand(
	args: string,
	ctx: BootInboxCommandContext,
	deps: BootInboxCommandDeps = {},
): Promise<void> {
	const read = deps.readBootInbox ?? readBootInbox;
	const save = deps.saveBootInbox ?? saveBootInbox;
	const raw = String(args ?? "").trim();
	const parsed = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw);
	const sub = (parsed?.[1] ?? "status").toLowerCase();
	const rest = (parsed?.[2] ?? "").trim();
	const autoStateRoot = deps.autoStateRoot ?? null;

	try {
		const view = async (): Promise<BootInboxState> =>
			await read({ rawCwd: ctx.cwd, knownCwds: [ctx.cwd], autoStateRoot });

		if (sub === "status" || sub === "show") {
			notify(ctx, formatBootInboxStatus(await view()), "info");
			return;
		}
		if (sub === "pointers" || sub === "pointer") {
			notify(ctx, formatPointers(await view()), "info");
			return;
		}

		if (sub === "set") {
			let content = rest;
			if (!content) {
				const input = ctx.ui?.input;
				if (typeof input !== "function") {
					notify(ctx, `pi-auto-boot /boot-inbox：缺少内容。${BOOT_INBOX_USAGE}`, "error");
					return;
				}
				const entered = await input.call(ctx.ui, "设置 .pi/boot/INBOX.md 一次性指令", "下一次开机注入的指令");
				if (entered === undefined) {
					notify(ctx, "pi-auto-boot /boot-inbox：已取消，未修改 .pi/boot/INBOX.md。", "info");
					return;
				}
				content = String(entered).trim();
			}
			if (!content) {
				notify(ctx, "pi-auto-boot /boot-inbox：内容为空；清空请用 /boot-inbox clear。", "error");
				return;
			}
			const target = path.join(ctx.cwd, ".pi", "boot", "INBOX.md");
			const outcome = await confirmWrite(
				ctx,
				"写入 .pi/boot/INBOX.md",
				`目标：${target}\n\n将写入一次性指令（写入会刷新 mtime，下次开机注入一次）：\n${preview(content)}\n\n确认写入？`,
			);
			if (outcome === "unavailable") {
				notify(ctx, "pi-auto-boot /boot-inbox：当前环境不支持交互确认（ctx.ui.confirm 不可用），已拒绝写入。", "error");
				return;
			}
			if (outcome !== "yes") {
				notify(ctx, "pi-auto-boot /boot-inbox：已取消，未修改 .pi/boot/INBOX.md。", "info");
				return;
			}
			const saved: BootInboxSaveResult = await save({
				rawCwd: ctx.cwd,
				knownCwds: [ctx.cwd],
				body: { content },
				autoStateRoot,
			});
			notify(
				ctx,
				`pi-auto-boot：已写入 ${saved.inbox.path}（changed=${saved.changed}` +
					`${saved.backup ? `，备份=${saved.backup}` : ""}）；状态=${saved.inbox.state}。`,
				"info",
			);
			return;
		}

		if (sub === "clear" || sub === "reset") {
			const target = path.join(ctx.cwd, ".pi", "boot", "INBOX.md");
			const outcome = await confirmWrite(
				ctx,
				"清空 .pi/boot/INBOX.md",
				`目标：${target}\n\n将写入空内容以清除一次性指令（保存会刷新 mtime，pointers 不受影响）：确认清空？`,
			);
			if (outcome === "unavailable") {
				notify(ctx, "pi-auto-boot /boot-inbox：当前环境不支持交互确认（ctx.ui.confirm 不可用），已拒绝清空。", "error");
				return;
			}
			if (outcome !== "yes") {
				notify(ctx, "pi-auto-boot /boot-inbox：已取消，未修改 .pi/boot/INBOX.md。", "info");
				return;
			}
			const saved: BootInboxSaveResult = await save({
				rawCwd: ctx.cwd,
				knownCwds: [ctx.cwd],
				body: { content: "" },
				autoStateRoot,
			});
			notify(
				ctx,
				`pi-auto-boot：已清空 ${saved.inbox.path}（写入空内容，mtime 已刷新；pointers 未改动` +
					`${saved.backup ? `，备份=${saved.backup}` : ""}）。`,
				"info",
			);
			return;
		}

		notify(ctx, `pi-auto-boot /boot-inbox：未知子命令 ${JSON.stringify(sub)}。${BOOT_INBOX_USAGE}`, "error");
	} catch (err) {
		notify(ctx, `pi-auto-boot /boot-inbox 失败：${describeError(err)}`, "error");
	}
}
