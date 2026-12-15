// paths.mjs —— 状态根与文件路径解析（全包唯一拼 state/orchestrator 的地方）。
import path from "node:path";

import { agentDir } from "pi-plugin-kit";

export const STATE_SUBDIR = ["state", "orchestrator"];

export function orchRoot(env = process.env) {
	const explicit = typeof env?.PI_ORCH_STATE === "string" ? env.PI_ORCH_STATE.trim() : "";
	if (explicit) return explicit;
	return path.join(agentDir(env), ...STATE_SUBDIR);
}

export function goalsDir(env = process.env) {
	return path.join(orchRoot(env), "goals");
}

export function goalFile(goalId, env = process.env) {
	return path.join(goalsDir(env), `${goalId}.json`);
}

export function tasksDir(env = process.env) {
	return path.join(orchRoot(env), "tasks");
}

export function taskDir(taskId, env = process.env) {
	return path.join(tasksDir(env), taskId);
}

export function taskFile(taskId, env = process.env) {
	return path.join(tasksDir(env), `${taskId}.json`);
}

export function resultFile(taskId, env = process.env) {
	return path.join(taskDir(taskId, env), "result.json");
}

export function briefsDir(env = process.env) {
	return path.join(orchRoot(env), "briefs");
}

export function briefFile(taskId, env = process.env) {
	return path.join(briefsDir(env), `${taskId}.md`);
}

export function digestsDir(goalId, env = process.env) {
	return path.join(orchRoot(env), "digests", goalId);
}

export function digestFile(goalId, seq, env = process.env) {
	return path.join(digestsDir(goalId, env), `${String(seq).padStart(4, "0")}.json`);
}

export function orchestratorsFile(env = process.env) {
	return path.join(orchRoot(env), "orchestrators.json");
}

export function auditFile(env = process.env) {
	return path.join(orchRoot(env), "audit.log");
}

export function lockFile(id, env = process.env) {
	return path.join(orchRoot(env), `.${id}.lock`);
}
