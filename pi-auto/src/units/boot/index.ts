/**
 * 开机简报（`units/boot`）：`pi-hub boot` 拉起的会话，在**本进程第一次** `session_start` 时
 * 把项目里的「一次性指令」与「工作面指针」拼成一条首轮消息投进本会话，并且**只投一次**。
 *
 * 边界（写进 README 的同一份口径）：
 *   做：判 `PI_HUB_BOOT=1` + `reason==='startup'` → 读 `.pi/boot/INBOX.md` / `.pi/boot/pointers`
 *       → 认领（rename）→ 投一条 → 审计。
 *   不做：不 spawn/不拉会话（归 pi-hub）、不改 hub 配置、不解析项目文档文法（不猜 AGENTS.md、
 *         不解析 `TASKS §7`）、不建账本（rename 即 CAS）、无 boot 位时一律不注入、
 *         不做跨进程投递（归 pi-mailbox）。
 *
 * 消费顺序为什么是「认领优先」而不是「投递成功再删」（2026-12-08 复核 P0）：
 *   宿主扩展面的 `sendUserMessage` 返回 `void`，异步失败只走 emitError ⇒ 「投递成功」不可观测；
 *   而 `await` 它会把 `session_start` 卡到整轮结束。所以只能 fire-and-forget：
 *     同步 rename 认领（CAS，多实例并发只有一个成功）→ 注入 → **同步抛**则 rename 回。
 *   接受的一次性损失：认领后掉电 = 少投一次（原件留在状态根，可人工找回）。方向是「宁可少发，不可重发」。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { audit, bootConsumedRoot } from "../../kit/paths.ts";
import {
	assembleBootBrief,
	type BootPointerContent,
	headLines,
	parseBootPointers,
} from "../../policy/boot-brief.ts";

/** `.pi/boot/` 下两个约定文件（相对项目根）。 */
export const BOOT_DIR = path.join(".pi", "boot");
export const BOOT_INBOX = "INBOX.md";
export const BOOT_POINTERS = "pointers";

export interface BootBriefDeps {
	/** 投递口（装配时传 `waker.wake`，本单元不持有 pi 宿主）。第三条参数是会话 cwd（= 项目根）。 */
	inject: (text: string, options: { deliverAs: "steer" }, cwd: string) => void;
	env?: NodeJS.ProcessEnv;
	/** 注入时钟（测试用）：返回 epoch ms。 */
	now?: () => number;
}

export interface BootStartEvent {
	reason?: string;
}

export interface BootBriefUnit {
	/** `session_start` 的收尾调用点（cwd 由入口从 `ctx` 取，单元不碰宿主对象）。 */
	onSessionStart(event: BootStartEvent, cwd: string): void;
}

function readText(file: string): string | null {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return null; // ENOENT/EACCES 一律当「没有」，不抛（开机阶段任何异常都不该把会话带崩）
	}
}

export function createBootBriefUnit({ inject, env = process.env, now = () => Date.now() }: BootBriefDeps): BootBriefUnit {
	return {
		onSessionStart(event: BootStartEvent, cwd: string): void {
			const bootDir = path.join(cwd, BOOT_DIR);
			const inboxPath = path.join(bootDir, BOOT_INBOX);
			const pointersPath = path.join(bootDir, BOOT_POINTERS);
			const skip = (reason: string, extra: Record<string, unknown> = {}) =>
				audit({ kind: "boot-brief skip", reason, cwd, ...extra });
			// 闸一：只有 hub 开机拉起才有这个位。老 hub 只给 PI_HUB=1 ⇒ 留一条可观测审计
			// （否则「hub 没升级」又要靠猜）；普通终端/手机手开的会话完全静默。
			if (env.PI_HUB_BOOT !== "1") {
				if (env.PI_HUB === "1") skip("no-boot-flag");
				return;
			}
			// 闸二：进程级（不是会话级）。hub spawn 不带 sessionStartEvent ⇒ 恒为 startup；
			// 同进程 `/new`、`/reload`、`/resume`、fork 都不是 ⇒ 不会被二次注入。
			if (event.reason !== "startup") {
				skip("not-startup", { startReason: event.reason ?? null });
				return;
			}

			// 指针：先读 spec 再逐条取头部 N 行（读不到的那条不撑起简报，但条数进审计）。
			const parsed = parseBootPointers(readText(pointersPath));
			const pointers: BootPointerContent[] = parsed.specs.map((spec) => ({
				...spec,
				text: (() => {
					const raw = readText(path.join(cwd, spec.path));
					return raw === null ? null : headLines(raw, spec.lines);
				})(),
			}));
			// 认领（同步 CAS）：**先 rename 再读内容**。唯一判据是 rename 是否成功 ——
			// 不存在「读到内容却没认领成功」的窗口。ENOENT 且事前确实有 INBOX ⇒ 另一个实例先认领了。
			let claimed: string | null = null;
			const hadInbox = fs.existsSync(inboxPath);
			if (hadInbox) {
				try {
					const dir = bootConsumedRoot(cwd);
					const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
					const target = path.join(dir, `${stamp}-${BOOT_INBOX}`);
					fs.mkdirSync(dir, { recursive: true });
					fs.renameSync(inboxPath, target);
					claimed = target;
				} catch (err) {
					const code = (err as NodeJS.ErrnoException)?.code;
					if (code === "ENOENT") {
						skip("claimed-by-other", { consumedRoot: bootConsumedRoot(cwd) });
						return;
					}
					// 认领失败（权限/只读 FS）：宁可不投，也不要在没认领的情况下投一次（会重投）。
					skip("claim-failed", { error: String(err) });
					return;
				}
			}

			const inboxText = claimed ? readText(claimed) : null;
			const brief = assembleBootBrief({ inbox: inboxText, pointers });
			if (!brief) {
				skip("no-brief", { pointers: pointers.length, dropped: parsed.dropped, inbox: claimed !== null });
				return;
			}

			const bytes = Buffer.byteLength(brief, "utf8");
			try {
				inject(brief, { deliverAs: "steer" }, cwd);
			} catch (err) {
				// 只有同步抛能回滚（异步失败宿主只 emitError，见文件头）。回滚 = 原件放回去，下次再来。
				if (claimed) {
					try {
						fs.renameSync(claimed, inboxPath);
					} catch {
						audit({ kind: "boot-brief rollback-failed", cwd, from: claimed });
					}
				}
				skip("inject-failed", { error: String(err), bytes });
				return;
			}

			audit({
				kind: "boot-brief",
				cwd,
				bytes,
				// sha 只做事后核对「这次投的是哪一版」，**不作闸**（同一段话再写一次是新的指令）。
				sha: createHash("sha256").update(brief).digest("hex").slice(0, 12),
				inbox: claimed ? "claimed" : "none",
				consumedPath: claimed,
				pointers: pointers.filter((p) => (p.text ?? "").trim()).map((p) => p.path),
				dropped: parsed.dropped,
			});
		},
	};
}
