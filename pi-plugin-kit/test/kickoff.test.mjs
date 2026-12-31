// kickoff 文件指针原语：两个消费包（pi-agent-handoff / pi-peer-agent）共用同一份落盘与指针正文。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";

import {
	KICKOFF_POINTER_PREFIX,
	kickoffBodyFor,
	kickoffBriefPath,
	kickoffOperationKey,
	parseKickoffModel,
	matchesKickoffModel,
	kickoffPointerBody,
	prepareKickoff,
	removeKickoffBrief,
	saveKickoffBrief,
} from "../index.mjs";

test("model identity is exact, qualified and preserves slashes and colon in the id", () => {
	const name = "custom.router-1/org/voice:free";
	const actual = { provider: "custom.router-1", id: "org/voice:free" };
	assert.deepEqual(parseKickoffModel(name), actual);
	assert.ok(matchesKickoffModel(actual, name));
	assert.ok(matchesKickoffModel(name, name));
	assert.ok(!matchesKickoffModel(actual.id, name));
	assert.ok(!matchesKickoffModel({ ...actual, id: "voice:free" }, name));
	for (const invalid of [null, "", "bare", " /x", "-p/m", "p/", "p//m", "p/a b", "p/--x", "p/x*", "p/m\n", "p/" + "x".repeat(512)]) {
		assert.equal(parseKickoffModel(invalid), undefined);
		assert.equal(matchesKickoffModel(invalid, invalid), false);
	}
});

const BRIEF = "Ship the release notes: read /tmp/CHANGELOG.md, add the section, then run npm test.";

test("saveKickoffBrief：内容寻址（同 brief ⇒ 同路径）+ 头部元数据 + 全文落盘", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "kit-kickoff-"));
	try {
		const now = new Date("2026-12-26T10:00:00Z");
		const meta = { sessionId: "session-old-1", sessionFile: "/tmp/s.jsonl", cwd: "/tmp/work", goal: "ship", source: "tool" };
		const first = saveKickoffBrief(path.join(dir, "briefs"), BRIEF, meta, now);
		const again = saveKickoffBrief(path.join(dir, "briefs"), BRIEF, meta, now);
		assert.ok(first);
		assert.equal(again, first, "同 brief + 同所有者必须是同一个文件（指针正文稳定）");
		assert.equal(first, kickoffBriefPath(path.join(dir, "briefs"), BRIEF, meta));
		assert.match(first, /\/[0-9a-f]{24}-session-\.md$/);
		const saved = readFileSync(first, "utf8");
		assert.match(saved, /^<!-- handoff 2026-12-26T10:00:00.000Z -->/);
		assert.match(saved, /from-session: session-old-1/);
		assert.match(saved, /from-file: \/tmp\/s\.jsonl/);
		assert.match(saved, /cwd: \/tmp\/work/);
		assert.match(saved, /goal: ship/);
		assert.match(saved, /source: tool/);
		assert.ok(saved.includes(BRIEF));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("kickoffPointerBody：只给路径与大小，不抄 brief 正文", () => {
	const body = kickoffPointerBody("/tmp/briefs/x.md", 2048);
	assert.ok(body.startsWith(KICKOFF_POINTER_PREFIX));
	assert.match(body, /^  \/tmp\/briefs\/x\.md$/m);
	assert.match(body, /约 2\.0 KiB/);
	assert.equal(body.includes("CHANGELOG"), false);
	assert.ok(body.length < 160);
});

test("kickoffBodyFor / prepareKickoff：默认指针；full 或落盘失败退回全文", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "kit-kickoff-"));
	try {
		const pointer = prepareKickoff({ brief: BRIEF, briefDir: path.join(dir, "briefs"), meta: { cwd: "/p" }, now: new Date(0) });
		assert.equal(pointer.mode, "pointer");
		assert.equal(pointer.created, true);
		assert.ok(pointer.briefFile && fs.existsSync(pointer.briefFile));
		assert.ok(pointer.body.includes(pointer.briefFile));
		assert.equal(pointer.body.includes("CHANGELOG"), false, "brief 正文不进指针");

		const again = prepareKickoff({ brief: BRIEF, briefDir: path.join(dir, "briefs"), meta: { cwd: "/p" }, now: new Date(0) });
		assert.equal(again.briefFile, pointer.briefFile);
		assert.equal(again.created, false, "已存在的归档不算新建（失败回滚不删旧文件）");

		const full = prepareKickoff({ mode: "full", brief: BRIEF, briefDir: path.join(dir, "briefs"), meta: { cwd: "/p" } });
		assert.equal(full.mode, "full");
		assert.equal(full.body, BRIEF);
		assert.ok(full.briefFile, "full 模式仍归档审计");

		const blocked = path.join(dir, "blocked");
		fs.writeFileSync(blocked, "not a dir");
		const fallback = prepareKickoff({ brief: BRIEF, briefDir: path.join(blocked, "briefs") });
		assert.equal(fallback.mode, "full", "写不进去必须退回全文，不能发读不到的指针");
		assert.equal(fallback.body, BRIEF);
		assert.equal(fallback.briefFile, undefined);

		assert.equal(kickoffBodyFor({ brief: BRIEF, briefFile: "/tmp/x.md" }).mode, "pointer");
		assert.equal(kickoffBodyFor({ mode: "full", brief: BRIEF, briefFile: "/tmp/x.md" }).body, BRIEF);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("removeKickoffBrief：删文件并收掉空目录，不删非空目录", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "kit-kickoff-"));
	try {
		const root = path.join(dir, "state", "session-spawn");
		const briefs = path.join(root, "briefs");
		const file = prepareKickoff({ brief: BRIEF, briefDir: briefs, meta: { sessionId: "peer" } }).briefFile;
		assert.ok(file && fs.existsSync(file));
		removeKickoffBrief(file, 2);
		assert.equal(fs.existsSync(file), false);
		assert.equal(fs.existsSync(root), false, "空目录一并收掉（失败路径零写盘）");

		const kept = path.join(dir, "keep");
		fs.mkdirSync(kept, { recursive: true });
		fs.writeFileSync(path.join(kept, "other.txt"), "x");
		const f2 = saveKickoffBrief(kept, BRIEF, { sessionId: "x" });
		removeKickoffBrief(f2, 2);
		assert.equal(fs.existsSync(f2), false);
		assert.equal(fs.existsSync(kept), true, "非空目录不能被收掉");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


test("A1 操作键：canonical cwd + from + goal + brief 任一改变必须换键；同输入稳定", async () => {
	const fs = await import("node:fs");
	const os = await import("node:os");
	const dir = mkdtempSync(path.join(tmpdir(), "kit-opkey-"));
	try {
		const a = path.join(dir, "a");
		const b = path.join(dir, "b");
		fs.mkdirSync(a, { recursive: true });
		fs.mkdirSync(b, { recursive: true });
		const base = { from: "from-1", cwd: a, goal: "g", brief: BRIEF };
		const key = kickoffOperationKey(base);
		assert.notEqual(kickoffOperationKey({ ...base, goal: "g\nh" }), kickoffOperationKey({ ...base, brief: "h\n" + BRIEF }));
		assert.equal(key, kickoffOperationKey({ ...base }), "同输入重试必须稳定");
		assert.equal(key, kickoffOperationKey({ ...base, cwd: `${a}/` }), "同目录尾斜杠归一后同键");
		assert.notEqual(key, kickoffOperationKey({ ...base, cwd: b }), "改目标目录必须换键");
		assert.notEqual(key, kickoffOperationKey({ ...base, goal: "g2" }), "改 goal 必须换键");
		assert.notEqual(key, kickoffOperationKey({ ...base, brief: `${BRIEF} v2` }), "改 brief 必须换键");
		assert.notEqual(key, kickoffOperationKey({ ...base, from: "from-2" }), "改 from 必须换键");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("归档只使用安全的操作键，拒绝把目录或软链作为既有归档", t => {
	const dir = mkdtempSync(path.join(tmpdir(), "kit-archive-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const input = { briefDir: dir, brief: BRIEF, meta: { operationKey: "../outside" } };
	const file = kickoffBriefPath(dir, BRIEF, input.meta);
	assert.equal(path.dirname(file), dir);
	fs.mkdirSync(file);
	assert.equal(prepareKickoff(input).mode, "full");
	fs.rmdirSync(file);
	const saved = prepareKickoff(input);
	assert.equal(saved.created, true);
	assert.equal(fs.statSync(file).mode & 0o077, 0);
	assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
	if (process.platform !== "win32") {
		fs.renameSync(file, file + ".old");
		fs.symlinkSync(file + ".old", file);
		assert.equal(prepareKickoff(input).mode, "full");
	}
});

test("A1 归档：同文不同目录分开且不可变（不覆盖已有归档头）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "kit-kickoff-iso-"));
	try {
		const briefs = path.join(dir, "briefs");
		const metaA = { sessionId: "old-1", cwd: "/tmp/project-a", goal: "g" };
		const metaB = { sessionId: "old-1", cwd: "/tmp/project-b", goal: "g" };
		const fileA = saveKickoffBrief(briefs, BRIEF, metaA, new Date("2026-12-29T01:00:00Z"));
		const fileB = saveKickoffBrief(briefs, BRIEF, metaB, new Date("2026-12-29T02:00:00Z"));
		assert.ok(fileA && fileB);
		assert.notEqual(fileA, fileB, "同文不同目录不得共用归档路径/互相覆盖");
		const contentA = readFileSync(fileA, "utf8");
		const contentB = readFileSync(fileB, "utf8");
		assert.match(contentA, /cwd: \/tmp\/project-a/);
		assert.match(contentB, /cwd: \/tmp\/project-b/);
		// 同任务重试再次写同一归档：保留首次内容与时间（不可变）
		const again = saveKickoffBrief(briefs, BRIEF, { ...metaA, sessionFile: "/changed.jsonl" }, new Date("2026-12-29T03:00:00Z"));
		assert.equal(again, fileA);
		assert.equal(readFileSync(fileA, "utf8"), contentA, "已存在归档不得被重试改写");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
