// paths.mjs —— 任务板状态根与路径解析（唯一实现；G2 状态根 owner = pi-taskboard）。
import fs from "node:fs";
import path from "node:path";

import { autoRoot, nextMarkerRoot } from "pi-auto-core";
import { agentDir, expandHome } from "pi-plugin-kit";

// `~` 展开的唯一实现在 pi-plugin-kit；这里只转出，保持既有导出名。
export { expandHome };

/** `<agentDir>/state/taskboard`；`PI_TASKBOARD_STATE` 可覆盖。 */
export function stateRoot(env = process.env) {
	const override = typeof env?.PI_TASKBOARD_STATE === "string" ? env.PI_TASKBOARD_STATE.trim() : "";
	return path.resolve(override ? expandHome(override, env) : path.join(agentDir(env), "state", "taskboard"));
}

export function dbFile(env = process.env) {
	return path.join(stateRoot(env), "board.db");
}

/**
 * 只读：pi-auto 的「收工但留下下一批」marker 目录（写方只有 pi-auto，本包只做快照展示）。
 * 根归 pi-auto-core：默认走 `nextMarkerRoot()`；显式传入 env 时用同口径的 `autoRoot({ env })`
 * （pi-auto-core 0.4.0 的 `nextMarkerRoot()` 不接受 opts，只读 process.env）。
 */
export function nextMarkerDir(env = process.env) {
	return env === process.env ? nextMarkerRoot() : path.join(autoRoot({ env }), "next");
}

export function briefsDir(env = process.env) {
	return path.join(stateRoot(env), "briefs");
}

export function logsDir(env = process.env) {
	return path.join(stateRoot(env), "logs");
}

export function ensureStateRoot(env = process.env) {
	const dir = stateRoot(env);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

export function realCwd(cwd) {
	const resolved = path.resolve(expandHome(String(cwd ?? ".")));
	return fs.realpathSync(resolved);
}
