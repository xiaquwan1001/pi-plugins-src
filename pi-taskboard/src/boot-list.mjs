// boot-list.mjs —— `taskboard boot` 的「名单」纯解析层（零宿主、零副作用、不读写盘）。
//
// 名单形态（boot-minimal 设计）：
//   ~/.config/pi-hub/boot-list.txt
//     @at 2026-12-19T09:00      ← 可选（缺省 = 下一个本地 09:00）；也可逐行前置时间
//     lob y700 pi-hub plugin cross-gate
//   ~/.config/pi-hub/boot-aliases.tsv
//     lob	<项目绝对路径>
//
// 失败口径：未知别名/坏时间/坏别名行 = errors（调用方据此 exit 2，不静默跳过）；
// 同一 cwd 重复出现 = warning（只留第一条）。
import fs from "node:fs";
import path from "node:path";

export const BOOT_LIST_FILE = "boot-list.txt";
export const BOOT_ALIASES_FILE = "boot-aliases.tsv";
/** 缺省时间（本地时区）：名单不写 @at / 行首时间时，取「下一个」该时刻。 */
export const DEFAULT_LIST_TIME = "09:00";
/** 名单项宽容配额：不被该 cwd 当天已有保活 kickoff（默认 5/天）挡住点名那一次。 */
export const LIST_KICKOFFS_PER_DAY = 20;
/** 名单项不因工作区「24h 无活动」被 expired 跳过（点名要拉就该拉）。 */
export const LIST_MAX_AGE_HOURS = 720;

const pad = (n) => String(n).padStart(2, "0");
const formatLocalAt = (date) =>
	`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;

/** 缺省 `at` 字符串：`nowMs` 之后的「下一个」本地 HH:MM（今天还没到就今天，否则明天）。 */
export function nextLocalAtString(nowMs = Date.now(), time = DEFAULT_LIST_TIME) {
	const m = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? "").trim());
	if (!m) throw new Error(`缺省时间必须形如 HH:MM（读到 ${JSON.stringify(time)}）`);
	const hh = Number(m[1]);
	const mm = Number(m[2]);
	if (hh > 23 || mm > 59) throw new Error(`缺省时间不合法：${JSON.stringify(time)}`);
	const now = new Date(nowMs);
	const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
	if (candidate.getTime() <= nowMs) candidate.setDate(candidate.getDate() + 1);
	return formatLocalAt(candidate);
}

/** 解析别名表：`<alias> <绝对路径>`；空行/`#` 注释跳过；坏行/重复别名进 errors。 */
export function parseAliases(text) {
	const map = new Map();
	const errors = [];
	const lines = String(text ?? "").split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i].trim();
		if (!line || line.startsWith("#")) continue;
		const parts = line.split(/\s+/);
		if (parts.length !== 2) {
			errors.push({ line: i + 1, message: "别名行必须形如 <alias> <绝对路径>" });
			continue;
		}
		const [alias, cwd] = parts;
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(alias)) {
			errors.push({ line: i + 1, message: `别名不合法：${JSON.stringify(alias)}` });
			continue;
		}
		if (!path.isAbsolute(cwd)) {
			errors.push({ line: i + 1, alias, message: `别名 ${alias} 的路径必须是绝对路径（读到 ${JSON.stringify(cwd)}）` });
			continue;
		}
		if (map.has(alias)) {
			errors.push({ line: i + 1, alias, message: `别名重复：${alias}` });
			continue;
		}
		map.set(alias, cwd);
	}
	return { map, errors };
}

/**
 * 解析名单文本（纯函数）。
 * @param {string} text 名单原文
 * @param {object} opts
 * @param {Map<string,string>} [opts.aliases] 别名表
 * @param {number} [opts.nowMs] 用于算缺省「下一个 09:00」
 * @param {string|null} [opts.homeDir] 兜底解析 `~/<name>`（该目录含非空 .pi/boot/pointers 或 INBOX.md 才接受）
 * @param {(p:string)=>boolean} [opts.existsFile]
 * @param {(text:string,label?:string)=>number} [opts.parseAt] 时间解析（复用 boot.mjs 的 parseAtLocal）
 * @param {string} [opts.time] 缺省时间 HH:MM
 * @returns {{sessions: Array<object>, errors: Array<object>, warnings: Array<object>}}
 */
export function parseBootList(
	text,
	{
		aliases = new Map(),
		nowMs = Date.now(),
		homeDir = null,
		existsFile = (p) => {
			try {
				return fs.existsSync(p);
			} catch {
				return false;
			}
		},
		parseAt = defaultParseAt,
		time = DEFAULT_LIST_TIME,
	} = {},
) {
	const sessions = [];
	const errors = [];
	const warnings = [];
	let defaultAt = null;
	const seen = new Set();
	const lines = String(text ?? "").split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const raw = lines[i].trim();
		if (!raw || raw.startsWith("#")) continue;
		const lineNo = i + 1;
		const tokens = raw.split(/\s+/);
		if (tokens[0] === "@at") {
			if (defaultAt !== null) {
				errors.push({ line: lineNo, message: "@at 只能出现一次" });
				continue;
			}
			if (tokens.length !== 2) {
				errors.push({ line: lineNo, message: "@at 需要且只需要一个时间（YYYY-MM-DDTHH:MM）" });
				continue;
			}
			try {
				parseAt(tokens[1], `boot-list@${lineNo}`);
				defaultAt = tokens[1];
			} catch (err) {
				errors.push({ line: lineNo, message: String(err?.message ?? err) });
			}
			continue;
		}
		let lineAt = null;
		let names = tokens;
		if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(tokens[0])) {
			try {
				parseAt(tokens[0], `boot-list@${lineNo}`);
				lineAt = tokens[0];
			} catch (err) {
				errors.push({ line: lineNo, message: String(err?.message ?? err) });
				continue;
			}
			names = tokens.slice(1);
		}
		if (names.length === 0) {
			errors.push({ line: lineNo, message: "该行只有时间没有项目名" });
			continue;
		}
		const at = lineAt ?? defaultAt ?? nextLocalAtString(nowMs, time);
		for (const name of names) {
			let cwd = null;
			if (aliases instanceof Map && aliases.has(name)) cwd = aliases.get(name);
			else if (homeDir) {
				const candidate = path.join(homeDir, name);
				const hasBoot = (p) => {
					try {
						return existsFile(p);
					} catch {
						return false;
					}
				};
				if (hasBoot(path.join(candidate, ".pi", "boot", "pointers")) || hasBoot(path.join(candidate, ".pi", "boot", "INBOX.md"))) {
					cwd = candidate;
				}
			}
			if (!cwd) {
				errors.push({ line: lineNo, alias: name, message: `未知别名 ${name}（不在 boot-aliases.tsv，也不是带 .pi/boot 的 ~/${name}）` });
				continue;
			}
			if (seen.has(cwd)) {
				warnings.push({ line: lineNo, alias: name, message: `重复项目 ${name}（cwd=${cwd}）已忽略` });
				continue;
			}
			seen.add(cwd);
			sessions.push({
				cwd,
				at,
				name: null,
				source: "list",
				alias: name,
				// 名单是显式写的条目：按「显式启用」处理（boot-sessions.json 缺省 enabled 为 false）。
				enabled: true,
				maxAgeHours: LIST_MAX_AGE_HOURS,
				limits: { kickoffsPerDay: LIST_KICKOFFS_PER_DAY },
			});
		}
	}
	return { sessions, errors, warnings };
}

function defaultParseAt(text, label = "at") {
	const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(text ?? "").trim());
	if (!m) throw new Error(`${label} 必须形如 YYYY-MM-DDTHH:MM（本地时区，无秒），读到 ${JSON.stringify(text)}`);
	const [year, month, day, hour, minute] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
	const date = new Date(year, month - 1, day, hour, minute, 0, 0);
	const valid =
		date.getFullYear() === year &&
		date.getMonth() === month - 1 &&
		date.getDate() === day &&
		date.getHours() === hour &&
		date.getMinutes() === minute;
	if (!valid) throw new Error(`${label} 不是合法日期时间：${JSON.stringify(text)}`);
	return date.getTime();
}
