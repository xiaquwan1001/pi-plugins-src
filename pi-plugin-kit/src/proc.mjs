import fs from "node:fs";

/**
 * 进程的 starttime（`/proc/<pid>/stat` 第 22 字段，开机以来的 clock tick 数）。
 * `comm` 可能含空格/括号，所以取**最后一个** `)` 之后的字段：那里第 1 个是 state（第 3 字段），
 * starttime 是第 22 字段 ⇒ index 19。非 Linux / pid 非法 / 读失败一律 `undefined`。
 *
 * @param {number} [pid] 默认本进程
 * @returns {string | undefined}
 */
export function procStart(pid = process.pid) {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		return startTimeOfStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * `/proc/<pid>/stat` 的一行 → starttime；解析不出来返回 `undefined`。
 * @param {string} raw
 * @returns {string | undefined}
 */
function startTimeOfStat(raw) {
	const rest = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
	return rest[19] || undefined;
}

/**
 * 无 `/proc` 平台的判活：`kill(pid, 0)` 只探测存在性，`EPERM`/`EACCES` 也算活。
 * @param {number} pid
 * @returns {boolean}
 */
function killProbe(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM" || error?.code === "EACCES";
	}
}

/**
 * pid 是否还活着（且不是 pid 复用）：读得到 starttime，并且给了 `start` 时与之一致。
 *
 * 失败口径（判死会让人去抢活主人、删活会话的等待件，所以只认「真的不在」）：
 *   - `ESRCH` / `/proc/<pid>` 条目不在且 `kill(pid, 0)` 也确认不在 ⇒ `false`；
 *   - `EACCES` / `EPERM`（进程在，只是本 uid 读不到它的 `/proc` 项）⇒ `true`：存在性已被内核确认，
 *     starttime 证明不了 ⇒ 给了 `start` 也按活处理；
 *   - `/proc/<pid>` 条目不在但 `kill(pid, 0)` 能确认存在（例如没有 `/proc` 的平台）⇒ `true`：
 *     同样**证明不了 starttime**，给了 `start` 也只能按活处理。
 *
 * @param {number} pid
 * @param {string} [start] 期望的 starttime；不给就只判进程存在
 * @returns {boolean}
 */
export function pidAlive(pid, start) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	let raw;
	try {
		raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch (error) {
		const code = error?.code;
		if (code === "EACCES" || code === "EPERM") return true;
		if (code === "ENOENT") return killProbe(pid);
		return false;
	}
	const actual = startTimeOfStat(raw);
	if (!actual) return false;
	if (start === undefined || start === null || start === "") return true;
	return actual === start;
}
