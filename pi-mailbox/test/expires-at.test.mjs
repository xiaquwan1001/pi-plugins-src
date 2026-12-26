// mailbox-send --expires-at <ISO>：CLI 暴露 v2 已声明的 expiresAt 字段。
// 口径：合法 ISO 透传到 inbox 件；非法值用法错（exit 2、不写件）；不传不写字段（既有行为不变）；回执可解析。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));

function sandbox() {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-expires-"));
	const target = process.pid;
	mkdirSync(join(root, "presence"), { recursive: true });
	writeFileSync(
		join(root, "presence", `${target}.json`),
		JSON.stringify({ pid: target, cwd: root, heartbeatAt: new Date().toISOString(), boot: false, busy: false, sessionId: "sid-exp" }),
	);
	const env = { ...process.env, PI_MAILBOX_DIR: root };
	return { root, target, env };
}
function run(box, args) {
	return spawnSync(process.execPath, [MAILBOX_SEND, ...args], { env: box.env, encoding: "utf8" });
}
function inboxFiles(box) {
	const dir = join(box.root, "inbox", String(box.target));
	return existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")) : [];
}

test("--expires-at 合法 ISO：透传到件 expiresAt，回执含 file= 且可解析", () => {
	const box = sandbox();
	try {
		const iso = "2099-12-31T23:59:59Z";
		const res = run(box, ["--pid", String(box.target), "--include-self", "--expires-at", iso, "定时消息"]);
		assert.equal(res.status, 0, res.stderr);
		const files = inboxFiles(box);
		assert.equal(files.length, 1);
		const msg = JSON.parse(readFileSync(join(box.root, "inbox", String(box.target), files[0]), "utf8"));
		assert.equal(msg.expiresAt, iso);
		assert.equal(msg.text, "定时消息");
		const m = /file=([^\s]+)/.exec(res.stdout);
		assert.ok(m, res.stdout);
		assert.equal(m[1], join(box.root, "inbox", String(box.target), files[0]));
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("--expires-at 非法值：用法错 exit 2、明确报错、不写件", () => {
	const box = sandbox();
	try {
		for (const bad of ["not-a-date", "2026-12-31", "12/31/2026", "2026-13-40T99:99:99Z", ""]) {
			const res = run(box, ["--pid", String(box.target), "--include-self", "--expires-at", bad, "消息"]);
			assert.equal(res.status, 2, `bad=${JSON.stringify(bad)} → ${res.status}: ${res.stderr}`);
			assert.match(res.stderr, /--expires-at/);
		}
		assert.deepEqual(inboxFiles(box), [], "非法值不落盘");
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("不传 --expires-at：件里没有 expiresAt 字段（既有行为不变）", () => {
	const box = sandbox();
	try {
		const res = run(box, ["--pid", String(box.target), "--include-self", "普通消息"]);
		assert.equal(res.status, 0, res.stderr);
		const files = inboxFiles(box);
		assert.equal(files.length, 1);
		const msg = JSON.parse(readFileSync(join(box.root, "inbox", String(box.target), files[0]), "utf8"));
		assert.equal("expiresAt" in msg, false);
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});
