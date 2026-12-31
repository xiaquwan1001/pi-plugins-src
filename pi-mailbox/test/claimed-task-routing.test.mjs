// 会话认领任务可见 + 任务感知路由（opt-in --avoid-claimed）+ peer 新会话 e2e。
//
// 口径：
//   1. 两来源可见：taskboard doing 租约、handoff 审计 brief/goal；`--list --json` 派生 `claimedTask`（不落盘）；
//   2. 缺来源/读失败/没命中 ⇒ claimedTask:null，所有路由行为与旧版一致（fail-open）；
//   3. 显式 opt-in `--avoid-claimed`（只配 -C、无身份选择器/--all/--wake）：排除已认领会话；
//      剩 1 个投它；剩 0 个 + `--spawn-if-missing` 调 peer CLI 拉新会话（不写 inbox）；剩 0 个没开 spawn ⇒ exit 3
//      `[all-claimed]`；剩 >1 个仍按旧歧义门 exit 3；
//   4. 默认不加 `--avoid-claimed` 时旧模式 100% 兼容（不因会话有任务就改投/拉起）。
//   5. e2e：mailbox-send -> 真 pi-peer-agent CLI -> 本地假 hub 通用 sessions API，验证新会话投递路径。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { annotateClaimedTasks } from "../src/claimed-task.mjs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const MAILBOX_SEND = resolve(HERE, "../bin/mailbox-send");
const TASKBOARD_BIN = resolve(HERE, "../../pi-taskboard/bin/taskboard.mjs");
const PEER_BIN = resolve(HERE, "../../pi-peer-agent/bin/pi-peer-agent.mjs");

function makeSandbox(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-claimed-"));
	const repo = join(root, "repo");
	for (const dir of [repo, join(root, "home"), join(root, "agent"), join(root, "mailbox"), join(root, "tb"), join(root, "hubcfg")]) {
		mkdirSync(dir, { recursive: true });
	}
	const stub = join(root, "fake-pi-peer-agent.sh");
	writeFileSync(
		stub,
		[
			"#!/bin/sh",
			'printf "%s\\n" "$@" >> "$STUB_ARGV_FILE"',
			'printf "%s\\n" "--call-end" >> "$STUB_ARGV_FILE"',
			'if [ -n "$STUB_STDOUT" ]; then printf "%s\\n" "$STUB_STDOUT"; fi',
			'exit "${STUB_EXIT:-0}"',
			"",
		].join("\n"),
	);
	chmodSync(stub, 0o755);
	const argvFile = join(root, "argv.txt");
	const env = {
		...process.env,
		HOME: join(root, "home"),
		PI_MAILBOX_DIR: join(root, "mailbox"),
		PI_CODING_AGENT_DIR: join(root, "agent"),
		PI_TASKBOARD_STATE: join(root, "tb"),
		PI_HUB_CONFIG_DIR: join(root, "hubcfg"),
		PI_TASKBOARD_MAX_PARALLEL: "10",
		STUB_ARGV_FILE: argvFile,
	};
	for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_MAILBOX_LABELS", "PI_HUB_URL", "PI_HUB_TOKEN", "PI_SPAWN_ALLOW_FILE", "PI_SESSION_SPAWN_DEPTH"]) {
		delete env[key];
	}
	const sleepers = [];
	const pids = [];
	const box = {
		root,
		repo,
		agent: join(root, "agent"),
		mailbox: join(root, "mailbox"),
		tb: join(root, "tb"),
		stub,
		argvFile,
		env,
		addPid() {
			const child = spawn("sleep", ["120"], { stdio: "ignore" });
			sleepers.push(child);
			pids.push(child.pid);
			return child.pid;
		},
		cleanup() {
			for (const child of sleepers) {
				try {
					child.kill();
				} catch {
					/* ignore */
				}
			}
			rmSync(root, { recursive: true, force: true });
		},
	};
	t.after(() => box.cleanup());
	return box;
}

function presence(box, pid, fields) {
	const dir = join(box.mailbox, "presence");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, `${pid}.json`),
		JSON.stringify({
			pid,
			cwd: box.repo,
			heartbeatAt: new Date().toISOString(),
			boot: false,
			busy: false,
			mode: "tui",
			...fields,
		}),
	);
}

function runSend(box, args, extraEnv = {}) {
	return spawnSync(process.execPath, [MAILBOX_SEND, ...args], {
		env: { ...box.env, ...extraEnv },
		encoding: "utf8",
	});
}

function taskboard(box, args) {
	const res = spawnSync(process.execPath, [TASKBOARD_BIN, ...args], { env: box.env, encoding: "utf8" });
	assert.equal(res.status, 0, `taskboard ${args.join(" ")} 失败：${res.stdout}\n${res.stderr}`);
	const lines = res.stdout.trim().split("\n").filter(Boolean);
	return JSON.parse(lines[lines.length - 1]);
}

function claimTaskboard(box, sessionId, title = "任务板里的任务", extraArgs = []) {
	const created = taskboard(box, ["create", title, "--cwd", box.repo, "--acceptance", "npm test", "--json"]);
	const taskId = created.task.id;
	const claimArgs = ["claim", taskId, "--cwd", box.repo, "--json", ...(sessionId ? ["--session-id", sessionId] : []), ...extraArgs];
	taskboard(box, claimArgs);
	return taskId;
}

function withBoardDb(box, fn) {
	const db = new DatabaseSync(join(box.tb, "board.db"));
	try {
		db.exec("PRAGMA busy_timeout=5000");
		return fn(db);
	} finally {
		db.close();
	}
}

function expireLease(box, taskId) {
	withBoardDb(box, (db) => {
		db.prepare("UPDATE leases SET expires_at = ? WHERE task_id = ?").run(
			new Date(Date.now() - 60_000).toISOString(),
			taskId,
		);
	});
}

function setLeaseIdentity(box, taskId, { pid, procStart }) {
	withBoardDb(box, (db) => {
		db.prepare("UPDATE leases SET pid = ?, proc_start = ? WHERE task_id = ?").run(pid, procStart, taskId);
	});
}

function seedHandoff(box, sessionId, { goal = "交接过来的任务", brief } = {}) {
	const state = join(box.agent, "state", "agent-handoff");
	const briefs = join(state, "briefs");
	mkdirSync(briefs, { recursive: true });
	let briefFile = null;
	if (brief) {
		briefFile = join(briefs, "brief-1.md");
		writeFileSync(briefFile, `${brief}\n第二行细节\n`);
	}
	const record = {
		ts: new Date().toISOString(),
		event: briefFile ? "swapped" : "dispatch",
		via: "tool",
		sessionId: "old-session",
		...(briefFile ? { replacementSessionId: sessionId } : { toSessionId: sessionId }),
		...(goal ? { goal } : {}),
		...(briefFile ? { briefFile } : {}),
	};
	fs.appendFileSync(join(state, "audit.log"), `${JSON.stringify(record)}\n`);
	return briefFile;
}

function inboxFiles(box, pid) {
	const dir = join(box.mailbox, "inbox", String(pid));
	return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

function stubCalls(box) {
	if (!existsSync(box.argvFile)) return [];
	const chunks = [];
	let current = [];
	for (const line of readFileSync(box.argvFile, "utf8").split("\n")) {
		if (line === "--call-end") {
			chunks.push(current);
			current = [];
		} else if (line) current.push(line);
	}
	return chunks;
}

test("100/200 entries share one board connection, schema check and lease/member lookup per batch", async t => {
	const box = makeSandbox(t);
	const id = claimTaskboard(box, "sid-0");
	const connections = new Set();
	const prepare = DatabaseSync.prototype.prepare;
	const statements = [];
	t.mock.method(DatabaseSync.prototype, "prepare", function (sql, ...args) {
		connections.add(this);
		statements.push(sql);
		return prepare.call(this, sql, ...args);
	});
	const close = t.mock.method(DatabaseSync.prototype, "close");
	for (const n of [100, 200]) {
		connections.clear();
		statements.length = 0;
		close.mock.resetCalls();
		const entries = Array.from({ length: n }, (_, i) => ({ sessionId: "sid-" + i }));
		const rows = await annotateClaimedTasks(entries, { env: box.env });
		assert.equal(connections.size, 1);
		assert.equal(close.mock.callCount(), 1);
		assert.equal(statements.filter(s => /PRAGMA user_version/i.test(s)).length, 1);
		assert.equal(statements.filter(s => /FROM (leases|task_members) /i.test(s)).length, 2);
		assert.equal(rows.length, n);
		assert.equal(rows[0].claimedTask.taskId, id);
		assert.ok(rows.slice(1).every(r => r.claimedTask === null));
	}
});

test("--list 展示 taskboard 当前认领；handoff 历史单独标注、不进入 claimedTask（不落盘）", (t) => {
	const box = makeSandbox(t);
	const pidTb = box.addPid();
	const pidHo = box.addPid();
	const pidNone = box.addPid();
	const taskId = claimTaskboard(box, "sid-tb", "任务板标题");
	presence(box, pidTb, { sessionId: "sid-tb" });
	presence(box, pidHo, { sessionId: "sid-ho" });
	presence(box, pidNone, { sessionId: "sid-none" });
	seedHandoff(box, "sid-ho", { goal: "交接目标", brief: "交接简报第一行" });

	const jsonRun = runSend(box, ["--list", "--json"]);
	assert.equal(jsonRun.status, 0, jsonRun.stderr);
	const rows = JSON.parse(jsonRun.stdout);
	const bySession = new Map(rows.map((row) => [row.sessionId, row]));
	assert.equal(bySession.get("sid-tb").claimedTask.source, "taskboard");
	assert.equal(bySession.get("sid-tb").claimedTask.taskId, taskId);
	assert.equal(bySession.get("sid-tb").claimedTask.title, "任务板标题");
	assert.equal(bySession.get("sid-tb").claimedTask.state, "doing");
	assert.equal(bySession.get("sid-tb").handoffContext, null);
	assert.equal(bySession.get("sid-ho").claimedTask, null, "历史交接不得伪装成当前认领");
	assert.equal(bySession.get("sid-ho").handoffContext.source, "handoff");
	assert.equal(bySession.get("sid-ho").handoffContext.historical, true);
	assert.equal(bySession.get("sid-ho").handoffContext.active, false);
	assert.equal(bySession.get("sid-ho").handoffContext.claimStatus, "historical");
	assert.equal(bySession.get("sid-ho").handoffContext.title, "交接目标");
	assert.equal(bySession.get("sid-none").claimedTask, null);
	assert.equal(bySession.get("sid-none").handoffContext, null);
	// 派生字段不写回名册文件
	const raw = JSON.parse(readFileSync(join(box.mailbox, "presence", `${pidTb}.json`), "utf8"));
	assert.equal("claimedTask" in raw, false, "claimedTask 是读时派生字段，不落盘");
	assert.equal("handoffContext" in raw, false, "handoffContext 是读时派生字段，不落盘");

	const textRun = runSend(box, ["--list"]);
	assert.equal(textRun.status, 0, textRun.stderr);
	assert.match(textRun.stdout, new RegExp(`\\[taskboard:${taskId} doing\\] 任务板标题`));
	assert.match(textRun.stdout, /\[交接历史[^\]]*\] 交接目标/);
});

test("handoff 无 goal 时用 briefs 目录内 brief 首行；越界 brief 路径不读", (t) => {
	const box = makeSandbox(t);
	const pid = box.addPid();
	presence(box, pid, { sessionId: "sid-brief" });
	seedHandoff(box, "sid-brief", { goal: null, brief: "# 简报标题" });
	const res = runSend(box, ["--list", "--json"]);
	const row = JSON.parse(res.stdout).find((e) => e.sessionId === "sid-brief");
	assert.equal(row.claimedTask, null);
	assert.equal(row.handoffContext.source, "handoff");
	assert.equal(row.handoffContext.historical, true);
	assert.equal(row.handoffContext.title, "简报标题");
});

test("仅有历史 handoff：列表可见为历史上下文，但 --avoid-claimed 不排除候选、不触发 all-claimed/spawn", (t) => {
	const box = makeSandbox(t);
	const pid = box.addPid();
	presence(box, pid, { sessionId: "sid-history" });
	seedHandoff(box, "sid-history", { goal: "旧交接目标" });
	const list = runSend(box, ["--list", "--json"]);
	assert.equal(list.status, 0, list.stderr);
	const row = JSON.parse(list.stdout).find((e) => e.sessionId === "sid-history");
	assert.equal(row.claimedTask, null);
	assert.equal(row.handoffContext.historical, true);

	const res = runSend(
		box,
		["-C", box.repo, "--avoid-claimed", "--spawn-if-missing", "--spawn-allow", "--spawn-bin", box.stub, "给历史会话"],
		{ STUB_STDOUT: JSON.stringify({ ok: true, sessionId: "sid-new" }) },
	);
	assert.equal(res.status, 0, `exit 0（实际 ${res.status}）：${res.stderr}`);
	assert.deepEqual(stubCalls(box), [], "历史 handoff 不得触发 spawn");
	assert.equal(inboxFiles(box, pid).length, 1, "历史 handoff 不排除在线会话，正常投 inbox");
});

test("过期租约 / 终态释放不构成忙碌：--avoid-claimed 不排除在线空闲会话", (t) => {
	const expiredBox = makeSandbox(t);
	const expiredPid = expiredBox.addPid();
	presence(expiredBox, expiredPid, { sessionId: "sid-expired" });
	const expiredTask = claimTaskboard(expiredBox, "sid-expired", "过期任务");
	expireLease(expiredBox, expiredTask);
	const expiredRun = runSend(
		expiredBox,
		["-C", expiredBox.repo, "--avoid-claimed", "--spawn-if-missing", "--spawn-bin", expiredBox.stub, "给过期会话"],
		{ STUB_STDOUT: JSON.stringify({ ok: true, sessionId: "sid-new" }) },
	);
	assert.equal(expiredRun.status, 0, expiredRun.stderr);
	assert.deepEqual(stubCalls(expiredBox), [], "过期租约不得触发 spawn");
	assert.equal(inboxFiles(expiredBox, expiredPid).length, 1, "过期租约不排除在线会话");

	const releasedBox = makeSandbox(t);
	const releasedPid = releasedBox.addPid();
	presence(releasedBox, releasedPid, { sessionId: "sid-released" });
	const releasedTask = claimTaskboard(releasedBox, "sid-released", "已释放任务");
	taskboard(releasedBox, ["release", releasedTask, "--force", "--json"]);
	const releasedRun = runSend(
		releasedBox,
		["-C", releasedBox.repo, "--avoid-claimed", "给已释放会话"],
	);
	assert.equal(releasedRun.status, 0, releasedRun.stderr);
	assert.equal(inboxFiles(releasedBox, releasedPid).length, 1, "终态释放不排除在线会话");
});

test("租约属于另一会话不命中：有 sessionId 时不跨会话 PID 回退", (t) => {
	const box = makeSandbox(t);
	const pid = box.addPid();
	presence(box, pid, { sessionId: "sid-new", procStart: "ps-shared" });
	const taskId = claimTaskboard(box, "sid-old", "旧会话任务", ["--pid", String(pid), "--ttl", "30m"]);
	setLeaseIdentity(box, taskId, { pid, procStart: "ps-shared" });
	const list = runSend(box, ["--list", "--json"]);
	assert.equal(list.status, 0, list.stderr);
	const row = JSON.parse(list.stdout).find((e) => e.sessionId === "sid-new");
	assert.equal(row.claimedTask, null, "同 PID 的旧会话租约不得回退命中新会话");
	const res = runSend(box, ["-C", box.repo, "--avoid-claimed", "给新会话"]);
	assert.equal(res.status, 0, res.stderr);
	assert.equal(inboxFiles(box, pid).length, 1, "另一会话的租约不排除当前离线会话");
});

test("无 sessionId 的 presence 按 PID/procStart 兜底命中；procStart 不符不命中", (t) => {
	const hitBox = makeSandbox(t);
	const hitPid = hitBox.addPid();
	presence(hitBox, hitPid, { procStart: "ps-match" });
	const hitTask = claimTaskboard(hitBox, null, "PID 任务", ["--pid", String(hitPid), "--ttl", "30m"]);
	setLeaseIdentity(hitBox, hitTask, { pid: hitPid, procStart: "ps-match" });
	const hitList = runSend(hitBox, ["--list", "--json"]);
	assert.equal(hitList.status, 0, hitList.stderr);
	const hitRow = JSON.parse(hitList.stdout).find((e) => e.pid === hitPid);
	assert.equal(hitRow.claimedTask.taskId, hitTask);
	assert.equal(hitRow.claimedTask.matchedBy, "pid");
	const hitRun = runSend(hitBox, ["-C", hitBox.repo, "--avoid-claimed", "不该投给无 session 的忙会话"]);
	assert.equal(hitRun.status, 3, hitRun.stderr);
	assert.match(hitRun.stderr, /\[all-claimed\]/);
	assert.equal(inboxFiles(hitBox, hitPid).length, 0);

	const missBox = makeSandbox(t);
	const missPid = missBox.addPid();
	presence(missBox, missPid, { procStart: "ps-stale" });
	const missTask = claimTaskboard(missBox, null, "PID 复用的任务", ["--pid", String(missPid), "--ttl", "30m"]);
	setLeaseIdentity(missBox, missTask, { pid: missPid, procStart: "ps-current" });
	const missList = runSend(missBox, ["--list", "--json"]);
	assert.equal(missList.status, 0, missList.stderr);
	const missRow = JSON.parse(missList.stdout).find((e) => e.pid === missPid);
	assert.equal(missRow.claimedTask, null, "procStart 不符按 PID 复用处理，不命中");
	const missRun = runSend(missBox, ["-C", missBox.repo, "--avoid-claimed", "给 PID 复用后的新会话"]);
	assert.equal(missRun.status, 0, missRun.stderr);
	assert.equal(inboxFiles(missBox, missPid).length, 1);
});

test("未来 schema / 读失败 fail-open：不抛错、不排除在线会话", (t) => {
	const futureBox = makeSandbox(t);
	const futurePid = futureBox.addPid();
	presence(futureBox, futurePid, { sessionId: "sid-future" });
	claimTaskboard(futureBox, "sid-future", "未来 schema 任务");
	withBoardDb(futureBox, (db) => db.exec("PRAGMA user_version = 9999"));
	const futureList = runSend(futureBox, ["--list", "--json"]);
	assert.equal(futureList.status, 0, futureList.stderr);
	const futureRow = JSON.parse(futureList.stdout).find((e) => e.sessionId === "sid-future");
	assert.equal(futureRow.claimedTask, null, "未知未来 schema fail-open 为无认领");
	const futureRun = runSend(futureBox, ["-C", futureBox.repo, "--avoid-claimed", "给未来 schema 会话"]);
	assert.equal(futureRun.status, 0, futureRun.stderr);
	assert.equal(inboxFiles(futureBox, futurePid).length, 1);

	const brokenBox = makeSandbox(t);
	const brokenPid = brokenBox.addPid();
	presence(brokenBox, brokenPid, { sessionId: "sid-broken" });
	writeFileSync(join(brokenBox.tb, "board.db"), "not a sqlite database");
	const brokenRun = runSend(brokenBox, ["-C", brokenBox.repo, "--avoid-claimed", "给读库失败会话"]);
	assert.equal(brokenRun.status, 0, brokenRun.stderr);
	assert.equal(inboxFiles(brokenBox, brokenPid).length, 1, "读失败 fail-open 照常投递");
});

test("--avoid-claimed + --spawn-if-missing：项目唯一在线会话已认领 ⇒ 拉起新会话不写 inbox", (t) => {
	const box = makeSandbox(t);
	const pid = box.addPid();
	presence(box, pid, { sessionId: "sid-busy" });
	claimTaskboard(box, "sid-busy");
	const res = runSend(
		box,
		["-C", box.repo, "--avoid-claimed", "--spawn-if-missing", "--spawn-allow", "--spawn-bin", box.stub, "给新会话的正文"],
		{ STUB_STDOUT: JSON.stringify({ ok: true, sessionId: "sid-new", kickoff: "posted" }) },
	);
	assert.equal(res.status, 0, `exit 0（实际 ${res.status}）：${res.stderr}`);
	const calls = stubCalls(box);
	assert.equal(calls.length, 1, "stub 只该被调一次");
	const argv = calls[0];
	const value = (flag) => argv[argv.indexOf(flag) + 1];
	assert.equal(value("--cwd"), fs.realpathSync(box.repo));
	assert.equal(value("--source"), "mailbox");
	assert.equal(value("--kickoff"), "给新会话的正文");
	assert.ok(argv.includes("--allow"));
	assert.ok(argv.includes("--json"));
	assert.match(res.stdout, /spawned sid-new \(kickoff=delivered\)/);
	assert.deepEqual(inboxFiles(box, pid), [], "拉起新会话投递后不写旧会话 inbox");
});

test("阴性控制：不加 --avoid-claimed 时即使已有认领任务也走旧 inbox 投递、绝不 spawn", (t) => {
	const box = makeSandbox(t);
	const pid = box.addPid();
	presence(box, pid, { sessionId: "sid-busy" });
	claimTaskboard(box, "sid-busy");
	const res = runSend(
		box,
		["-C", box.repo, "--spawn-if-missing", "--spawn-bin", box.stub, "旧模式正文"],
		{ STUB_STDOUT: JSON.stringify({ ok: true, sessionId: "sid-new" }) },
	);
	assert.equal(res.status, 0, res.stderr);
	assert.deepEqual(stubCalls(box), [], "没开 --avoid-claimed 绝不因任务归属改道");
	assert.equal(inboxFiles(box, pid).length, 1, "旧路径照常投 inbox");
});

test("--avoid-claimed 混合会话：排除已认领的，投给唯一未认领会话，不 spawn", (t) => {
	const box = makeSandbox(t);
	const pidClaimed = box.addPid();
	const pidFree = box.addPid();
	presence(box, pidClaimed, { sessionId: "sid-claimed" });
	presence(box, pidFree, { sessionId: "sid-free" });
	claimTaskboard(box, "sid-claimed");
	const res = runSend(box, ["-C", box.repo, "--avoid-claimed", "给空闲会话"]);
	assert.equal(res.status, 0, res.stderr);
	assert.equal(inboxFiles(box, pidClaimed).length, 0, "已认领会话不被插入");
	assert.equal(inboxFiles(box, pidFree).length, 1, "消息投给未认领会话");
});

test("--avoid-claimed 全部已认领且没开 --spawn-if-missing ⇒ exit 3 [all-claimed]，一条不投", (t) => {
	const box = makeSandbox(t);
	const pid = box.addPid();
	presence(box, pid, { sessionId: "sid-busy" });
	claimTaskboard(box, "sid-busy");
	const res = runSend(box, ["-C", box.repo, "--avoid-claimed", "不该投给忙会话"]);
	assert.equal(res.status, 3, `实际 ${res.status}：${res.stderr}`);
	assert.match(res.stderr, /\[all-claimed\]/);
	assert.match(res.stderr, /--spawn-if-missing|--wake/);
	assert.equal(inboxFiles(box, pid).length, 0);
});

test("fail-open：来源读不到或 PI_MAILBOX_CLAIMED_TASKS=0 时回退旧模式投递、不误 spawn", (t) => {
	const box = makeSandbox(t);
	const pid = box.addPid();
	presence(box, pid, { sessionId: "sid-busy" });
	claimTaskboard(box, "sid-busy");
	const disabled = runSend(
		box,
		["-C", box.repo, "--avoid-claimed", "--spawn-if-missing", "--spawn-bin", box.stub, "kill switch 旧模式"],
		{ PI_MAILBOX_CLAIMED_TASKS: "0", STUB_STDOUT: JSON.stringify({ ok: true, sessionId: "sid-new" }) },
	);
	assert.equal(disabled.status, 0, disabled.stderr);
	assert.deepEqual(stubCalls(box), [], "关掉任务读取后不因任务改道");
	assert.equal(inboxFiles(box, pid).length, 1, "回退旧 inbox 投递");

	// 另一个会话没有任何任务来源记录（无 DB 命中/无 audit）：同样旧模式投递
	const box2 = makeSandbox(t);
	const pid2 = box2.addPid();
	presence(box2, pid2, { sessionId: "sid-unknown" });
	const missing = runSend(
		box2,
		["-C", box2.repo, "--avoid-claimed", "--spawn-if-missing", "--spawn-bin", box2.stub, "没有任务归属"],
		{ STUB_STDOUT: JSON.stringify({ ok: true, sessionId: "sid-new" }) },
	);
	assert.equal(missing.status, 0, missing.stderr);
	assert.deepEqual(stubCalls(box2), [], "查不到任务归属时按未认领处理，不拉起新会话");
	assert.equal(inboxFiles(box2, pid2).length, 1, "旧模式投给在线会话");
});

test("--avoid-claimed 用法门：必须配 -C，且与身份选择器/--all/--wake 互斥（exit 2）", (t) => {
	const box = makeSandbox(t);
	for (const [args, pattern] of [
		[["--avoid-claimed", "x"], /必须配 -C/],
		[["-C", box.repo, "--session-id", "sid-x", "--avoid-claimed", "x"], /不能与身份选择器/],
		[["-C", box.repo, "--all", "--avoid-claimed", "x"], /不能配 --all/],
		[["-C", box.repo, "--wake", "--avoid-claimed", "x"], /与 --wake 互斥/],
	]) {
		const res = runSend(box, args);
		assert.equal(res.status, 2, `${args.join(" ")} ⇒ ${res.status} ${res.stderr}`);
		assert.match(res.stderr, pattern);
	}
});

test("e2e：--avoid-claimed --spawn-if-missing 经真 pi-peer-agent 走假 hub 通用 sessions API", async (t) => {
	const box = makeSandbox(t);
	const pid = box.addPid();
	presence(box, pid, { sessionId: "sid-occupied" });
	claimTaskboard(box, "sid-occupied");
	const requestsFile = join(box.root, "hub-requests.jsonl");
	const hubScript = `
import fs from "node:fs";
import http from "node:http";
const file = process.env.HUB_REQUESTS_FILE;
const requests = [];
const server = http.createServer((req, res) => {
	let raw = "";
	req.on("data", (chunk) => (raw += chunk));
	req.on("end", () => {
		let body = null;
		try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
		requests.push({ method: req.method, url: req.url, body });
		fs.writeFileSync(file, requests.map((r) => JSON.stringify(r)).join(String.fromCharCode(10)));
		const send = (status, payload) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(payload));
		};
		if (req.method === "GET" && req.url.startsWith("/v1/sessions")) {
			return send(200, { sessions: [], total: 0, truncated: false, live: true });
		}
		if (req.method === "POST" && req.url === "/v1/sessions") {
			return send(201, { session: { id: "sess-e2e", pid: 4242, cwd: body?.cwd }, boot: false });
		}
		if (req.method === "POST" && req.url === "/v1/sessions/sess-e2e/prompt") {
			return send(200, { disposition: "steered", claimed: true });
		}
		return send(404, { error: { code: "not_found", message: req.url } });
	});
});
server.listen(0, "127.0.0.1", () => {
	process.stdout.write(String(server.address().port) + String.fromCharCode(10));
});
`;
	const hub = spawn(process.execPath, ["--input-type=module", "-e", hubScript], {
		env: { ...process.env, HUB_REQUESTS_FILE: requestsFile },
		stdio: ["ignore", "pipe", "inherit"],
	});
	t.after(() => {
		try {
			hub.kill("SIGKILL");
		} catch {
			/* ignore */
		}
	});
	const port = await new Promise((resolvePort, rejectPort) => {
		let buf = "";
		const timer = setTimeout(() => rejectPort(new Error("fake hub 启动超时")), 10_000);
		hub.stdout.on("data", (chunk) => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				clearTimeout(timer);
				resolvePort(Number(buf.slice(0, nl).trim()));
			}
		});
		hub.once("error", (error) => {
			clearTimeout(timer);
			rejectPort(error);
		});
	});
	const kickoff = "请接手这个新任务：先读交接文件里的背景、路径、待办与验收标准，再完成最小修改并跑测试验证后回报结果。";
	const res = runSend(
		box,
		["-C", box.repo, "--avoid-claimed", "--spawn-if-missing", "--spawn-allow", "--spawn-bin", PEER_BIN, "--spawn-goal", "新会话目标", kickoff],
		{ PI_HUB_URL: `http://127.0.0.1:${port}`, PI_HUB_TOKEN: "test-token" },
	);
	assert.equal(res.status, 0, `exit 0（实际 ${res.status}）：${res.stderr}\n${res.stdout}`);
	assert.match(res.stdout, /spawned sess-e2e \(kickoff=delivered\)/);
	const requests = readFileSync(requestsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	const create = requests.find((r) => r.method === "POST" && r.url === "/v1/sessions");
	assert.ok(create, "必须经 hub 通用面建新会话");
	assert.equal(create.body.cwd, fs.realpathSync(box.repo));
	const prompt = requests.find((r) => r.method === "POST" && r.url === "/v1/sessions/sess-e2e/prompt");
	assert.ok(prompt, "必须向新会话投 kickoff");
	assert.match(prompt.body.text, /【pi:handoff:kickoff】/);
	assert.match(prompt.body.text, /新会话目标/);
	assert.equal(prompt.body.text.includes(kickoff), false, "默认文件指针模式：正文不预注入首轮");
	const pointer = prompt.body.text.match(/^  (.+)$/m)?.[1];
	assert.ok(pointer && fs.existsSync(pointer), "指针指向落盘的 brief 文件");
	assert.ok(fs.readFileSync(pointer, "utf8").includes(kickoff));
	assert.deepEqual(inboxFiles(box, pid), [], "已有会话 inbox 不被写入");
});
