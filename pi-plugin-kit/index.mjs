/**
 * pi-plugin-kit —— pi 插件共用的叶子工具（纯 Node、零宿主 import、零模块状态）。
 *
 * 为什么单独成包：`agentDir` / 原子写 / 审计轮转 / `/proc` starttime 这几件事在四个插件里各写过一份，
 * 已经漂移过（pi-auto 的 audit.log 一度没轮转；`/proc stat` 解析两处各写一次）。这里只收**没有语义争议**
 * 的工具；有产品口径的（比如 mailbox 的投递、session-integrity 的 owner 协议）留在各自包里。
 *
 * 失败口径统一：**一律不抛**。读/写/轮转/判活失败只是「这次没做成」，调用方按少一次动作处理。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * pi 的 agent 目录：`PI_CODING_AGENT_DIR`（去空白）优先，否则 `<home>/.pi/agent`。
 * `home` 取 `env.HOME`，没有就用 `os.homedir()`。纯函数，不缓存（测试可传 env）。
 *
 * @param {NodeJS.ProcessEnv} [env] 默认 `process.env`
 * @returns {string} 永远返回一个路径（不会失败）
 */
export function agentDir(env = process.env) {
	const fromEnv = typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
	if (fromEnv) return fromEnv;
	const home = typeof env.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : os.homedir();
	return path.join(home, ".pi", "agent");
}

/**
 * 读一份 JSON。文件不存在 / 解析失败 / 读失败都返回 `undefined`（不抛）。
 *
 * @template T
 * @param {string} file
 * @returns {T | undefined}
 */
export function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * 原子写一份 JSON：先写 `<file>.<pid>.tmp` 再 rename（同目录内 rename 是原子的）。
 * tmp 名带 pid：两个进程写同一个目标（`timers/<pid>.json` 由各自 pid 区分，但 `state.json` 这类可能被并发写）
 * 时不再互相覆盖对方的半截文件；失败路径清掉的也是自己那一份，不会删掉别人的。
 * 任一步失败都返回 `false`，并且不留下 `.tmp`（失败路径会尽力清理）。成功返回 `true`。
 *
 * `mode` 可选：调用方要 0600 这类权限时传 `{ mode: 0o600 }`（不传就沿用进程 umask，别在这里硬编码）。
 *
 * @param {string} file
 * @param {unknown} value
 * @param {{mode?: number}} [opts]
 * @returns {boolean}
 */
export function writeJsonAtomic(file, value, opts = {}) {
	const tmp = `${file}.${process.pid}.tmp`;
	const writeOpts = typeof opts.mode === "number" ? { mode: opts.mode } : undefined;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, writeOpts);
		fs.renameSync(tmp, file);
		return true;
	} catch {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* 清理也失败：保持原样，不抛 */
		}
		return false;
	}
}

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
 * 这台机器有没有 `/proc`：starttime 判据只在 Linux 上有，其它平台只能退回 `kill(pid, 0)` 探测。
 * @returns {boolean}
 */
function hasProcFs() {
	try {
		return fs.statSync("/proc/self/stat").isFile();
	} catch {
		return false;
	}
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
 *   - `ESRCH` / `/proc/<pid>` 条目不在 ⇒ `false`；
 *   - `EACCES` / `EPERM`（进程在，只是本 uid 读不到它的 `/proc` 项）⇒ `true`：存在性已被内核确认，
 *     starttime 证明不了 ⇒ 给了 `start` 也按活处理；
 *   - 没有 `/proc`（非 Linux）⇒ 退回 `kill(pid, 0)`：活着就 `true`，但**证明不了 starttime**，
 *     所以给了 `start` 也只能按活处理。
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
		if (code === "ENOENT" && !hasProcFs()) return killProbe(pid);
		return false;
	}
	const actual = startTimeOfStat(raw);
	if (!actual) return false;
	if (start === undefined || start === null || start === "") return true;
	return actual === start;
}

/**
 * POSIX 单引号转义（拼 shell 命令用）。
 *
 * @param {string} value
 * @returns {string}
 */
export function shellQuote(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * 一次性定时器：`ms < 0` 视为 0，句柄 `unref()`（后台提醒不拖住进程退出）。
 * 返回 `setTimeout` 句柄，取消用 `clearTimeout`。
 *
 * @param {number} ms
 * @param {() => void} fn
 * @returns {ReturnType<typeof setTimeout>}
 */
export function once(ms, fn) {
	const handle = setTimeout(fn, Math.max(0, Number(ms) || 0));
	handle.unref?.();
	return handle;
}

/**
 * 本地日历日 `YYYY-MM-DD`（按天计数的口径；别用 UTC 的 `toISOString`）。
 *
 * @param {Date} [d] 默认现在
 * @returns {string}
 */
export function localDate(d = new Date()) {
	const off = d.getTimezoneOffset() * 60_000;
	return new Date(d.getTime() - off).toISOString().slice(0, 10);
}

/**
 * 同批唤醒的合并抬头（`pi-mailbox` 的 `planDelivery()` 与 pi-auto 的 `mergeWakes()` 历史上是同一条文案）。
 * 抬头自己带来源标签 `【pi:batch】`（合并是 kit 层的事，不属于某个插件的语义），条数写在人话里。
 * @param {number} count
 * @returns {string}
 */
function mergeBatchHeader(count) {
	return `【pi:batch】同一批到达（共 ${count} 条，多半是同一轮里排的几个到点唤起），按顺序处理：`;
}

/**
 * 同批合并 / 同 key 去重 / 批级投递时机 —— 纯函数（不改入参、不碰盘、不读 env、零宿主依赖）。
 *
 * 规则（两条消费方的现状口径，S1 单点化；语义以现状为准，不新增能力）：
 *   1. **同来源**：只有 `isSource(item)` 为真的条目参与合并与去重；其余条目原样逐条（`singles`）。
 *   2. **同 key 只留最新**：来源条目且 `keyOf(item)` 非空时，同 key 多条目只留一条 ——
 *      先比 `tsOf()` 解析出的时刻（大的更新），**相等或解析不出**时比 `orderOf()`（大的更新；
 *      mailbox 传文件名（毫秒前缀 ⇒ 字典序=时间序），pi-auto 传队列下标）。落选者进 `dropped`，
 *      带 `dedupe:<key>` 理由（与 mailbox 的 `logs/dropped.log` 口径一字不差）。
 *   3. **整批时机取保守口径**：批里只要有一条 `deliverAsOf(item) === "followUp"`，整批 `followUp`；
 *      全 `steer` 才 `steer`。按「最后一条」定会把 pi-auto `handoff` 的「等本轮收尾」抬成「插进当前轮」。
 *   4. **至少两条才合并**：批里只剩一条时不包装（原文直投），`merged` 为 `null`。
 *
 * 返回的 `batch` / `singles` 都保持入参里的相对顺序（去重只删条目、不改顺序）。
 *
 * @template T
 * @param {T[]} items
 * @param {{
 *   source?: string,
 *   fromOf?: (item: T) => string | null | undefined,
 *   isSource?: (item: T) => boolean,
 *   keyOf?: (item: T) => string | null | undefined,
 *   tsOf?: (item: T) => string | null | undefined,
 *   textOf?: (item: T) => string | null | undefined,
 *   deliverAsOf?: (item: T) => string | null | undefined,
 *   orderOf?: (item: T, index: number) => number | string,
 * }} [opts] `source` 默认 `"pi-auto"`（配合默认 `fromOf` = `item.from`）；给了 `isSource` 就用它
 * @returns {{
 *   batch: T[],
 *   merged: { text: string, deliverAs: "steer" | "followUp", items: T[], count: number } | null,
 *   singles: T[],
 *   dropped: { item: T, reason: string }[],
 * }}
 */
export function mergeBatch(items, opts = {}) {
	const list = Array.isArray(items) ? items : [];
	const source = typeof opts.source === "string" && opts.source ? opts.source : "pi-auto";
	const fromOf = opts.fromOf ?? ((item) => item?.from);
	const isSource = opts.isSource ?? ((item) => fromOf(item) === source);
	const keyOf = opts.keyOf ?? ((item) => item?.dedupeKey);
	const tsOf = opts.tsOf ?? ((item) => item?.ts);
	const textOf = opts.textOf ?? ((item) => item?.text);
	const deliverAsOf = opts.deliverAsOf ?? ((item) => item?.deliverAs);
	const orderOf = opts.orderOf ?? ((_item, index) => index);
	const indexOf = new Map();
	list.forEach((item, index) => {
		if (!indexOf.has(item)) indexOf.set(item, index);
	});
	const keyOfItem = (item) => String(keyOf(item) ?? "");
	const isNewer = (x, y) => {
		const tx = Date.parse(String(tsOf(x) ?? ""));
		const ty = Date.parse(String(tsOf(y) ?? ""));
		if (Number.isFinite(tx) && Number.isFinite(ty) && tx !== ty) return tx > ty;
		return orderOf(x, indexOf.get(x) ?? 0) > orderOf(y, indexOf.get(y) ?? 0);
	};

	const newest = new Map();
	const dropped = [];
	for (const item of list) {
		if (!isSource(item)) continue;
		const key = keyOfItem(item);
		if (!key) continue;
		const prev = newest.get(key);
		if (!prev) {
			newest.set(key, item);
			continue;
		}
		if (isNewer(item, prev)) {
			newest.set(key, item);
			dropped.push({ item: prev, reason: `dedupe:${key}` });
		} else {
			dropped.push({ item, reason: `dedupe:${key}` });
		}
	}

	const survivors = new Set(newest.values());
	const kept = list.filter((item) => !isSource(item) || !keyOfItem(item) || survivors.has(item));
	const batch = kept.filter(isSource);
	const merged =
		batch.length >= 2
			? {
					text: `${mergeBatchHeader(batch.length)}\n${batch
						.map((item, i) => `${i + 1}) ${String(textOf(item) ?? "").trim()}`)
						.join("\n")}`,
					deliverAs: batch.some((item) => deliverAsOf(item) === "followUp") ? "followUp" : "steer",
					items: batch,
					count: batch.length,
			  }
			: null;
	const mergedItems = new Set(batch);
	return {
		batch,
		merged,
		singles: merged ? kept.filter((item) => !mergedItems.has(item)) : kept,
		dropped,
	};
}

/* ─────────────────────────── 消息来源标签（notify tag） ─────────────────────────── */

/**
 * 插件注入消息（唤醒/提醒/投递/交接 kickoff）的统一来源标签，用来**机械区分**：
 *   1) 用户自己敲的话（**没有**标签）；
 *   2) 哪个插件/子系统、因哪件事注入的话（`source` + `kind`）。
 *
 * 语法（冻结，机检正则 `NOTIFY_TAG_RE`）：
 *
 *     【pi:<source>】<正文>          只有来源
 *     【pi:<source>:<kind>】<正文>   来源 + 事件类别
 *
 * - `source`/`kind` 一律 **小写 ASCII** `[a-z0-9][a-z0-9-]*`，冒号分隔、位置固定、必须在文本开头；
 * - 标签后面是否带空格自由（人读时建议一个空格），解析只看标签本身；
 * - `kind:"in"` 是约定：**带标签但内容是人的话**（微信/其他通道转进来的用户输入），
 *   这样 `source !== undefined && kind !== "in"` 才是「插件自己产生的话」。
 *
 * 为什么用这套而不是 `pi.sendMessage` 的 custom message：唤醒类消息必须以 user message 投递
 * （要起一轮、要进上下文），跨进程通道（mailbox/微信/hub）又只搬字符串，所以标签只能写在文本里。
 */
export const NOTIFY_TAG_RE = /^【pi:([a-z0-9][a-z0-9-]*)(?::([a-z0-9][a-z0-9-]*))?】/;

const TAG_PART_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * 造一个来源标签。参数不合法直接抛（这是编程错误，不是 IO 失败，不该被静默吞掉）。
 *
 * @param {string} source 插件/子系统名（不带 `pi-` 前缀）：`auto` / `mailbox` / `handoff` / `wechat` / `hub`
 * @param {string} [kind] 事件类别：`idle` / `timer` / `bg` / `handoff` / `boot` / `nightly` / `in` …
 * @returns {string} `【pi:auto:timer】`
 */
export function notifyTag(source, kind) {
	const s = String(source ?? "").trim();
	if (!TAG_PART_RE.test(s)) throw new Error(`notifyTag: bad source ${JSON.stringify(source)}（要求小写 ASCII [a-z0-9-]）`);
	if (kind === undefined || kind === null || String(kind).trim() === "") return `【pi:${s}】`;
	const k = String(kind).trim();
	if (!TAG_PART_RE.test(k)) throw new Error(`notifyTag: bad kind ${JSON.stringify(kind)}（要求小写 ASCII [a-z0-9-]）`);
	return `【pi:${s}:${k}】`;
}

/**
 * 解析来源标签（只认文本开头的那一个）。没有标签 ⇒ `undefined`（= 用户自己输入的文本）。
 *
 * @param {unknown} text
 * @returns {{ source: string, kind?: string, tag: string } | undefined}
 */
export function parseNotifyTag(text) {
	if (typeof text !== "string") return undefined;
	const m = NOTIFY_TAG_RE.exec(text);
	if (!m) return undefined;
	return m[2] ? { source: m[1], kind: m[2], tag: m[0] } : { source: m[1], tag: m[0] };
}

/**
 * 给一段文本打标签（**幂等**：已经带合法标签就原样返回，避免 `【pi:mailbox】 【pi:auto:timer】…` 套娃）。
 *
 * @param {string} text
 * @param {string} source
 * @param {string} [kind]
 * @returns {string}
 */
export function tagMessage(text, source, kind) {
	const body = String(text ?? "");
	return parseNotifyTag(body) ? body : `${notifyTag(source, kind)} ${body}`;
}
