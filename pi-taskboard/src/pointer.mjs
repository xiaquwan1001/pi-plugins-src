// pointer.mjs —— 自动更新的任务指针文件（生成块 + 幂等 --check/--write/--dry-run）。
//
// 参照 lobcorp runs_index_regen.py 的「显式标记块 + 块外逐字节不动 + 幂等校验」与
// y700 INDEX/STATUS 的「当前真相唯一入口 + 最近窗口」口径：
//   * 只重写 <!-- BEGIN generated:taskboard-pointer --> ... <!-- END generated:taskboard-pointer --> 块；
//   * 内容全部由 board.db 现算（不含生成时间等易变字段），重复 --write 幂等、--check 可做门禁；
//   * 任务终态在有 board_config.pointer_file 时自动刷新（core.runWrite 写收口），
//     也可手工 `taskboard index --write|--check|--dry-run`；
//   * 指针只写插件/全局运行态（<stateRoot>/pointers/<board>.md 或 <stateRoot>/POINTER.md），
//     绝不写项目原生 `.pi/` 目录；历史 `.pi/taskboard-pointer.md` 配置只读迁移。
import fs from "node:fs";
import path from "node:path";

import { agentDir, writeFileAtomic } from "pi-plugin-kit";

import { openWriteDb, openQueryDb } from "./db.mjs";
import { roundStatus } from "./core/rounds.mjs";
import { isBoardQuery } from "./core/actions.mjs";
import { ensureStateRoot, stateRoot } from "./paths.mjs";

export const POINTER_BEGIN = "<!-- BEGIN generated:taskboard-pointer -->";
export const POINTER_END = "<!-- END generated:taskboard-pointer -->";
const TERMINAL = new Set(["done", "failed", "cancelled"]);
const LEVEL_ORDER = { p0: 0, p1: 1, p2: 2, p3: 3 };

const iso = (now = Date.now()) => new Date(now).toISOString();

function levelRank(level) {
	return LEVEL_ORDER[level] ?? 9;
}

function oneLine(text, max = 160) {
	const s = String(text ?? "").replace(/\s+/g, " ").trim();
	if (!s) return "";
	return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function loadTaskRows(db, board) {
	const args = [];
	let sql = "SELECT * FROM tasks";
	if (board) {
		sql += " WHERE board = ?";
		args.push(board);
	}
	return db.prepare(sql).all(...args);
}

function loadAllStates(db) {
	return new Map(db.prepare("SELECT id, state FROM tasks").all().map((r) => [r.id, r.state]));
}

function waitingOn(db, taskId, stateById) {
	const deps = db
		.prepare("SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY depends_on")
		.all(taskId)
		.map((r) => r.depends_on);
	return deps.filter((d) => stateById.get(d) !== "done");
}

/**
 * 渲染生成块正文（含 BEGIN/END 标记）。内容仅由 DB 现算：相同 DB 状态 ⇒ 逐字节相同。
 */
export function renderPointerBlock(db, { now = Date.now(), board = null, recent = 10, dbFile = null } = {}) {
	const nowIso = iso(now);
	const rows = db ? loadTaskRows(db, board) : [];
	const stateById = db ? loadAllStates(db) : new Map(); // 依赖可能跨 board，状态表用全库（与 listTasks/brief 同口径）
	const memberStats = new Map();
	try {
		for (const r of db
			?.prepare(
				`SELECT task_id, COUNT(*) AS total,
				 SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) AS done,
				 SUM(CASE WHEN state NOT IN ('done','failed','cancelled') THEN 1 ELSE 0 END) AS open
				 FROM task_members GROUP BY task_id`,
			)
			.all() ?? []) {
			memberStats.set(r.task_id, { total: Number(r.total), done: Number(r.done), open: Number(r.open) });
		}
	} catch {
		/* 旧库/无表忽略：指针输出保持字节不变 */
	}
	const memberSuffix = (id) => {
		const s = memberStats.get(id);
		return s ? ` · members=${s.done}/${s.total} open=${s.open}` : "";
	};
	const active = rows.filter((r) => !r.archived_at);
	const archived = rows.filter((r) => r.archived_at);
	const terminal = (r) => TERMINAL.has(r.state);
	const staleOf = (r) => !terminal(r) && r.expires_at && r.expires_at <= nowIso;
	const overdueOf = (r) => !terminal(r) && r.due_at && r.due_at <= nowIso;
	const readyOf = (r) =>
		r.state === "todo" && !r.archived_at && !memberStats.has(r.id) && waitingOn(db, r.id, stateById).length === 0 && !staleOf(r);
	const sortKey = (a, b) =>
		Number(b.priority) - Number(a.priority) ||
		levelRank(a.level) - levelRank(b.level) ||
		Number(a.seq) - Number(b.seq);

	const doing = active.filter((r) => ["reserved", "doing", "follow-up", "review-required", "blocked"].includes(r.state)).sort(sortKey);
	const ready = active.filter(readyOf).sort(sortKey);
	const blocked = active.filter((r) => r.state === "blocked");
	const overdue = active.filter(overdueOf).sort(sortKey);
	const stale = active.filter(staleOf).sort(sortKey);
	const recentDone = active
		.filter((r) => r.state === "done")
		.sort((a, b) => String(b.finished_at ?? b.updated_at).localeCompare(String(a.finished_at ?? a.updated_at)) || Number(b.seq) - Number(a.seq))
		.slice(0, Math.max(0, Number(recent) || 0));

	const stateCounts = {};
	for (const r of active) stateCounts[r.state] = (stateCounts[r.state] ?? 0) + 1;
	const levelCounts = {};
	for (const r of active.filter((x) => !terminal(x))) levelCounts[r.level ?? "p2"] = (levelCounts[r.level ?? "p2"] ?? 0) + 1;

	const lines = [];
	lines.push(POINTER_BEGIN);
	lines.push(
		`> 本段由 \`taskboard index --write\` 生成，勿手改（\`taskboard index --check\` 校验漂移）；数据源：${dbFile ? path.basename(dbFile) : "board.db"}${board ? ` · board=${board}` : ""}。`,
	);
	lines.push("> 时间口径：UTC（到期/过期按当前时刻现算；块内不含生成时间，重复生成幂等）。");
	lines.push("");
	lines.push("## 总览");
	const stateText = Object.keys(stateCounts)
		.sort()
		.map((s) => `${s}=${stateCounts[s]}`)
		.join(" ");
	const levelText = ["p0", "p1", "p2", "p3"]
		.filter((l) => levelCounts[l])
		.map((l) => `${l}=${levelCounts[l]}`)
		.join(" ");
	lines.push(
		`- active=${active.length} archived=${archived.length} ready=${ready.length} doing=${active.filter((r) => r.state === "doing").length} blocked=${blocked.length} overdue=${overdue.length} stale=${stale.length}`,
	);
	if (stateText) lines.push(`- 状态：${stateText}`);
	if (levelText) lines.push(`- 等级（未终态）：${levelText}`);
	lines.push("");

	const roundNote = row => {
		const { followup } = roundStatus(db, row);
		return followup ? ` · ${followup.intent}: ${oneLine(followup.next, 80)}` : "";
	};
	lines.push("## 待领取（ready，按 priority/level/seq）");
	if (!ready.length) lines.push("- （无）");
	for (const r of ready) {
		const note = r.progress_note ? ` — ${oneLine(r.progress_note, 80)}` : "";
		const acc = String(r.acceptance ?? "").trim() ? ` · 验收=${oneLine(r.acceptance, 80)}` : " · 验收=【缺】";
		lines.push(
			`- ${r.id} [${r.level ?? "p2"}｜P${r.priority}] ${oneLine(r.title, 100)}${memberSuffix(r.id)}${r.due_at ? ` · due=${r.due_at}` : ""}${r.expires_at ? ` · expires=${r.expires_at}` : ""}${acc}${note}${roundNote(r)}`,
		);
	}
	lines.push("");

	lines.push("## 进行中 / 阻塞 / 待确认");
	if (!doing.length) lines.push("- （无）");
	for (const r of doing) {
		const needs = r.state === "blocked" && r.needs ? ` · needs=${oneLine(r.needs, 80)}` : "";
		const note = r.progress_note ? ` — ${oneLine(r.progress_note, 80)}` : "";
		const acc = String(r.acceptance ?? "").trim() ? ` · 验收=${oneLine(r.acceptance, 80)}` : " · 验收=【缺】";
		lines.push(
			`- ${r.id} [${r.level ?? "p2"}｜P${r.priority}] ${r.state} ${Number(r.progress ?? 0)}% ${oneLine(r.title, 100)}${memberSuffix(r.id)}${r.due_at ? ` · due=${r.due_at}` : ""}${r.expires_at ? ` · expires=${r.expires_at}` : ""}${acc}${needs}${note}${roundNote(r)}`,
		);
	}
	lines.push("");

	lines.push("## 到期 / 过期（时效性）");
	if (!overdue.length && !stale.length) lines.push("- （无）");
	for (const r of overdue) lines.push(`- overdue ${r.id} due=${r.due_at} [${r.level ?? "p2"}] ${oneLine(r.title, 100)}`);
	for (const r of stale) lines.push(`- stale ${r.id} expires=${r.expires_at} [${r.level ?? "p2"}] ${oneLine(r.title, 100)}（陈旧即失效，claim 跳过；需 update --expires-at 续期）`);
	lines.push("");

	lines.push(`## 最近完成（最近 ${Math.max(0, Number(recent) || 0)} 条，轮回窗口外已归档）`);
	if (!recentDone.length) lines.push("- （无）");
	for (const r of recentDone) {
		const summary = r.result_summary ? ` — ${oneLine(r.result_summary, 100)}` : "";
		let gate = "";
		try {
			const parsed = JSON.parse(r.result_json ?? "{}");
			if (parsed?.gate === "unverified") gate = " · UNVERIFIED";
		} catch {
			/* ignore */
		}
		lines.push(`- ${r.id} [${r.level ?? "p2"}] done${gate}${r.finished_at ? ` ${r.finished_at}` : ""} ${oneLine(r.title, 100)}${memberSuffix(r.id)}${summary}`);
	}
	lines.push(POINTER_END);
	return lines.join("\n");
}

/** 只替换 BEGIN/END 标记块；块外内容逐字节不动。文件缺失则新建（带标题头）。 */
export function upsertPointerContent(existing, block) {
	const begin = existing?.indexOf(POINTER_BEGIN) ?? -1;
	const end = existing?.indexOf(POINTER_END) ?? -1;
	if (existing !== null && existing !== undefined && begin >= 0 && end > begin) {
		const afterEnd = end + POINTER_END.length;
		return `${existing.slice(0, begin)}${block}${existing.slice(afterEnd)}`;
	}
	if (existing === null || existing === undefined || existing === "") {
		return `# Taskboard 任务指针\n\n${block}\n`;
	}
	const sep = existing.endsWith("\n") ? "\n" : "\n\n";
	return `${existing}${sep}${block}\n`;
}

function unifiedDiff(before, after, file) {
	const a = String(before ?? "").split("\n");
	const b = String(after ?? "").split("\n");
	const out = [`--- ${file}`, `+++ ${file}`];
	const max = Math.max(a.length, b.length);
	for (let i = 0; i < max; i += 1) {
		if (a[i] === b[i]) continue;
		if (a[i] !== undefined) out.push(`-${a[i]}`);
		if (b[i] !== undefined) out.push(`+${b[i]}`);
	}
	return `${out.join("\n")}\n`;
}

const underRoot = (resolved, root) => {
	const base = path.resolve(String(root));
	return resolved === base || resolved.startsWith(`${base}${path.sep}`);
};

/**
 * 目标是否落在项目原生 `.pi/` 目录（历史遗留 `<project>/.pi/taskboard-pointer.md`）。
 * pi agent 根（agentDir）与 taskboard 状态根（stateRoot）不算项目 `.pi/`，允许写入。
 */
export function isPiNativePointerTarget(file, { env = process.env } = {}) {
	if (!file) return false;
	const resolved = path.resolve(String(file));
	if (underRoot(resolved, stateRoot(env)) || underRoot(resolved, agentDir(env))) return false;
	return resolved.split(path.sep).includes(".pi");
}

/** 插件运行态指针位置：每 board = `<stateRoot>/pointers/<board>.md`；无 board = `<stateRoot>/POINTER.md`。 */
export function statePointerFile({ env = process.env, board = null } = {}) {
	const root = stateRoot(env);
	if (!board) return path.join(root, "POINTER.md");
	const safe = String(board).replace(/[^A-Za-z0-9._-]/g, "_");
	return path.join(root, "pointers", `${safe}.md`);
}

function resolvePointerTarget(db, { board = null, file = null, env = process.env } = {}) {
	const pick = (candidate, scope) => {
		const resolved = path.resolve(String(candidate));
		if (isPiNativePointerTarget(resolved, { env })) {
			return { target: statePointerFile({ env, board: scope }), legacySource: resolved };
		}
		return { target: resolved, legacySource: null };
	};
	if (file) return pick(file, board);
	if (board && db) {
		try {
			const row = db.prepare("SELECT pointer_file FROM board_config WHERE board = ?").get(board);
			if (row?.pointer_file) return pick(row.pointer_file, board);
		} catch {
			/* 旧库/无表忽略：回退 env / 默认位置 */
		}
	}
	if (env?.PI_TASKBOARD_POINTER_FILE?.trim()) return pick(env.PI_TASKBOARD_POINTER_FILE.trim(), board);
	return { target: statePointerFile({ env }), legacySource: null };
}

export function resolvePointerFile(db, { board = null, file = null, env = process.env } = {}) {
	return resolvePointerTarget(db, { board, file, env }).target;
}

function readText(file) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") return null;
		throw error;
	}
}

// 原子文本写委托 kit `writeFileAtomic`：文件 0644 / 新建目录 0700 由这里显式传，
// 保持 pointer 既有权限语义；kit 失败返回 false，这里转回抛错（原实现即抛，调用方不需改）。
function writeAtomic(file, content) {
	if (!writeFileAtomic(file, content, { mode: 0o644, dirMode: 0o700 })) {
		throw new Error(`taskboard pointer: failed to write ${file}`);
	}
}

/**
 * 把 `board_config.pointer_file` 里历史的项目 `.pi/` 目标迁移到插件状态根。
 * 只更新 DB 配置与插件状态文件（旧文件存在时读取内容作新文件初始内容，保留块外文本）；
 * 不写、不删项目 `.pi/` 下任何文件。重复执行幂等。
 */
export function migrateLegacyPointers(db, { env = process.env, board = null } = {}) {
	const migrated = [];
	let rows = [];
	try {
		rows = db
			.prepare("SELECT board, pointer_file FROM board_config WHERE pointer_file IS NOT NULL AND pointer_file != ''")
			.all();
	} catch {
		return migrated;
	}
	for (const row of rows) {
		if (board && row.board !== board) continue;
		const legacy = path.resolve(String(row.pointer_file));
		if (!isPiNativePointerTarget(legacy, { env })) continue;
		const next = statePointerFile({ env, board: row.board });
		try {
			if (!fs.existsSync(next)) {
				const before = readText(legacy);
				if (before !== null) writeAtomic(next, before);
			}
		} catch {
			continue; // 旧内容读取/新文件落盘失败则保留原配置，下次重试
		}
		try {
			db.prepare("UPDATE board_config SET pointer_file = ? WHERE board = ?").run(next, row.board);
			migrated.push({ board: row.board, from: legacy, to: next });
		} catch {
			/* best-effort side channel */
		}
	}
	return migrated;
}

/**
 * `taskboard index`：mode = write（默认）| check | dry-run。
 * check 与磁盘逐字节比对（文件缺失/未生成也算漂移），ok:false + exitCode:1。
 */
export function pointerCommand({ env = process.env, now = Date.now(), board = null, file = null, recent = 10, mode = "write", db: dbOpt = null } = {}) {
	const { db, error } = isBoardQuery("index", { mode }) ? openQueryDb({ env, db: dbOpt }) : openWriteDb({ env, db: dbOpt });
	if (error) return error;
	const own = !dbOpt;
	try {
		const resolved = resolvePointerTarget(db, { board, file, env });
		const target = resolved.target;
		if (mode === "write") migrateLegacyPointers(db, { env, board });
		// 文件路径能唯一反查到某个 board 的 pointer_file 时，检查/写盘沿用该 board 范围（与自动刷新同口径）。
		let scopeBoard = board;
		if (db && !scopeBoard) {
			try {
				const owners = db.prepare("SELECT board FROM board_config WHERE pointer_file = ?").all(target);
				if (owners.length === 1) scopeBoard = owners[0].board;
			} catch {
				/* ignore */
			}
		}
		const block = renderPointerBlock(db, { now, board: scopeBoard, recent, dbFile: env?.PI_TASKBOARD_STATE ? path.join(env.PI_TASKBOARD_STATE, "board.db") : null });
		let before = readText(target);
		// 历史 .pi 指针只读兼容：新位置未落盘时以旧文件内容为基底（保留块外文本），再写到状态根。
		if (before === null && mode !== "check" && resolved.legacySource) {
			try {
				before = readText(resolved.legacySource);
			} catch {
				/* ignore */
			}
		}
		if (before !== null && ((before.includes(POINTER_BEGIN) && !before.includes(POINTER_END)) || (before.includes(POINTER_END) && !before.includes(POINTER_BEGIN)) || (before.includes(POINTER_BEGIN) && before.indexOf(POINTER_END) < before.indexOf(POINTER_BEGIN)))) {
			return { ok: false, reason: "pointer-malformed", exitCode: 1, message: `${target} has malformed taskboard-pointer markers (BEGIN/END mismatch); fix markers manually`, file: target };
		}
		const after = upsertPointerContent(before, block);
		const changed = before !== after;
		if (mode === "check") {
			if (!changed) return { ok: true, file: target, board: scopeBoard, changed: false, bytes: Buffer.byteLength(after, "utf8") };
			return {
				ok: false,
				reason: "pointer-drift",
				exitCode: 1,
				message: `${target} ${before === null ? "missing" : "out of date"} (run taskboard index --write)`,
				file: target,
				changed: true,
			};
		}
		if (mode === "dry-run") {
			return { ok: true, dryRun: true, file: target, board: scopeBoard, changed, diff: changed ? unifiedDiff(before ?? "", after, target) : "" };
		}
		if (isPiNativePointerTarget(target, { env })) {
			return { ok: false, reason: "invalid-pointer-file", exitCode: 2, message: `refusing to write taskboard pointer inside project .pi/: ${target}`, file: target };
		}
		if (!changed) return { ok: true, file: target, board: scopeBoard, changed: false, bytes: Buffer.byteLength(after, "utf8") };
		writeAtomic(target, after);
		return { ok: true, file: target, board: scopeBoard, changed: true, bytes: Buffer.byteLength(after, "utf8") };
	} finally {
		if (own) db?.close();
	}
}

/**
 * 自动刷新：board_config.pointer_file 已配置的每个 board 各写各的；都没有时若 env 显式给了
 * PI_TASKBOARD_POINTER_FILE 则刷新全局指针。默认不新建文件（只更新已存在的指针，避免在
 * 不活跃项目里反复「再生」小文件）；`create:true` 仅用于显式 index/config 写盘。
 * 失败只吞掉（旁路，不影响板状态/退出码）。
 */
export function syncPointers(db, { env = process.env, now = Date.now(), recent = 10, create = false, board = null, boards = null } = {}) {
	const wanted = new Set();
	if (board) wanted.add(board);
	if (Array.isArray(boards)) for (const b of boards) if (b) wanted.add(b);
	const scoped = wanted.size > 0;
	if (scoped) {
		for (const b of wanted) {
			try {
				migrateLegacyPointers(db, { env, board: b });
			} catch {
				/* best-effort side channel */
			}
		}
	} else {
		try {
			migrateLegacyPointers(db, { env });
		} catch {
			/* best-effort side channel */
		}
	}
	const targets = [];
	try {
		const rows = db.prepare("SELECT board, pointer_file FROM board_config WHERE pointer_file IS NOT NULL AND pointer_file != ''").all();
		for (const row of rows) {
			if (scoped && !wanted.has(row.board)) continue;
			targets.push({ board: row.board, file: row.pointer_file });
		}
		if (!scoped && targets.length === 0 && env?.PI_TASKBOARD_POINTER_FILE?.trim()) {
			targets.push({ board: null, file: env.PI_TASKBOARD_POINTER_FILE.trim() });
		}
	} catch {
		return { ok: true, updated: [] };
	}
	const updated = [];
	for (const item of targets) {
		try {
			const raw = path.resolve(String(item.file));
			const legacy = isPiNativePointerTarget(raw, { env });
			const target = legacy ? statePointerFile({ env, board: item.board }) : raw;
			// 历史 .pi 指针存在时允许迁移到状态根；其余缺失目标仍不自动新建。
			if (!create && !fs.existsSync(target) && !(legacy && fs.existsSync(raw))) continue;
			const res = pointerCommand({ env, now, board: item.board, file: item.file, recent, mode: "write", db });
			if (res.ok && res.changed) updated.push(res.file);
		} catch {
			/* best-effort side channel */
		}
	}
	return { ok: true, updated };
}

export { ensureStateRoot };
