/**
 * 「收工但留下下一批」的显式意图 marker：`<autoRoot>/next/<cwdTag>.json`。
 *
 * 为什么要有这个文件（PLAN `handoff-watcher-20261210` §1.1）：会话 `off` 之后进程就退出了，
 * 插件自己没有任何机会「再叫醒谁」；想让「这一批完了、还有下一批」这件事活过进程死亡，
 * 只剩一条路 —— agent 收工时把意图**落到盘上**，让进程外的 watcher 认。
 *
 * 契约（对外冻结，消费方是 `~/.pi/agent/bin/handoff-watch`，只 glob `next/*.json`、以 JSON 里的 `cwd` 为准）：
 *   - 写：只有 `auto_switch({action:"off", next})`，且 `next` 非空才写；`session_shutdown` **不删**。
 *   - 删：本包只负责 ①同 cwd 的 `on` 成功 / `handoff` 成功；②裸 `off`（next 空）且 marker 属于当前会话；
 *     ③TTL（24 h）与「消费后删除」归 watcher。
 *   - `listNextMarkers()` 把 `next/*.json` **原样**交出去（不裁剪、不补默认值、不排序语义），
 *     便于外部消费方拿到自己关心的字段。
 */
import fs from "node:fs";
import path from "node:path";

import { audit, autoRoot, nextMarkerPath, nextMarkerRoot, procStartTime, readJson, writeJsonAtomic } from "pi-auto-core";

export type CheckpointStatus = "pending" | "doing" | "done" | "failed" | "unverified";

/** 阶段检查点（marker v2 可选增量，见 PLAN `audit-and-handoff-dispatch-20261219` §1）。 */
export interface NextMarkerCheckpoint {
	id: string;
	title: string;
	status: CheckpointStatus;
	evidence?: string;
	commit?: string;
	verifiedBy?: string;
	at?: string;
}

const CHECKPOINT_STATUSES: readonly CheckpointStatus[] = ["pending", "doing", "done", "failed", "unverified"];

function normalizeCheckpoints(input: unknown): NextMarkerCheckpoint[] | undefined {
	if (!Array.isArray(input)) return undefined;
	const out: NextMarkerCheckpoint[] = [];
	for (const raw of input) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const record = raw as Record<string, unknown>;
		const id = typeof record.id === "string" ? record.id.trim() : "";
		const title = typeof record.title === "string" ? record.title.trim() : "";
		const status =
			typeof record.status === "string" && (CHECKPOINT_STATUSES as readonly string[]).includes(record.status)
				? (record.status as CheckpointStatus)
				: undefined;
		if (!id || !title || !status) continue;
		const checkpoint: NextMarkerCheckpoint = { id, title, status };
		for (const key of ["evidence", "commit", "verifiedBy", "at"] as const) {
			const value = record[key];
			if (typeof value === "string" && value.trim()) checkpoint[key] = value.trim();
		}
		out.push(checkpoint);
	}
	return out;
}

/** marker 形状（`version:1`，字段名与语义冻结，见 PLAN §1.1）。 */
export interface NextMarker {
	version: 1;
	/** 写入时刻（ISO）。TTL 由 watcher 按这个字段判，24 h。 */
	at: string;
	/** 写 marker 的会话进程；watcher 用它 + `procStart` 判「原会话是不是真死了」。 */
	pid: number;
	/** `/proc/<pid>/stat` 的 starttime（读不到写空串）：pid 复用时不认错人。 */
	procStart: string;
	sessionId: string;
	cwd: string;
	/** 一句话：下一批要干什么（必填，非空）。 */
	next: string;
	/** 文件 + 章节指针，可空串。 */
	todo: string;
	/** 卡人的项（仅已实证人工门；新会话不要再试），可空串。 */
	human: string;
	/** 可选增量：关联的 taskboard 任务 id。 */
	taskId?: string;
	/** 可选增量：第几次尝试/交接。 */
	attempt?: number;
	/** 可选增量：阶段名。 */
	stage?: string;
	/** 可选增量：阶段检查点（只在实际传入时写出）。 */
	checkpoints?: NextMarkerCheckpoint[];
}

export interface WriteMarkerInput {
	cwd: string;
	next: string;
	todo?: string;
	human?: string;
	sessionId?: string;
	pid?: number;
	procStart?: string;
	taskId?: string;
	attempt?: number;
	stage?: string;
	checkpoints?: NextMarkerCheckpoint[];
}

/**
 * 写一份 marker。`next` 空白 ⇒ **不写**（返回 `null`）：裸 `off` 就是「真做完了、没人要接手」，
 * 不许因为顺手写了空串就留下一份会被 watcher 捡起来的假 intent。
 *
 * 可选的 v2 字段（taskId/attempt/stage/checkpoints）只在实际传入时出现：不传时落盘 JSON 与旧形状逐键一致。
 */
export function writeNextMarker(input: WriteMarkerInput): NextMarker | null {
	const next = String(input.next ?? "").trim();
	if (!next) return null;
	const marker: NextMarker = {
		version: 1,
		at: new Date().toISOString(),
		pid: input.pid ?? process.pid,
		procStart: input.procStart ?? procStartTime() ?? "",
		sessionId: input.sessionId ?? "unknown",
		cwd: input.cwd,
		next,
		todo: String(input.todo ?? "").trim(),
		human: String(input.human ?? "").trim(),
	};
	if (typeof input.taskId === "string" && input.taskId.trim()) marker.taskId = input.taskId.trim();
	if (typeof input.attempt === "number" && Number.isFinite(input.attempt)) marker.attempt = input.attempt;
	if (typeof input.stage === "string" && input.stage.trim()) marker.stage = input.stage.trim();
	const checkpoints = normalizeCheckpoints(input.checkpoints);
	if (checkpoints !== undefined) marker.checkpoints = checkpoints;
	const ok = writeJsonAtomic(nextMarkerPath(marker.cwd), marker);
	audit({ kind: "next-marker-write", cwd: marker.cwd, ok, next: marker.next.slice(0, 200) });
	return ok ? marker : null;
}

/**
 * 删掉本 cwd 的 marker。只删自己的那一份（文件名由 `cwdTag` 决定）；返回是否真的删掉了。
 * 没有 marker 时静默返回 `false`（不写审计，否则每次 `on` 都会多一条噪声）。
 */
export function clearNextMarker(cwd: string): boolean {
	const file = nextMarkerPath(cwd);
	let removed = false;
	try {
		if (fs.existsSync(file)) {
			fs.rmSync(file, { force: true });
			removed = !fs.existsSync(file);
		}
	} catch {
		removed = false;
	}
	if (removed) audit({ kind: "next-marker-clear", cwd, file: path.basename(file) });
	return removed;
}

/**
 * 裸 `off`（next 空）清同 cwd 旧 marker：**仅当 marker.sessionId === 当前 sessionId**。
 * 别的会话写的 marker 不动（阴性对照：同一 cwd 上一位会话的接手意图不能被后一位的收工顺手吞掉）。
 * 清掉时由 `clearNextMarker` 落 `next-marker-clear` 审计。
 */
export function clearOwnNextMarker(cwd: string, sessionId: string): boolean {
	const record = readJson<unknown>(nextMarkerPath(cwd));
	if (!record || typeof record !== "object" || Array.isArray(record)) return false;
	if ((record as { sessionId?: unknown }).sessionId !== sessionId) return false;
	return clearNextMarker(cwd);
}

/**
 * 列出 `next/*.json`，**记录原样**返回（JSON 内容不加工）。
 * 读不出来/不是对象的文件跳过（坏文件是 watcher 那边的事，本包不替它删现场）。
 */
export function listNextMarkers(): NextMarker[] {
	let names: string[];
	try {
		names = fs.readdirSync(nextMarkerRoot()).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
	names.sort();
	const out: NextMarker[] = [];
	for (const name of names) {
		const record = readJson<unknown>(path.join(nextMarkerRoot(), name));
		if (record && typeof record === "object" && !Array.isArray(record)) out.push(record as NextMarker);
	}
	return out;
}

/**
 * 事件触发文件：`<autoRoot>/takeover/trigger`（给仓外 `handoff-watch` 的事件驱动触发面，目录不存在就建）。
 * 尽力而为：任何失败都静默（返回 false），不影响 `session_shutdown` 的其余收尾。
 */
export function touchTakeoverTrigger(now = new Date()): boolean {
	try {
		const dir = path.join(autoRoot(), "takeover");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "trigger"), `${now.toISOString()}\n`);
		return true;
	} catch {
		return false;
	}
}
