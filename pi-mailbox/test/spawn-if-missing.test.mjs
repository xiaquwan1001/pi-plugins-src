// `mailbox-send -C <dir> --spawn-if-missing`：该目录下没有在线会话时先拉一个平级会话（PLAN §5/§7 B 包）。
//
// 口径（冻结）：
//   1. 只在「今天 exit 3」的那条路上动作（范围下没有可投会话），有匹配会话时**绝不**调 spawn（阴性控制）；
//   2. 调 CLI 一次：`--cwd <realpath> --source mailbox --kickoff <正文> --json`（+ 可选 --goal/--allow）；
//   3. CLI 成功 ⇒ 视为 kickoff 已投递（新会话的首条用户消息），**不再写 inbox**，stdout `spawned <sid> (kickoff=delivered)`；
//   4. CLI 不存在/非 0/超时 ⇒ 保持 exit 3，stderr 第一行 `spawn: <reason>`，不伪成功；
//   5. --dry-run 不调 CLI；与 --pid/--session-id/--to 同给 = 用法错 2。
//
// 边界：用临时信箱根 + 临时假 CLI stub（argv 落文件、按 env 回成功/失败），绝不连真 hub、不真 spawn pi。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));

/** 每个用例一套临时根：信箱根 + 范围目录 + stub 脚本。 */
function sandbox() {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-spawn-"));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	// stub：把 argv 一行一个 append 到文件，按 env 打 stdout/stderr 并退出指定码（argv 用 >> 便于数调用次数）。
	const stub = join(root, "fake-pi-session-spawn.sh");
	writeFileSync(
		stub,
		[
			"#!/bin/sh",
			'printf "%s\\n" "$@" >> "$STUB_ARGV_FILE"',
			'printf "%s\\n" "--call-end" >> "$STUB_ARGV_FILE"',
			'if [ -n "$STUB_STDOUT" ]; then printf "%s\\n" "$STUB_STDOUT"; fi',
			'if [ -n "$STUB_STDERR" ]; then printf "%s\\n" "$STUB_STDERR" >&2; fi',
			'exit "${STUB_EXIT:-0}"',
			"",
		].join("\n"),
	);
	chmodSync(stub, 0o755);
	const argvFile = join(root, "argv.txt");
	const env = { ...process.env, PI_MAILBOX_DIR: root, STUB_ARGV_FILE: argvFile };
	return { root, repo, stub, argvFile, env };
}

function run(box, args) {
	return spawnSync(process.execPath, [MAILBOX_SEND, ...args], { env: box.env, encoding: "utf8" });
}

/** stub 收到的 argv（每次调用一段，`--call-end` 分隔）；没被调过返回 []。 */
function calls(box) {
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

function presence(root, pid, cwd) {
	mkdirSync(join(root, "presence"), { recursive: true });
	writeFileSync(
		join(root, "presence", `${pid}.json`),
		JSON.stringify({ pid, cwd, heartbeatAt: new Date().toISOString(), boot: false, status: "idle" }),
	);
}

function inboxFiles(root, pid) {
	const dir = join(root, "inbox", String(pid));
	return existsSync(dir) ? readdirSync(dir) : [];
}

test("无在线会话 + --spawn-if-missing ⇒ stub 被调一次，argv 齐全，exit 0", () => {
	const box = sandbox();
	box.env.STUB_STDOUT = JSON.stringify({ ok: true, sessionId: "sid-new-1", transport: "hub", kickoff: "posted" });
	try {
		const res = run(box, ["-C", box.repo, "--spawn-if-missing", "--spawn-goal", "把 B 包做完", "--spawn-bin", box.stub, "给新会话的简报"]);
		assert.equal(res.status, 0, `exit 0（实际 ${res.status}）：${res.stderr}`);
		const got = calls(box);
		assert.equal(got.length, 1, "stub 只该被调一次");
		const argv = got[0];
		const value = (flag) => argv[argv.indexOf(flag) + 1];
		assert.equal(value("--cwd"), box.repo, "--cwd 是 -C 的 realpath");
		assert.equal(value("--source"), "mailbox");
		assert.equal(value("--kickoff"), "给新会话的简报");
		assert.equal(value("--goal"), "把 B 包做完");
		assert.ok(argv.includes("--json"), "--json 恒定");
		assert.ok(!argv.includes("--allow"), "没给 --spawn-allow 就不传");
		assert.match(res.stdout, /spawned sid-new-1 \(kickoff=delivered\)/);
		assert.deepEqual(inboxFiles(box.root, process.pid), [], "kickoff 即投递 ⇒ 不再写 inbox（不重复投递）");
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("无在线会话 + 不给 --spawn-if-missing ⇒ 老行为 exit 3，stub 没被调", () => {
	const box = sandbox();
	try {
		const res = run(box, ["-C", box.repo, "没人收"]);
		assert.equal(res.status, 3, `必须 exit 3（实际 ${res.status}）：${res.stderr}`);
		assert.match(res.stderr, /没有匹配的在线会话/);
		assert.deepEqual(calls(box), [], "没开 flag 就不许调 spawn");
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("有在线会话 ⇒ 走老投递路径，stub 没被调（阴性控制）", () => {
	const box = sandbox();
	try {
		presence(box.root, process.pid, box.repo);
		const res = run(box, ["-C", box.repo, "--spawn-if-missing", "--spawn-bin", box.stub, "给已有会话"]);
		assert.equal(res.status, 0, `exit 0（实际 ${res.status}）：${res.stderr}`);
		assert.deepEqual(calls(box), [], "有匹配会话时绝不 spawn");
		assert.equal(inboxFiles(box.root, process.pid).length, 1, "走原 inbox 投递，且只投一份");
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("stub exit 3 + reason=cwd_not_allowed ⇒ mailbox-send exit 3，stderr 首行带原因", () => {
	const box = sandbox();
	box.env.STUB_EXIT = "3";
	box.env.STUB_STDOUT = JSON.stringify({ ok: false, reason: "cwd_not_allowed", message: "不在 allow.json" });
	try {
		const res = run(box, ["-C", box.repo, "--spawn-if-missing", "--spawn-bin", box.stub, "会被拒"]);
		assert.equal(res.status, 3, `必须保持 exit 3（实际 ${res.status}）：${res.stderr}`);
		assert.equal(res.stderr.split("\n")[0], "spawn: cwd_not_allowed", "stderr 第一行必须是 spawn: <reason>");
		assert.match(res.stderr, /cwd_not_allowed/);
		assert.doesNotMatch(res.stdout, /spawned/, "失败不许伪成功");
		assert.equal(calls(box).length, 1);
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("--dry-run 只打印会执行什么，不调 stub", () => {
	const box = sandbox();
	try {
		const res = run(box, ["-C", box.repo, "--spawn-if-missing", "--dry-run", "--spawn-bin", box.stub, "干跑"]);
		assert.equal(res.status, 0, `exit 0（实际 ${res.status}）：${res.stderr}`);
		assert.match(res.stdout, /\[dry-run\]/);
		assert.ok(res.stdout.includes("--cwd"), "要打印会执行的 argv");
		assert.deepEqual(calls(box), [], "--dry-run 绝不真调 CLI");
		assert.deepEqual(inboxFiles(box.root, process.pid), []);
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("用法门：与 --session-id 同给 exit 2；缺 -C 也 exit 2", () => {
	const box = sandbox();
	try {
		const combined = run(box, ["-C", box.repo, "--session-id", "sid-x", "--spawn-if-missing", "--spawn-bin", box.stub, "猜错就污染别人上下文"]);
		assert.equal(combined.status, 2, `显式身份 + spawn ⇒ 用法错 2（实际 ${combined.status}）：${combined.stderr}`);
		assert.match(combined.stderr, /--spawn-if-missing 不能与身份选择器同时给/);

		const noDir = run(box, ["--spawn-if-missing", "--spawn-bin", box.stub, "没说拉在哪个项目"]);
		assert.equal(noDir.status, 2, `没有 -C ⇒ 用法错 2（实际 ${noDir.status}）：${noDir.stderr}`);
		assert.match(noDir.stderr, /必须配 -C/);

		assert.deepEqual(calls(box), [], "用法错不调 CLI");
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});
