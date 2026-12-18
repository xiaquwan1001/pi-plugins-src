// paths.mjs —— 任务板状态根与路径解析（唯一实现；G2 状态根 owner = pi-taskboard）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { agentDir } from "pi-plugin-kit";

export function expandHome(p, env = process.env) {
	if (typeof p !== "string") return p;
	const home = env?.HOME?.trim() || os.homedir();
	if (p === "~") return home;
	if (p.startsWith("~/")) return path.join(home, p.slice(2));
	return p;
}

/** `<agentDir>/state/taskboard`；`PI_TASKBOARD_STATE` 可覆盖。 */
export function stateRoot(env = process.env) {
	const override = typeof env?.PI_TASKBOARD_STATE === "string" ? env.PI_TASKBOARD_STATE.trim() : "";
	return path.resolve(override ? expandHome(override, env) : path.join(agentDir(env), "state", "taskboard"));
}

export function dbFile(env = process.env) {
	return path.join(stateRoot(env), "board.db");
}

/** 只读：pi-auto 的「收工但留下下一批」marker 目录（写方只有 pi-auto，本包只做快照展示）。 */
export function nextMarkerDir(env = process.env) {
	return path.join(agentDir(env), "state", "auto", "next");
}

export function briefsDir(env = process.env) {
	return path.join(stateRoot(env), "briefs");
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
