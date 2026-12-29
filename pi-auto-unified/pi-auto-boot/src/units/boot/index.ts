/**
 * 开机简报（`units/boot`）：启动方（例如 `pi-hub boot`）拉起的会话，在**本进程第一次** `session_start` 时
 * 把项目里的「一次性指令」与「工作面指针」拼成一条首轮消息投进本会话，并且**只投一次**。
 *
 * 边界（写进 README 的同一份口径）：
 *   做：判 `PI_BOOT=1`（兼容旧别名 `PI_HUB_BOOT=1`）+ `reason==='startup'` → 读 `.pi/boot/INBOX.md` / `.pi/boot/pointers`
 *       → 认领（rename）→ 投一条 → 审计。
 *   不做：不 spawn/不拉会话（归启动方）、不改启动方配置、不解析项目文档文法（不猜 AGENTS.md、
 *         不解析 `TASKS §7`）、不建账本（rename 即 CAS）、无 boot 位时一律不注入、
 *         不做跨进程投递（归 pi-mailbox）。
 *
 * 消费顺序为什么是「认领优先」而不是「投递成功再删」（2026-12-08 复核 P0）：
 *   宿主扩展面的 `sendUserMessage` 返回 `void`，异步失败只走 emitError ⇒ 「投递成功」不可观测；
 *   而 `await` 它会把 `session_start` 卡到整轮结束。所以只能 fire-and-forget：
 *     同步 rename 认领（CAS，多实例并发只有一个成功）→ 注入（waker 排队，投递时失败已就地 catch）。
 *   认领**不回滚**：注入口拿不到「宿主真投进去了」这个结果（`wake` 只入队，flush 在别的 tick 且自己吞错），
 *   回滚只会在「其实已经投了」的情况下让下一次开机再投一遍。方向是「宁可少发，不可重发」：
 *   认领件留在 `boot-consumed/` 可人工找回。
 *
 * 年龄闸（2026-12-09 P2）：认领前看 INBOX 的 `mtimeMs`，超过 `BOOT_INBOX_STALE_MS` 的当陈旧件 —— 归档后**只丢指令**。
 * 陈旧指令比「没指令」更危险（一星期前写的「今天先做 X」被当成本轮任务照做，没人能看出它是过期的）；
 * 但 `pointers` 是工作面入口，不能连带丢（A1-F1），所以归档后继续拼简报、`audit boot-brief` 记 `inbox: "stale-archived"`。
 */
import fs from "node:fs";
import path from "node:path";

import { audit, bootConsumedRoot } from "pi-auto-core";
import { bootFlagEnabled, sha256Hex } from "pi-plugin-kit";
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

/** INBOX 的保质期：超过 24h 的当陈旧件（归档 + `skip("inbox-stale")`，不投指令但**照投** `pointers`）。 */
export const BOOT_INBOX_STALE_MS = 24 * 60 * 60 * 1000;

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
			// 闸一：只有启动方开机拉起才有这个位。老启动方只给 PI_HUB=1 ⇒ 留一条可观测审计
			// （否则「启动方没升级」又要靠猜）；普通终端/手机手开的会话完全静默。
			if (!bootFlagEnabled(env)) {
				if (env.PI_HUB === "1") skip("no-boot-flag");
				return;
			}
			// 闸二：进程级（不是会话级）。启动方 spawn 不带 sessionStartEvent ⇒ 恒为 startup；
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
			/** rename 认领（CAS）：返回归档路径；失败按 errno 分流后由调用方 return。 */
			const claim = (): { ok: true; target: string } | { ok: false; code: string | null } => {
				try {
					const dir = bootConsumedRoot(cwd);
					const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
					const target = path.join(dir, `${stamp}-${BOOT_INBOX}`);
					fs.mkdirSync(dir, { recursive: true });
					fs.renameSync(inboxPath, target);
					return { ok: true, target };
				} catch (err) {
					return { ok: false, code: (err as NodeJS.ErrnoException)?.code ?? null };
				}
			};

			let claimed: string | null = null;
			/** 陈旧件已归档（指令不进简报，指针照投）：`boot-brief` 审计要能和「本来就没指令」区分开。 */
			let staleArchived = false;
			const hadInbox = fs.existsSync(inboxPath);
			if (hadInbox) {
				// 年龄闸预判：先 stat，超龄候选走「归档后跳过指令」；但**认领后必须再 stat 重验**——
				// 预判与 rename 之间文件可能被新写（旧件换成新件），按旧件时间判新件过期会静默丢新指令。
				let preAgeMs: number | null = null;
				try {
					preAgeMs = now() - fs.statSync(inboxPath).mtimeMs;
				} catch {
					preAgeMs = null; // stat 失败按「不超龄」处理：宁可按老口径投一次，也不要静默丢指令
				}
				const got = claim();
				if (!got.ok) {
					if (got.code === "ENOENT") {
						skip("claimed-by-other", { consumedRoot: bootConsumedRoot(cwd) });
						return;
					}
					// 认领失败（权限/只读 FS）：宁可不投，也不要在没认领的情况下投一次（会重投）。
					skip("claim-failed", { error: String(got.code) });
					return;
				}
				// 认领后按认领件本身重验年龄（不是按 rename 前沿用的旧 stat）。
				let ageMs: number | null = preAgeMs;
				try {
					ageMs = now() - fs.statSync(got.target).mtimeMs;
				} catch {
					ageMs = preAgeMs;
				}
				if (ageMs !== null && ageMs > BOOT_INBOX_STALE_MS) {
					staleArchived = true;
					skip("inbox-stale", {
						ageMin: Math.round(ageMs / 60_000),
						consumedPath: got.target,
						error: null,
					});
					// 不 return：`pointers` 是工作面入口，陈旧指令归陈旧指令（A1-F1）
				} else {
					claimed = got.target;
				}
			}

			const inboxText = claimed ? readText(claimed) : null;
			const inboxState = claimed ? "claimed" : staleArchived ? "stale-archived" : "none";
			const brief = assembleBootBrief({ inbox: inboxText, pointers });
			if (!brief) {
				skip("no-brief", { pointers: pointers.length, dropped: parsed.dropped, inbox: inboxState });
				return;
			}

			const bytes = Buffer.byteLength(brief, "utf8");
			try {
				inject(brief, { deliverAs: "steer" }, cwd);
			} catch (err) {
				// 生产装配里 `inject` 是 waker 的入队（不抛；真投递在 flush，那里已 catch 并记 `wake-failed`），
				// 所以这里只兜住「换了个注入口」的情况：**不回滚**（见文件头「认领不回滚」），
				// 认领件留在 consumedPath 供人工找回。此前那段 rename 回滚在生产路径上不可达。
				skip("inject-failed", { error: String(err), bytes, consumedPath: claimed });
				return;
			}

			audit({
				kind: "boot-brief",
				cwd,
				bytes,
				// sha 只做事后核对「这次投的是哪一版」，**不作闸**（同一段话再写一次是新的指令）。
				sha: sha256Hex(brief).slice(0, 12),
				inbox: inboxState,
				consumedPath: claimed,
				pointers: pointers.filter((p) => (p.text ?? "").trim()).map((p) => p.path),
				dropped: parsed.dropped,
			});
		},
	};
}
