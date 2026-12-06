/**
 * sudo-ttl / sudo-auth — 本地对 @pi-archimedes/sudo 的增强外壳。
 *
 * 本文件是 @pi-archimedes/sudo 的**唯一加载方**：pi 的扩展加载器对每个扩展
 * 用独立的 jiti 实例（moduleCache:false），若 npm 包也同时在 packages 列表里，
 * 会得到两个互不相通的 credentialCache 单例。所以：
 *   1) settings.json 的 packages 里**不要再列** "npm:@pi-archimedes/sudo"；
 *      包本体仍由本文件按绝对路径加载（升级包后路径不变，直接生效）。
 *   2) 本文件与 sudo 包共用同一份内存凭据缓存，/sudo-auth 预填的密码对
 *      sudo_exec 立即可用。
 *
 * 命令：
 *   /sudo-ttl            # 查看/修改 sudo 凭据缓存 TTL（原功能，透传 ~/bin/pi-sudo-ttl）
 *   /sudo-auth           # TUI 内直接弹遮罩输入框输入 sudo 密码，验证后写入缓存待用，
 *                        # 不必等到第一个 sudo_exec 调用才弹窗
 *   /sudo-auth status    # 只查看缓存状态
 *
 * /sudo-auth 实现：复用包内 promptForPassword（遮罩 UI、bridge 感知、仅 TUI），
 * 用 `sudo -S -v` 本地验证（密码只走 stdin，不落盘），成功后按
 * archimedes.sudo.ttlMs 写入 credentialCache。会话边界（session_start/shutdown）
 * 仍由包本身清空缓存。
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const SUDO_ENTRY = path.join(os.homedir(), ".pi/agent/npm/node_modules/@pi-archimedes/sudo/src/index.ts");
const CLI = path.join(os.homedir(), "bin", "pi-sudo-ttl");

// ── 上游 guard 死循环的本地补丁（≤2.15.0）───────────────────────────────
// guard.ts 的 `<<-` heredoc 分支在正文行首 tab 处 `continue` 却没 `i += 1`，
// 于是同一个 tab 被无限重读：100% 单核、零 syscall、SIGINT/SIGTERM 都进不去
// （处理器挂在被占死的 JS 主线程上），整个 pi 会话只能 kill -9。
// 因为本文件是 sudo 包的**唯一加载方**，这里在 import 之前就地修一次：npm 包升级
// 换回坏代码后自动重打。上游合并（archimedes-codes/pi-archimedes#173）发版后
// 这里自然变成 no-op，可整段删除。
const GUARD_FILE = path.join(path.dirname(SUDO_ENTRY), "guard.ts");
const GUARD_BUGGY = 'if (heredoc.line === "") continue;';
const GUARD_FIXED = 'if (heredoc.line === "") { i += 1; continue; }';

/** 幂等：只在上游仍是坏写法时改写，返回动作描述（"patched" / "already" / "absent"）。 */
export function ensureSudoGuardPatched(guardFile = GUARD_FILE): "patched" | "already" | "absent" {
	let src: string;
	try {
		src = fs.readFileSync(guardFile, "utf8");
	} catch {
		return "absent";
	}
	if (!src.includes(GUARD_BUGGY)) return "already";
	const next = src.replace(GUARD_BUGGY, GUARD_FIXED);
	fs.writeFileSync(guardFile, next);
	return "patched";
}

type SudoModule = {
	registerSudo: (pi: ExtensionAPI) => void;
	credentialCache: { get(): { expiresAt: number } | null; set(password: string, ttlMs: number): void };
	loadSudoConfig: () => { ttlMs: number };
	promptForPassword: (ctx: unknown, command?: string, reason?: string) => Promise<string>;
};

function formatTtl(ms: number): string {
	if (ms >= 86_400_000) return `${(ms / 86_400_000).toFixed(ms % 86_400_000 === 0 ? 0 : 1)} 天`;
	if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(ms % 3_600_000 === 0 ? 0 : 1)} 小时`;
	if (ms >= 60_000) return `${Math.round(ms / 60_000)} 分钟`;
	return `${Math.round(ms / 1000)} 秒`;
}

/** `sudo -S -v` 本地验证密码（密码只经 stdin）。返回 null 表示验证通过。 */
function validateSudoPassword(password: string): Promise<string | null> {
	return new Promise((resolve) => {
		const child = spawn("sudo", ["-S", "-v"], { stdio: ["pipe", "ignore", "pipe"] });
		let stderr = "";
		let settled = false;
		const done = (err: string | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(err);
		};
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			done("sudo -v 验证超时（10s）");
		}, 10_000);
		child.on("error", (err) => done(`无法启动 sudo: ${err.message}`));
		child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
		child.on("exit", (code) => {
			if (code === 0) done(null);
			else done(/incorrect password/i.test(stderr) ? "密码不正确" : `sudo -v 失败（exit ${code}）`);
		});
		child.stdin.write(`${password}\n`);
		child.stdin.end();
	});
}

async function runSudoAuth(args: string, ctx: ExtensionCommandContext, sudo: SudoModule): Promise<void> {
	const { credentialCache, loadSudoConfig, promptForPassword } = sudo;
	if (args === "status") {
		const entry = credentialCache.get();
		ctx.ui.notify(
			entry
				? `sudo 凭据已缓存，剩余 ${formatTtl(entry.expiresAt - Date.now())}。`
				: "当前没有缓存的 sudo 凭据（/sudo-auth 可预先输入）。",
			"info",
		);
		return;
	}
	if (args !== "") {
		ctx.ui.notify("用法：/sudo-auth 或 /sudo-auth status", "info");
		return;
	}
	const config = loadSudoConfig();
	const password = await promptForPassword(ctx as never, "", "密码将验证后缓存，供本会话的 sudo_exec 使用");
	if (!password) {
		ctx.ui.notify("已取消，未缓存任何凭据。", "info");
		return;
	}
	const err = await validateSudoPassword(password);
	if (err !== null) {
		ctx.ui.notify(`/sudo-auth 验证失败：${err}（未缓存）`, "error");
		return;
	}
	credentialCache.set(password, config.ttlMs);
	ctx.ui.notify(`sudo 密码已验证并缓存，有效期 ${formatTtl(config.ttlMs)}（下次 sudo_exec 不再弹窗）。`, "info");
}

export default async function sudoSuiteExtension(pi: ExtensionAPI): Promise<void> {
	// —— sudo 包：唯一加载点。失败时保留 /sudo-ttl 并在使用时给出提示 ——
	let sudo: SudoModule | null = null;
	try {
		// 必须在 import 之前：pi 启动即把扩展载入内存，事后改盘不热重载。
		const guardPatch = ensureSudoGuardPatched();
		if (guardPatch === "patched") {
			console.error(
				"[sudo-ttl] 已修补 @pi-archimedes/sudo 的 guard.ts（`<<-` heredoc 行首 tab 死循环）。" +
					"上游合并后（PR #173 发版）本补丁自动变 no-op。\n",
			);
		}
		sudo = (await import(SUDO_ENTRY)) as unknown as SudoModule;
	} catch (err) {
		console.error(
			`[sudo-ttl] 无法加载 ${SUDO_ENTRY}：${(err as Error).message}\n` +
				`[sudo-ttl] sudo_exec / sudo / sudo-auth 不可用。修复：pi install npm:@pi-archimedes/sudo --approve，` +
				`然后确认 settings.json packages 里没有再单独列它（避免双重注册）。\n` +
				`[sudo-ttl] 若 pi 把包目录清掉了，重装后无需其他改动（本文件按绝对路径加载，升级兼容）。\n`,
		);
	}

	if (sudo) {
		// 与 npm 包独立使用时完全等价：工具 + bash 守卫 + /sudo + 会话生命周期。
		sudo.registerSudo(pi);

		pi.registerCommand("sudo-auth", {
			description: "预先输入并缓存 sudo 密码（遮罩输入，验证后供 sudo_exec 使用）",
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				try {
					await runSudoAuth(args.trim(), ctx, sudo!);
				} catch (err) {
					ctx.ui.notify(`/sudo-auth 失败: ${(err as Error).message}`, "error");
				}
			},
		});
	}

	// —— 原有 /sudo-ttl：透传 ~/bin/pi-sudo-ttl ——
	pi.registerCommand("sudo-ttl", {
		description: "查看/修改 sudo 凭据缓存有效期（如 /sudo-ttl 1h、session、default）",
		getArgumentCompletions: (prefix: string) => {
			const items = [
				{ value: "15m", label: "15m", description: "插件默认 15 分钟" },
				{ value: "1h", label: "1h", description: "1 小时" },
				{ value: "4h", label: "4h", description: "4 小时" },
				{ value: "session", label: "session", description: "整个会话（≈24.8 天，会话结束即清）" },
				{ value: "default", label: "default", description: "还原插件默认 15 分钟" },
			].filter((i) => i.value.startsWith(prefix));
			return items.length > 0 ? items : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const argv = args.trim() === "" ? [] : args.trim().split(/\s+/);
			try {
				const stdout = await new Promise<string>((resolve, reject) => {
					execFile(
						process.execPath,
						[CLI, ...argv],
						{ timeout: 10_000, encoding: "utf-8" },
						(err, out, errOut) => {
							if (err) {
								const detail = (errOut || out || err.message).toString().trim();
								reject(new Error(detail));
								return;
							}
							resolve((out || "").toString().trim());
						},
					);
				});
				ctx.ui.notify(stdout, "info");
			} catch (err) {
				ctx.ui.notify(`/sudo-ttl 失败: ${(err as Error).message}`, "error");
			}
		},
	});
}
