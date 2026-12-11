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
