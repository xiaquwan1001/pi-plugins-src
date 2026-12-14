/**
 * 名册（presence）只读面：`<root>/presence/<pid>.json` 是读方唯一依赖的「谁在线」证据。
 *
 * 写名册走 `contract.writePresenceFile()`（原子写），这里只放读与 liveness 判据 ——
 * 读方（pi-mailbox 扩展、pi-session-lock 的冲突提示、pi-session-follow 的跟随目标）共用同一口径。
 *
 * 纯 JS（`.mjs`）+ 手写 `presence.d.mts`（2026-12-07 审计 L0 追加待办）：`pi-mailbox/contract` 要从
 * `node_modules` 里被纯 Node 直接 import，那儿 Node 不剥离 `.ts`（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING）。
 * 类型真源是 `presence.d.mts`；本文件的 JSDoc 只描述运行时形状。
 *
 * `pidAlive` **刻意留在本文件**（2026-12-11 L4 裁定）：本文件在 contract 模块图里
 * （`contract.mjs` → 本文件 → `bin/mailbox-send`，外部仓也直接 import `pi-mailbox/contract`），
 * 契约出口必须零 `pi-plugin-kit` 运行时依赖，所以不迁 kit 的 `pidAlive()`；判据改动请同步 kit 那份。
 */
import fs from "node:fs";
import path from "node:path";

import { mailboxRoot, presenceDir } from "./paths.mjs";

/**
 * 名册里读方真正依赖的必填字段（与 `contract.md` 的 presence 表一致）。
 * @type {readonly ["pid", "cwd", "heartbeatAt"]}
 */
export const PRESENCE_REQUIRED = ["pid", "cwd", "heartbeatAt"];

/**
 * 读 `<root>/presence/<pid>.json`；没有/坏掉返回 null（读方一律 fail-open）。
 * @param {number} pid
 * @param {string} [root]
 * @returns {Record<string, unknown> | null}
 */
export function readPresence(pid, root = mailboxRoot()) {
	if (!Number.isFinite(pid)) return null;
	try {
		return JSON.parse(fs.readFileSync(path.join(presenceDir(root), `${pid}.json`), "utf8"));
	} catch {
		return null;
	}
}

/**
 * 列出在线名册（读方视角的「谁在线」）：只收 `pid` + `cwd` 齐的条目，按心跳过期剔除，坏文件跳过。
 *
 * 为什么也在这里（2026-12-12 职责收敛）：`pi-wechat-gateway` 一直自带一份同样的扫描（它必须能
 * 「不装 pi-mailbox 也能用」，见 `contract.mjs` 头部），两份行为靠 `bin/contract-check.mjs` 对拍。
 * 现在把**同一套判据**放在契约出口里：本仓读方 import 这里，wechat 保持独立实现但由 C1/C27 机检同式。
 *
 * @param {string} dir `presence/` 目录（调用方用 `presenceDir()` 算，别自己拼）
 * @param {{staleMs?: number, now?: number}} [opts]
 * @returns {Record<string, unknown>[]}
 */
export function listPresence(dir, opts = {}) {
	const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : 90_000;
	const now = Number.isFinite(opts.now) ? opts.now : Date.now();
	let files;
	try {
		files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const out = [];
	for (const file of files) {
		let entry;
		try {
			entry = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
		} catch {
			continue; // 坏件 fail-open：名册坏了不影响收消息，只是「谁在线」少一行
		}
		if (!entry || !entry.pid || !entry.cwd) continue;
		const ts = Date.parse(String(entry.heartbeatAt ?? "")) || 0;
		if (ts && now - ts > staleMs) continue;
		out.push(entry);
	}
	return out;
}

/**
 * pid 还活着吗？EPERM 也算活着（别人的进程）。
 * @param {number} pid
 * @returns {boolean}
 */
export function pidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
	}
}
