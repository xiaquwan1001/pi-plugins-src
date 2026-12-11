/**
 * pi-auto 自己的状态根与审计旁路（纯 Node，不 import 宿主 pi、不 import 任何 unit）。
 *
 * 通用叶子工具（agent 目录、JSON 读写、原子写、日志轮转、`/proc` starttime、shell 转义、本地日）由
 * `pi-plugin-kit` 提供；这里只保留 pi-auto 特有的口径（状态根位置、审计字段、时刻展示）。
 *
 * 根只有一个：`PI_AUTO_AGENT_STATE` || `<agentDir>/state/auto`（与 1.0 同口径，老状态文件可直接回灌）。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	DEFAULT_LOG_MAX_BYTES,
	agentDir,
	expandHome,
	inChildProcess,
	localDate,
	pidAlive,
	procStart,
	readJson as readJsonLeaf,
	rotateLogUnique,
	shellQuote,
	writeJsonAtomic as writeJsonAtomicLeaf,
} from "pi-plugin-kit";

/** `pidAlive` 的口径全在 kit（`ESRCH` 才算死；`EPERM`/`EACCES` 与无 `/proc` 的平台都按活处理）；
 *  `inChildProcess`（六个 env 的子进程判据）同理只在 kit 实现，这里保留本包的 public 名字给调用点。 */
export { agentDir, inChildProcess, localDate, pidAlive, shellQuote };

/** 本进程启动时刻（开机以来的 clock tick 数）；读不到一律 undefined（解析在 pi-plugin-kit 的 `procStart`）。 */
export const procStartTime = procStart;

/**
 * 读 JSON：失败口径沿用本包历史契约（解析/读失败 = `null`），kit 的叶子函数给的是 `undefined`。
 * 调用方按「没有这份状态」处理，不抛。
 */
export function readJson<T>(file: string): T | null {
	return (readJsonLeaf(file) as T | undefined) ?? null;
}

/** 原子写一份 JSON（临时文件 + rename；失败不抛，调用方按「少一次动作」处理）。 */
export function writeJsonAtomic(file: string, value: unknown): boolean {
	return writeJsonAtomicLeaf(file, value);
}

/** 共享状态根（session/timers/bg/audit）。 */
export function autoRoot(): string {
	return process.env.PI_AUTO_AGENT_STATE?.trim() || path.join(agentDir(), "state", "auto");
}

export function statePath(pid: number): string {
	return path.join(autoRoot(), `session-${pid}.json`);
}

/**
 * cwd 的短哈希（sha256 前 8 位十六进制）：跨进程可复算、同 cwd 恒定。
 *
 * 本包所有「按 cwd 命名」的状态落点共用这一个口径（`boot-consumed/`、`next/` 的 marker 文件名），
 * 免得同一件事长出两套哈希、后来的人分不清哪个才是权威。
 */
export function cwdTag(cwd: string): string {
	return createHash("sha256").update(cwd).digest("hex").slice(0, 8);
}

/**
 * 「收工但留下下一批」的意图 marker：`<autoRoot>/next/<cwdTag>.json`。
 *
 * 目录与 JSON 形状是对外契约（消费方是进程外的 `handoff-watch`）：它只 glob `next/*.json`、以文件内的
 * `cwd` 为准，不自己算哈希。文件名由本包决定，改这里不影响消费方。
 */
export function nextMarkerRoot(): string {
	return path.join(autoRoot(), "next");
}

export function nextMarkerPath(cwd: string): string {
	return path.join(nextMarkerRoot(), `${cwdTag(cwd)}.json`);
}

/**
 * 开机简报「已认领」的落点：`<autoRoot>/boot-consumed/<cwd 的扁平名>/`。
 *
 * 为什么放状态根而不放项目内的 `.pi/boot/consumed/`：那个目录会长期出现在**每个**被拉起仓的
 * `git status`（未跟踪），要么 N 个仓各写一次 `.gitignore`，要么被 gate/审计当噪声。
 * 认领记录是一次性的运维痕迹，不是项目产物 ⇒ 与 session/timers/bg 同根（`PI_AUTO_AGENT_STATE` 可覆盖）。
 */
export function bootConsumedRoot(cwd: string): string {
	const slug = cwd.replace(/^[/\\]+/, "").replace(/[^A-Za-z0-9._-]+/g, "_") || "root";
	// 扁平名会撞：`/a/b` 与 `/a_b`（以及「同前缀 + 长路径」）都归到同一个 slug，两个仓的认领记录会混在一起。
	// 后缀挂 cwd 的短哈希：同一 cwd 恒定同一个目录（确定性），目录名仍可读。
	return path.join(autoRoot(), "boot-consumed", `${slug}-${cwdTag(cwd)}`);
}

/** 本地时刻 `YYYY-MM-DD HH:MM`（展示/审计用）。 */
export function formatLocal(d: Date): string {
	const pad2 = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 审计日志轮转阈值：直接用 kit 的 `DEFAULT_LOG_MAX_BYTES`（A2-F10 —— 以前本文件又抄一份 `2 * 1024 * 1024`，
 * 两处一旦分叉，「与 mailbox 同一份轮转口径」就成了空话）。
 */
const AUDIT_MAX_BYTES = DEFAULT_LOG_MAX_BYTES;

/**
 * 审计值的家目录归约：`$HOME` 前缀 → `~`（`cwd` / `command` / `log` 这类字段是绝对路径，贴日志到 issue 或
 * 公开面时不该带本机家目录）；带 `$HOME` 前缀的字符串递归归约，其余（相对路径、`<home>` 外路径、数字等）原样。
 */
function tildeHome(value: unknown, home: string): unknown {
	if (typeof value === "string") {
		return value === home || value.startsWith(`${home}${path.sep}`) ? `~${value.slice(home.length)}` : value;
	}
	if (Array.isArray(value)) return value.map((item) => tildeHome(item, home));
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, tildeHome(item, home)]));
	}
	return value;
}

/** 只追加的审计旁路：任何读者都不依赖它，写失败也绝不影响会话。 */
export function audit(fields: Record<string, unknown>): void {
	try {
		fs.mkdirSync(autoRoot(), { recursive: true });
		const file = path.join(autoRoot(), "audit.log");
		// 超 2 MiB 先 rename 到带 pid 的唯一名再追加。这份 `audit.log` 是**所有会话共用**的旁路：
		// 单代 `.1` 会让两个会话的轮转互相覆盖（= 2026-12-07 mailbox 修过的同一事故形态），
		// 所以用 `rotateLogUnique`（唯一名 + 清旧 `.1` + 按保留期 prune），与 `pi-mailbox/src/log.mjs` 同口径。
		rotateLogUnique(file, AUDIT_MAX_BYTES);
		// 家目录口径也在 kit（`HOME` trim 后优先，没设就退回系统家目录）：本包不再自己读 HOME / homedir。
		const home = expandHome("~") as string;
		const redacted = tildeHome(fields, home) as Record<string, unknown>;
		fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...redacted })}\n`);
	} catch {
		/* 审计失败不影响会话 */
	}
}
