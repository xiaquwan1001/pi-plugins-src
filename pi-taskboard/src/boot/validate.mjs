// boot/validate.mjs —— `taskboard boot --validate` 纯解析校验：不读 boot-sessions.json、不触网、不写状态。
// 真源仍是 boot-list.mjs 的 parseAliases/parseBootList；这里只做文件读取与稳定 JSON 装配。
import fs from "node:fs";

import { expandHome } from "../paths.mjs";
import { BOOT_ALIASES_FILE, BOOT_LIST_FILE, parseAliases, parseBootList } from "../boot-list.mjs";
import { parseAtLocal } from "./schedule.mjs";

function readSource(filePath) {
	try {
		return { text: fs.readFileSync(filePath, "utf8"), missing: false, error: null };
	} catch (e) {
		if (e?.code === "ENOENT") return { text: null, missing: true, error: null };
		return { text: null, missing: false, error: e?.code ?? e?.message ?? String(e) };
	}
}

/**
 * 校验名单/别名文件，返回 `{ok, errors:[{file,line,message}], warnings, sessions}`。
 * 不抛异常：读盘失败进 errors（ok:false，调用方退 2）；空/缺失名单 = ok:true（不假红）。
 */
export function validateBootSources({ listPath, aliasesPath, listDisabled = false, env = process.env, now = Date.now } = {}) {
	const errors = [];
	const warnings = [];
	let aliasMap = new Map();
	if (aliasesPath) {
		const aliases = readSource(aliasesPath);
		if (aliases.error) {
			errors.push({ file: aliasesPath, line: null, message: `读不了别名表 ${BOOT_ALIASES_FILE}：${aliases.error}` });
		} else if (!aliases.missing) {
			const parsed = parseAliases(aliases.text);
			for (const err of parsed.errors) errors.push({ file: aliasesPath, ...err });
			aliasMap = parsed.map;
		}
	}
	let sessions = [];
	if (listPath && !listDisabled) {
		const list = readSource(listPath);
		if (list.error) {
			errors.push({ file: listPath, line: null, message: `读不了名单 ${BOOT_LIST_FILE}：${list.error}` });
		} else if (list.missing) {
			warnings.push({ file: listPath, line: null, message: `名单文件 ${BOOT_LIST_FILE} 不存在（按空名单处理）` });
		} else {
			const parsed = parseBootList(list.text, {
				aliases: aliasMap,
				nowMs: now(),
				homeDir: expandHome("~", env),
				parseAt: parseAtLocal,
			});
			for (const err of parsed.errors) errors.push({ file: listPath, ...err });
			for (const w of parsed.warnings) warnings.push({ file: listPath, ...w });
			sessions = parsed.sessions;
		}
	}
	return { ok: errors.length === 0, errors, warnings, sessions };
}
