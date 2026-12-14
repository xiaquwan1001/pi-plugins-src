// `mailbox-send -C <dir>` 在**同一 cwd 有多个会话**时必须拒绝猜测。
//
// 现场（2026-12-10）：`-C the hub project` 把一条本该给 reviewer 会话（pid 693249）的回复投给了同目录的
// 另一个会话（pid 1426160）—— 目录是「项目」不是「人」，猜错一次就是别人的上下文被污染。
// 口径：
//   1. `-C` 命中 >1 个会话 ⇒ exit 3（前置不满足）、stderr 列出候选 pid、**一条都不投**；
//   2. 显式 `--all` 才广播（并给每个匹配会话各投一份）；
//   3. `--pid` 单目标不受影响。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));

function presence(root, pid, cwd) {
	mkdirSync(join(root, "presence"), { recursive: true });
	writeFileSync(
		join(root, "presence", `${pid}.json`),
		JSON.stringify({ pid, cwd, heartbeatAt: new Date().toISOString(), boot: false, status: "idle" }),
	);
}

function inboxCount(root, pid) {
	const dir = join(root, "inbox", String(pid));
	return existsSync(dir) ? readdirSync(dir).length : 0;
}

test("-C 命中同 cwd 两个会话 ⇒ 拒绝投递（exit 3）并列出候选 pid", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-dir-"));
	const cwd = join(root, "repo");
	mkdirSync(cwd, { recursive: true });
	const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 600000)"], { stdio: ["ignore", "ignore", "ignore"], detached: true });
	const pids = [process.pid, child.pid];
	try {
		for (const pid of pids) presence(root, pid, cwd);
		const res = spawnSync(process.execPath, [MAILBOX_SEND, "-C", cwd, "给 reviewer 的回复"], {
			env: { ...process.env, PI_MAILBOX_DIR: root },
			encoding: "utf8",
		});
		assert.equal(res.status, 3, `必须 exit 3（实际 ${res.status}）：${res.stderr}`);
		assert.match(res.stderr, /命中 2 个会话/);
		for (const pid of pids) assert.ok(res.stderr.includes(String(pid)), "候选 pid 要列出来");
		assert.match(res.stderr, /--pid/, "给出可执行的下一步");
		for (const pid of pids) assert.equal(inboxCount(root, pid), 0, "拒绝时一条都不许投");

		// 显式 --all 才广播：两个会话各一份
		const broadcast = spawnSync(process.execPath, [MAILBOX_SEND, "-C", cwd, "--all", "广播"], {
			env: { ...process.env, PI_MAILBOX_DIR: root },
			encoding: "utf8",
		});
		assert.equal(broadcast.status, 0, broadcast.stderr);
		for (const pid of pids) assert.equal(inboxCount(root, pid), 1, "显式广播才允许每会话一份");

		// --pid 单目标：不受这条闸影响
		const single = spawnSync(process.execPath, [MAILBOX_SEND, "--pid", String(pids[1]), "-C", cwd, "只给这个"], {
			env: { ...process.env, PI_MAILBOX_DIR: root },
			encoding: "utf8",
		});
		assert.equal(single.status, 0, single.stderr);
		assert.equal(inboxCount(root, pids[1]), 2);
		assert.equal(inboxCount(root, pids[0]), 1, "另一个会话不许多收");
	} finally {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			/* 已退出 */
		}
		rmSync(root, { recursive: true, force: true });
	}
});
