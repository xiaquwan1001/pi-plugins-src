/**
 * pi-mailbox 的**对外纯 Node 面**（`pi-mailbox/contract`）：
 * 信箱根解析 / 名册读写 / 投递件写入 / 原子 JSON 写 / 日志轮转。
 *
 * 为什么要有这个出口（2026-12-07 审计 §2.2）：信箱根与原子写曾经有 5 份实现（本包读方、
 * pi-session-follow、pi-session-lock、pi-wechat-gateway、Python 版 mailbox-send），邻居只能抄。
 * 现在 follow / lock / `bin/mailbox-send` 都 import 这里；`pi-wechat-gateway` **故意保持独立实现**
 * （它的卖点是「不装 pi-mailbox 也能用」；2026-12-07 起它不再写信箱，只用同一口径读 `presence/`），
 * 两份行为由 `bin/contract-check.mjs` 的 C1 对拍。
 *
 * 本文件不 import `@earendil-works/pi-coding-agent`：装得上 pi 与否都能用。
 *
 * 纯 JS（`.mjs`）+ 手写 `contract.d.mts`（2026-12-07 审计 L0 追加待办）：本模块是**发布面**，
 * 从 `node_modules` 里被纯 Node 直接 import；Node 拒绝剥离那儿的 `.ts`
 * （ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），`.ts` 版本会让 `mailbox-send` 与 follow/lock 的
 * 库面在安装态直接崩。类型真源是 `contract.d.mts`，本文件的 JSDoc 只描述运行时形状。
 */
import fs from "node:fs";
import path from "node:path";

import { inboxRoot, logsDir, mailboxRoot, presenceDir } from "./paths.mjs";
import { pidAlive, PRESENCE_REQUIRED, readPresence } from "./presence.mjs";

export { ensureDirs, expandHomeTilde, inboxRoot, logsDir, mailboxRoot, presenceDir } from "./paths.mjs";
export { rotateLog, LOG_MAX_BYTES } from "./log.mjs";
export { pidAlive, readPresence, PRESENCE_REQUIRED } from "./presence.mjs";

/**
 * 契约版本（规范名，2026-12-14 统一口径 `<面>_API_VERSION`；真源仍是 `contract.md` 的 contractVersion）。
 * 读方在 session_start 拿它与磁盘上的 presence 比对：
 * 真失败（见 `SelfCheckResult.problems`）只 notify 一次 + 记日志，版本漂移只记提示，绝不抛异常。
 *
 * v2（2026-12-11，L1 信箱可寻址身份）：presence 加 `labels` / `procStart`，inbox 加 `toPid` /
 * `toSessionId` / `toLabel`，读方开始按收件实例身份扣件（`.wrong-recipient`）。字段本身是**加法**
 * （旧写方零回归），但读方从「只按 pid 分箱」变成「校验实例身份」是行为变化 —— 按 C2（`contract.md`
 * 的 `contractVersion` 必须与读方常量一致）显式升版记录。
 */
export const MAILBOX_API_VERSION = 2;

/**
 * 旧名 alias（兼容窗：一个 minor）。C2 门（`contract-check.mjs`）与用例按 `CONTRACT_VERSION` 读，
 * 值必须与 `MAILBOX_API_VERSION` 相同（用例兜底）。
 */
export const CONTRACT_VERSION = 2;

/**
 * 原子写一份 JSON：`<file>.tmp.<pid>.<rand>` → `rename` → fsync 目录。
 *
 * 为什么不是「写一半的正式文件」：读方（`drainInbox()`）按 `*.json` 扫目录，半截文件会被当成
 * 坏件扣成 `.bad`（消息丢失）。tmp 名带 pid+随机数，多进程同写同一目录互不踩。
 * `rename` 之后 fsync 目录：否则掉电后目录项可能没落盘（rename 是元数据操作，数据已 fsync 不到）。
 * @param {string} file
 * @param {unknown} value
 * @param {{ mode?: number }} [options]
 * @returns {void}
 */
export function atomicWriteJson(file, value, options = {}) {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
	try {
		fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: options.mode ?? 0o600 });
		fs.renameSync(tmp, file);
	} catch (error) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* ignore */
		}
		throw error;
	}
	fsyncDir(dir);
}

/**
 * @param {string} dir
 * @returns {void}
 */
function fsyncDir(dir) {
	let fd;
	try {
		fd = fs.openSync(dir, "r");
		fs.fsyncSync(fd);
	} catch {
		/* 有的文件系统（/proc、部分 overlay）不支持 fsync 目录：不是致命错误 */
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}
}

/**
 * 写本进程/别人的名册条目；返回落盘路径。payload 由调用方按 `contract.md` 的 presence 表拼。
 * @param {number} pid
 * @param {Record<string, unknown>} payload
 * @param {string} [root]
 * @returns {string}
 */
export function writePresenceFile(pid, payload, root = mailboxRoot()) {
	const file = path.join(presenceDir(root), `${pid}.json`);
	atomicWriteJson(file, payload, { mode: 0o644 });
	return file;
}

/** 投递件幂等键 `id` 的长度上限（读方按同一口径判，见 `pi-mailbox/src/delivery.ts` 的 `MESSAGE_ID_MAX`）。 */
export const MESSAGE_ID_MAX = 128;

/**
 * 写一条投递件到 `<root>/inbox/<pid>/<ms>-<rand>.json`；返回落盘路径。
 * 原子写：读方 4s 轮询按 `*.json` 扫，半截文件会被扣成 `.bad`。
 * 字段表（`contract.md` §3）见 `contract.d.mts` 的 `OutboxMessage`。
 * `id` 是**可选**的幂等键：给了读方就按它去重，不给就完全维持老行为（写方不升级也能用）。
 * 超长/非字符串/空白一律当没写（不阻断投递：去重能力丢了比消息投不出去轻）。
 * @param {import("./contract.d.mts").OutboxMessage & { pid: number, text: string }} message
 * @returns {string}
 */
export function writeMessage(message) {
	const now = message.now ?? Date.now();
	const inboxDir = path.join(inboxRoot(message.root ?? mailboxRoot()), String(message.pid));
	const file = path.join(inboxDir, `${now}-${Math.random().toString(36).slice(2, 8)}.json`);
	/** @type {Record<string, unknown>} */
	const payload = {
		text: message.text,
		from: message.from ?? "unknown",
		ts: new Date(now).toISOString(),
	};
	const id = typeof message.id === "string" ? message.id.trim() : "";
	if (id && id.length <= MESSAGE_ID_MAX) payload.id = id;
	if (message.deliverAs) payload.deliverAs = message.deliverAs;
	// 收件实例指纹（契约 §2，2026-12-11 L1）：写方按**发件时刻**的 presence 解析出目标，
	// 把「给哪个实例」盖在件上。读方据此扣下不属于本实例的件（`.wrong-recipient`）。
	// 全部可选：缺 = 老写方形，读方 fail-open 照投（零回归）。
	if (Number.isInteger(message.toPid) && message.toPid > 0) payload.toPid = message.toPid;
	const toSessionId = typeof message.toSessionId === "string" ? message.toSessionId.trim() : "";
	if (toSessionId) payload.toSessionId = toSessionId;
	const toLabel = typeof message.toLabel === "string" ? message.toLabel.trim() : "";
	if (toLabel) payload.toLabel = toLabel;
	if (message.expiresAt) payload.expiresAt = message.expiresAt;
	// 附件路径引用（契约 §2）：只写 `{path,mimeType?,name?}`，不传二进制、不复制字节。
	if (Array.isArray(message.attachments) && message.attachments.length) payload.attachments = message.attachments;
	atomicWriteJson(file, payload);
	return file;
}

/**
 * 契约自检（`session_start` 跑一次，见 `contract.md`）：目录可创建 + presence 可解析 + 版本一致。
 * 纯读 + mkdir，**不抛**；问题逐条返回，调用方负责 notify 与记日志。
 * 只看**活 pid** 的名册条目：死 pid 的残留文件是垃圾（`bin/mailbox-send` 会清），不算契约漂移。
 *
 * 版本判定（contract.md §5）：缺 `contractVersion`（兼容期/旧写方）与整数版本 ≠ 本读方都只是
 * **提示**；只有「有值但不是整数」算失败。root 默认现取（不再有模块级常量，审计 §2.4）。
 * 返回形状 `{ ok, problems, notes }` 见 `contract.d.mts` 的 `SelfCheckResult`。
 * @param {string} [root]
 * @param {number} [version]
 * @param {(pid: number) => boolean} [isAlive]
 * @returns {import("./contract.d.mts").SelfCheckResult}
 */
export function selfCheckMailbox(root = mailboxRoot(), version = CONTRACT_VERSION, isAlive = pidAlive) {
	/** @type {string[]} */
	const problems = [];
	/** @type {string[]} */
	const notes = [];
	for (const sub of ["presence", "inbox", "logs"]) {
		try {
			fs.mkdirSync(path.join(root, sub), { recursive: true });
		} catch (error) {
			problems.push(`目录不可创建 ${sub}: ${String(error)}`);
		}
	}
	/** @type {string[]} */
	let names = [];
	try {
		names = fs.readdirSync(path.join(root, "presence")).filter((f) => f.endsWith(".json"));
	} catch (error) {
		problems.push(`presence 目录不可读: ${String(error)}`);
		return { ok: false, problems, notes };
	}
	for (const name of names) {
		const pid = Number(name.replace(/\.json$/, ""));
		if (Number.isInteger(pid) && pid > 0 && !isAlive(pid)) continue;
		/** @type {Record<string, unknown>} */
		let entry;
		try {
			entry = JSON.parse(fs.readFileSync(path.join(root, "presence", name), "utf-8"));
		} catch {
			problems.push(`presence 不可解析: ${name}`);
			continue;
		}
		const missing = PRESENCE_REQUIRED.filter((key) => entry[key] == null || entry[key] === "");
		if (missing.length) problems.push(`presence 缺必填字段(${missing.join("/")}): ${name}`);
		const raw = entry.contractVersion;
		if (raw == null || raw === "") {
			// 滚动升级期：活着的旧进程由旧 writePresence 写名册，天生没这个字段（且每 15s 重写）。
			notes.push(`presence 缺 contractVersion（兼容期/旧写方）: ${name}`);
		} else if (typeof raw !== "number" || !Number.isInteger(raw)) {
			problems.push(`presence 契约版本不是整数(${String(raw)}): ${name}`);
		} else if (raw > version) {
			notes.push(`有会话在跑更新版本的插件（presence 契约版本 ${raw} > 本读方 ${version}，重启它们即可消除）: ${name}`);
		} else if (raw < version) {
			notes.push(`presence 契约版本 ${raw} < 本读方 ${version}（旧写方，重启它们即可消除）: ${name}`);
		}
	}
	return { ok: problems.length === 0, problems, notes };
}
