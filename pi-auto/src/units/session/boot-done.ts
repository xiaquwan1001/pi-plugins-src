/**
 * 开机会话「干完播报」：`PI_HUB_BOOT=1` 的会话在 `auto_switch off` 时往微信通道发一条结论。
 *
 * 为什么触发点是 `off`（而不是 `session_end` 或 settle 的「末轮结束」）：
 *   `off` 是本机唯一「人/agent 已决定收工」的信号，而且能拿到人写的 `note` / `next` 当摘要正文；
 *   `session_end` 在 `/reload`、`/new`、被 reap、被 kill 时同样会响（被杀的会话没有可播报的结论），
 *   按它发会把「换扩展实例」也当成收工。方向是「宁可少发」：只认 explicit off。
 *
 * 边界：
 *   做：判 `PI_HUB_BOOT=1` → 幂等认领（`<autoRoot>/boot-done/<sessionId>.json`，`wx` 排他创建）
 *       → spawn `pi-wechat-gateway send <slug> <text> --priority=now` → 审计。
 *   不做：不 import 网关内部模块、不加依赖、不自己判免打扰时段（网关按 priority 自己排队）；
 *         不因网关不可用/超时/失败改变 off 的语义与返回值（只记审计）。
 *
 * 幂等：off 可能被连调两次、`/reload` 之后又 off 一次；认领文件成功才算「第一次」。
 * 没送出去的（no-gateway / send-failed）会**释放认领**：发失败不算「发过」，后来的 off 可以重试。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { audit, autoRoot } from "../../kit/paths.ts";

/** 网关 CLI 的硬超时：写 outbox 是毫秒级动作，超这么久按失败处理（off 不因此失败）。 */
export const BOOT_DONE_TIMEOUT_MS = 15_000;

/** 播报正文上限（网关/微信都是按条投递，太长没意义）。 */
export const BOOT_DONE_MAX_CHARS = 400;
/** note / next 单行上限：两行都超也不会把正文推过 400。 */
const LINE_MAX_CHARS = 150;

export interface BootDoneInput {
	cwd: string;
	sessionId: string;
	/** 会话开始时刻（ISO）：算「用时」。读不到就省略这一段。 */
	startedAt?: string;
	/** `auto_switch off` 的 note（收工原因/结论）。 */
	note?: string;
	/** `auto_switch off` 的 next（下一批要干什么）。 */
	next?: string;
}

/** 只有启动方开机拉起的会话才播报（子代理、人手开的交互会话一律不发）。 */
export function bootDoneEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_HUB_BOOT === "1";
}

/** 网关只把 slug 当标签（出站前缀 `[slug]`），无副作用；按目录给个稳定名字便于人认。 */
export function bootDoneSlug(cwd: string): string {
	const base = path.basename(cwd).replace(/[^A-Za-z0-9_.@-]+/g, "_").replace(/^_+|_+$/g, "");
	return `boot-${base || "session"}`.slice(0, 64);
}

/**
 * 幂等认领文件：`<autoRoot>/boot-done/<sessionId 扁平名>-<sha8>.json`。
 * 放状态根（与 session/timers/bg/next 同根），不新开根；按 sessionId 而不是 pid —— `/reload` 换实例不换会话。
 */
export function bootDoneMarkerPath(sessionId: string): string {
	const safe = sessionId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 40) || "session";
	const tag = createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
	return path.join(autoRoot(), "boot-done", `${safe}-${tag}.json`);
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat;
}

/**
 * 播报正文（纯函数，≤5 行 / ≤400 字符）：
 *   `【完成】<basename> · <HH:MM> · 用时 <Nm>`
 *   `note: …`  /  `next: …`  （有才有）
 *   `session <sessionId 前 8 位>`
 * note 与 next 都空 ⇒ 一行 `【完成】<basename> · <HH:MM>（无摘要）`。
 */
export function bootDoneText(input: BootDoneInput, now = Date.now()): string {
	const at = new Date(now);
	const name = path.basename(input.cwd) || input.cwd;
	const hhmm = `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
	const note = clip(String(input.note ?? ""), LINE_MAX_CHARS);
	const next = clip(String(input.next ?? ""), LINE_MAX_CHARS);
	if (!note && !next) return clip(`【完成】${name} · ${hhmm}（无摘要）`, BOOT_DONE_MAX_CHARS);

	const elapsed = Date.parse(String(input.startedAt ?? ""));
	const mins = Number.isFinite(elapsed) ? Math.max(0, Math.round((now - elapsed) / 60_000)) : null;
	const head = `【完成】${name} · ${hhmm}${mins === null ? "" : ` · 用时 ${mins}m`}`;
	const lines = [head];
	if (note) lines.push(`note: ${note}`);
	if (next) lines.push(`next: ${next}`);
	lines.push(`session ${input.sessionId.slice(0, 8)}`);
	return lines.join("\n").slice(0, BOOT_DONE_MAX_CHARS);
}

/** 网关不可用（CLI 找不到）与发送失败要分开：一个是「本机没装/没在 PATH」，一个是「叫了但没成」。 */
class NoGatewayError extends Error {
	constructor(message = "pi-wechat-gateway CLI 未找到") {
		super(message);
		this.name = "NoGatewayError";
	}
}

function isExecutable(file: string): boolean {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * 解析网关 CLI 的绝对路径：`PI_AUTO_WECHAT_CLI` 覆盖 > PATH 里的 `pi-wechat-gateway` >
 * `~/.local/bin/pi-wechat-gateway`（pi 进程的 PATH 常缺 `~/.local/bin`，实测）。找不到返回 null。
 *
 * 先同步解析、再 spawn 一次：spawn 是 detached + unref 的（pi 退出不该等它），
 * 多候选回退若发生在进程将要退出时会被静默丢掉。
 */
export function resolveGatewayCli(env: NodeJS.ProcessEnv = process.env): string | null {
	const override = (env.PI_AUTO_WECHAT_CLI ?? "").trim();
	if (override) return isExecutable(override) ? override : null;
	for (const dir of (env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, "pi-wechat-gateway");
		if (isExecutable(candidate)) return candidate;
	}
	const home = (env.HOME ?? "").trim() || homedir();
	const local = path.join(home, ".local", "bin", "pi-wechat-gateway");
	return isExecutable(local) ? local : null;
}

type RunResult = { ok: true } | { ok: false; error: string; notFound?: boolean };

/** spawn 一次 CLI 并等它退出（带硬超时）；stdout/stderr 一律丢弃，结果只看退出码。 */
function runCli(cli: string, args: string[], opts: { env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<RunResult> {
	return new Promise<RunResult>((resolve) => {
		let settled = false;
		let child: ReturnType<typeof spawn>;
		const finish = (result: RunResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const timer = setTimeout(() => {
			try {
				child?.kill("SIGKILL");
			} catch {
				/* 已经退了 */
			}
			finish({ ok: false, error: `timeout after ${opts.timeoutMs}ms` });
		}, opts.timeoutMs);
		timer.unref?.();
		try {
			// detached + unref：会话收工/退出不因这条播报被拖住；子进程自己跑完（它只写一个 outbox 文件）。
			child = spawn(cli, args, { stdio: "ignore", detached: true, env: opts.env });
		} catch (error) {
			finish({ ok: false, error: String(error) });
			return;
		}
		child.on("error", (error: NodeJS.ErrnoException) =>
			finish({ ok: false, notFound: error.code === "ENOENT", error: `${error.code ?? ""} ${error.message}`.trim() }),
		);
		child.on("exit", (code, signal) => finish(code === 0 ? { ok: true } : { ok: false, error: `exit ${code ?? signal}` }));
		child.unref();
	});
}

export interface BootDoneDeps {
	env?: NodeJS.ProcessEnv;
	/** 播报时刻（epoch ms；测试用）。 */
	now?: () => number;
	/** 发送口（测试注入假 sender，不真起网关进程）。默认走网关 CLI。 */
	send?: (slug: string, text: string) => Promise<void>;
	timeoutMs?: number;
}

export type BootDoneOutcome = "sent" | "skipped";

export interface BootDoneUnit {
	/** 播报一次（幂等）。**永不抛**：任何失败只落审计，off 照常成功。 */
	broadcast(input: BootDoneInput): Promise<BootDoneOutcome>;
}

export function createBootDoneUnit(deps: BootDoneDeps = {}): BootDoneUnit {
	const env = deps.env ?? process.env;
	const now = deps.now ?? (() => Date.now());
	const timeoutMs = deps.timeoutMs ?? BOOT_DONE_TIMEOUT_MS;
	const send =
		deps.send ??
		(async (slug: string, text: string) => {
			const cli = resolveGatewayCli(env);
			if (!cli) throw new NoGatewayError();
			const result = await runCli(cli, ["send", slug, text, "--priority=now"], { env, timeoutMs });
			if (!result.ok) {
				if (result.notFound) throw new NoGatewayError(result.error);
				throw new Error(result.error);
			}
		});

	return {
		async broadcast(input: BootDoneInput): Promise<BootDoneOutcome> {
			const sessionId = String(input.sessionId ?? "unknown");
			const cwd = String(input.cwd ?? "");
			const skip = (reason: string, extra: Record<string, unknown> = {}) =>
				audit({ kind: "boot-done-broadcast skip", reason, cwd, sessionId, ...extra });
			try {
				if (!bootDoneEnabled(env)) {
					skip("not-boot");
					return "skipped";
				}
				const note = String(input.note ?? "").trim();
				const next = String(input.next ?? "").trim();
				const slug = bootDoneSlug(cwd);
				const text = bootDoneText({ ...input, sessionId, note, next }, now());

				// 认领（排他创建）：连调两次 off / reload 后再 off 都只有一个能拿到。
				const marker = bootDoneMarkerPath(sessionId);
				try {
					fs.mkdirSync(path.dirname(marker), { recursive: true });
					fs.writeFileSync(
						marker,
						JSON.stringify({ version: 1, at: new Date(now()).toISOString(), cwd, sessionId, slug, text }) + "\n",
						{ flag: "wx" },
					);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException)?.code;
					if (code === "EEXIST") {
						skip("already-sent", { marker });
						return "skipped";
					}
					skip("claim-failed", { marker, error: String(code ?? error) });
					return "skipped";
				}

				try {
					await send(slug, text);
				} catch (error) {
					// 没送出去不算「发过」：释放认领，后来的 off 还能重试（重复播报的代价高于漏发一次可重试的）。
					try {
						fs.rmSync(marker, { force: true });
					} catch {
						/* 释放失败只会让这次会话不再重试，不影响会话 */
					}
					const reason = error instanceof NoGatewayError ? "no-gateway" : "send-failed";
					skip(reason, { slug, error: String((error as Error)?.message ?? error) });
					return "skipped";
				}

				audit({ kind: "boot-done-broadcast", cwd, sessionId, slug, chars: text.length, text, marker });
				return "sent";
			} catch (error) {
				// 兜底：本单元的任何意外都不许影响 off。
				skip("error", { error: String((error as Error)?.message ?? error) });
				return "skipped";
			}
		},
	};
}
