import fs from "node:fs";
import path from "node:path";

/** 审计/日志轮转的默认阈值（2 MiB，与 pi-mailbox 的 `LOG_MAX_BYTES` 同值）。 */
export const DEFAULT_LOG_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 单代轮转：文件超过 `maxBytes` 就 rename 成 `<file>.1`（旧 `.1` 被覆盖），否则不动。
 * 文件不存在 / stat 失败 / rename 失败都返回 `false`；没有超阈值也返回 `false`。轮转过返回 `true`。
 *
 * @param {string} file
 * @param {number} [maxBytes]
 * @returns {boolean}
 */
export function rotateLog(file, maxBytes = DEFAULT_LOG_MAX_BYTES) {
	try {
		if (!(fs.statSync(file).size > maxBytes)) return false;
		fs.renameSync(file, `${file}.1`);
		return true;
	} catch {
		return false;
	}
}

/** 轮转出来的历史文件（`<file>.<pid>`）的保留期：留一周够追现场，不能无界长。 */
const DEFAULT_ROTATED_KEEP_MS = 7 * 86_400_000;

/**
 * 多进程同写用的轮转：超过 `maxBytes` 就把当前文件 rename 到**带 pid 的唯一名字**（`<file>.<pid>`）。
 *
 * 边界：**同 pid 只留最近一代**。同一个进程再次轮转时 `.<pid>` 已经存在，rename 会盖掉自己上一代；
 * 跨进程则互不覆盖（每个 pid 一个名字）。要逐代留档得换成 `.<pid>.<序号>`，目前两个调用点都是「过了阈值
 * 就断代」的旁路日志，接受这个上限。
 *
 * 为什么不能沿用上面的 `rotateLog()`（单代 `.1`）：全局旁路日志（`state/auto/audit.log`、
 * `state/reload-queue/audit.log`）是所有会话共写的，A 刚 rename 出的 `.1` 会被 B 的下一次 rename 直接覆盖
 * —— 同一批证据丢掉一半。这里谁都不覆盖谁：唯一名 + 顺手清掉旧覆盖式留下的 `.1` + 按保留期 prune `.<pid>`。
 *
 * **与 `pi-mailbox/src/log.mjs:rotateLog` 同语义**：那一份因「契约出口零 `pi-plugin-kit` 运行时依赖」
 * （`pi-mailbox/src/presence.mjs:13`）而留在自己包里，不做回流；两处口径要一起改。
 *
 * `now` 是参数不是函数内 `Date.now()`：保留期判据要能被测试注入（生产调用点不传，取当前时刻）。
 *
 * 文件不存在 / 没超阈值 / rename 失败（别的进程刚轮转过）都返回 `false`，不抛；真的轮转了返回 `true`。
 *
 * @param {string} file
 * @param {number} [maxBytes]
 * @param {number} [keepMs] `.<pid>` 历史文件的保留期，默认 7 天
 * @param {number} [now] 判定保留期的当前时刻（毫秒），默认 `Date.now()`
 * @returns {boolean}
 */
export function rotateLogUnique(file, maxBytes = DEFAULT_LOG_MAX_BYTES, keepMs = DEFAULT_ROTATED_KEEP_MS, now = Date.now()) {
	let size;
	try {
		size = fs.statSync(file).size;
	} catch {
		return false; // 文件还不存在（或读不到）：没得轮转
	}
	if (size <= maxBytes) return false;
	try {
		fs.renameSync(file, `${file}.${process.pid}`);
	} catch {
		return false; // 别的进程刚轮转过：这一代已经被它搬走 / 搬不动
	}
	try {
		fs.rmSync(`${file}.1`, { force: true }); // 旧覆盖式轮转的残留
	} catch {
		/* 清不掉就算了：不是本次轮转的前提 */
	}
	pruneRotatedLogs(file, keepMs, now);
	return true;
}

/**
 * 清掉 `.<pid>` 历史里 `mtime` 早于 `now - keepMs` 的那些。只认「`<basename>.<纯数字>`」：别人的 tmp、
 * `.1` 与目标文件本身都不在清理范围内（`.1` 由 `rotateLogUnique` 单独清）。读不到的条目跳过，不抛。
 *
 * @param {string} file
 * @param {number} keepMs
 * @param {number} now
 * @returns {void}
 */
function pruneRotatedLogs(file, keepMs, now) {
	const dir = path.dirname(file);
	const prefix = `${path.basename(file)}.`;
	let names;
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.startsWith(prefix) || !/^\d+$/.test(name.slice(prefix.length))) continue;
		const full = path.join(dir, name);
		try {
			if (now - fs.statSync(full).mtimeMs < keepMs) continue;
			fs.rmSync(full, { force: true });
		} catch {
			/* 清不掉就留着：不是本次轮转的前提 */
		}
	}
}

/**
 * 追加一行审计（JSONL：`ts` 在最前，其余字段按 `fields` 原序）：建目录（递归）→
 * `rotateLogUnique(file, maxBytes)` → 追加 `JSON.stringify({ ts, ...fields }) + "\n"`。
 * 任何一步失败都返回 `false`，不抛（审计失败绝不影响调用方）。
 *
 * `now` 由参数注入（默认当前时刻）：保留期/时间戳要能被测试固定。
 *
 * @param {string} file
 * @param {Record<string, any>} [fields]
 * @param {{ maxBytes?: number, now?: Date | number | string }} [opts]
 * @returns {boolean}
 */
export function appendAuditLine(file, fields = {}, opts = {}) {
	const maxBytes = opts.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		rotateLogUnique(file, maxBytes);
		const now = opts.now === undefined ? new Date() : new Date(opts.now);
		fs.appendFileSync(file, `${JSON.stringify({ ts: now.toISOString(), ...fields })}\n`);
		return true;
	} catch {
		return false;
	}
}
