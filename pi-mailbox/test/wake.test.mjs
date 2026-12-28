// `mailbox-send --wake`：可选「直接唤醒」——跳过 inbox，调与 peer 唤起同一个底层入口
// （`pi-peer-agent --cwd … --source mailbox --kickoff … --json`，内部主路径走 hub 通用 sessions API；旧 hub 才回退 legacy /v1/handoff）。
//
// 口径：
//   1. 强制直接唤醒：即使存在在线会话也**不写 inbox**，stub 调一次；
//   2. cwd 来源 = `-C` 的 realpath，或身份选择器命中**唯一**在线会话的 cwd；命中 0/多个 ⇒ exit 3 要求 -C（不猜）；
//   3. 成功 stdout `woken <sid> (kickoff=delivered)`；失败保持 exit 3，stderr 首行 `wake: <reason>`；
//   4. 用法门：与 --spawn-if-missing / --all / --attach 互斥；缺 cwd 来源 exit 2；
//   5. --dry-run 不调 CLI；--spawn-goal/--spawn-allow 透传。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));

function sandbox() {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-wake-"));
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	const stub = join(root, "fake-pi-peer-agent.sh");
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

function presence(root, pid, fields) {
	mkdirSync(join(root, "presence"), { recursive: true });
	writeFileSync(
		join(root, "presence", `${pid}.json`),
		JSON.stringify({ pid, cwd: fields.cwd, heartbeatAt: new Date().toISOString(), boot: false, busy: false, ...fields }),
	);
}

function inboxFiles(root, pid) {
	const dir = join(root, "inbox", String(pid));
	return existsSync(dir) ? readdirSync(dir) : [];
}

test("--wake + -C：跳过 inbox 直接调 peer 入口一次，即使有在线会话也不写 inbox", () => {
	const box = sandbox();
	box.env.STUB_STDOUT = JSON.stringify({ ok: true, sessionId: "sid-woken-1", transport: "hub", kickoff: "posted" });
	try {
		presence(box.root, process.pid, { cwd: box.repo, sessionId: "sid-online" });
		const res = run(box, ["-C", box.repo, "--wake", "--spawn-goal", "把活干完", "--spawn-allow", "--spawn-bin", box.stub, "直接唤醒的正文"]);
		assert.equal(res.status, 0, `exit 0（实际 ${res.status}）：${res.stderr}`);
		const got = calls(box);
		assert.equal(got.length, 1, "stub 只该被调一次");
		const argv = got[0];
		const value = (flag) => argv[argv.indexOf(flag) + 1];
		assert.equal(value("--cwd"), box.repo, "--cwd 是 -C 的 realpath");
		assert.equal(value("--source"), "mailbox");
		assert.equal(value("--kickoff"), "直接唤醒的正文");
		assert.equal(value("--goal"), "把活干完");
		assert.ok(argv.includes("--allow"), "--spawn-allow 透传");
		assert.ok(argv.includes("--json"));
		assert.match(res.stdout, /woken sid-woken-1 \(kickoff=delivered\)/);
		assert.deepEqual(inboxFiles(box.root, process.pid), [], "--wake 绝不写 inbox（强制直接唤醒，不走 mailbox 轮询）");
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("--wake + 身份选择器：命中唯一在线会话 ⇒ 用其 cwd 调 peer 入口", () => {
	const box = sandbox();
	box.env.STUB_STDOUT = JSON.stringify({ ok: true, sessionId: "sid-woken-2" });
	try {
		presence(box.root, process.pid, { cwd: box.repo, sessionId: "sid-target" });
		const res = run(box, ["--session-id", "sid-target", "--wake", "--spawn-bin", box.stub, "按会话唤醒正文"]);
		assert.equal(res.status, 0, `exit 0（实际 ${res.status}）：${res.stderr}`);
		const argv = calls(box)[0];
		assert.equal(argv[argv.indexOf("--cwd") + 1], box.repo, "cwd 取命中会话名册里的 cwd");
		assert.match(res.stdout, /woken sid-woken-2/);
		assert.deepEqual(inboxFiles(box.root, process.pid), [], "不写目标收件箱");
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("--wake + 身份选择器命中 0（离线）⇒ exit 3 要求 -C，stub 没被调", () => {
	const box = sandbox();
	try {
		const res = run(box, ["--session-id", "sid-offline", "--wake", "--spawn-bin", box.stub, "离线目标"]);
		assert.equal(res.status, 3, `必须 exit 3（实际 ${res.status}）：${res.stderr}`);
		assert.match(res.stderr, /--wake 无法确定目标项目/);
		assert.match(res.stderr, /-C\/--dir/);
		assert.deepEqual(calls(box), [], "无法确定 cwd 时不调 CLI、不猜");
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("--wake 失败 ⇒ exit 3，stderr 首行 wake: <reason>，不伪成功", () => {
	const box = sandbox();
	box.env.STUB_EXIT = "3";
	box.env.STUB_STDOUT = JSON.stringify({ ok: false, reason: "cwd_not_allowed", message: "不在 allow.json" });
	try {
		const res = run(box, ["-C", box.repo, "--wake", "--spawn-bin", box.stub, "会被拒"]);
		assert.equal(res.status, 3, `必须保持 exit 3（实际 ${res.status}）：${res.stderr}`);
		assert.equal(res.stderr.split("\n")[0], "wake: cwd_not_allowed", "stderr 第一行必须是 wake: <reason>");
		assert.doesNotMatch(res.stdout, /woken/, "失败不许伪成功");
		assert.equal(calls(box).length, 1);
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("--wake --dry-run 只打印会执行什么，不调 stub，不写 inbox", () => {
	const box = sandbox();
	try {
		const res = run(box, ["-C", box.repo, "--wake", "--dry-run", "--spawn-bin", box.stub, "干跑"]);
		assert.equal(res.status, 0, `exit 0（实际 ${res.status}）：${res.stderr}`);
		assert.match(res.stdout, /\[dry-run\].*wake|\[dry-run\].*唤醒/);
		assert.ok(res.stdout.includes("--cwd"));
		assert.deepEqual(calls(box), [], "--dry-run 绝不真调 CLI");
		assert.deepEqual(inboxFiles(box.root, process.pid), []);
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});

test("--wake 用法门：与 --spawn-if-missing/--all/--attach 互斥；缺 cwd 来源 exit 2", () => {
	const box = sandbox();
	try {
		const both = run(box, ["-C", box.repo, "--wake", "--spawn-if-missing", "x"]);
		assert.equal(both.status, 2, `实际 ${both.status}：${both.stderr}`);
		assert.match(both.stderr, /--wake 与 --spawn-if-missing 互斥/);

		const broadcast = run(box, ["-C", box.repo, "--wake", "--all", "x"]);
		assert.equal(broadcast.status, 2, `实际 ${broadcast.status}：${broadcast.stderr}`);
		assert.match(broadcast.stderr, /--wake 不能配 --all/);

		const attach = run(box, ["-C", box.repo, "--wake", "--attach", "/tmp/x.png", "x"]);
		assert.equal(attach.status, 2, `实际 ${attach.status}：${attach.stderr}`);
		assert.match(attach.stderr, /--wake 不支持 --attach/);

		const noCwd = run(box, ["--wake", "x"]);
		assert.equal(noCwd.status, 2, `实际 ${noCwd.status}：${noCwd.stderr}`);
		assert.match(noCwd.stderr, /--wake 需要 -C\/--dir/);

		const queued = run(box, ["--session-id", "sid-x", "--wake", "--queue-if-offline", "x"]);
		assert.equal(queued.status, 2, `实际 ${queued.status}：${queued.stderr}`);
		assert.match(queued.stderr, /--wake 与 --queue-if-offline 互斥/);

		assert.deepEqual(calls(box), [], "用法错不调 CLI");
	} finally {
		rmSync(box.root, { recursive: true, force: true });
	}
});
