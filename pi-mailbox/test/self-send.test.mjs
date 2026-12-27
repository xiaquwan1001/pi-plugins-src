// 自投闸（2026-12-10 Median 事故）：`mailbox-send` 从会话里跑时是**子进程**，名册里 `<pid>.json` 写的是上层
// `pi` 进程的 pid，不是 `$$`。没有判据时，会话会把名册里自己那行当成「同仓另一个会话」，用 `--pid` 给自己
// 发协调消息 —— 消息绕一圈回到本上下文，被当成别人递来的话，白跑一轮。
//
// 三个不变量：
//   1. `--list` 标出本会话（文本 `← 本会话` / JSON `self: true`），调用方不必自己比对 pid。
//   2. 广播面（`--all` / `-C`）默认跳过自己，并在 stderr 说明跳过了谁；`--include-self` 才全投。
//   3. `--pid <自己>` 直接拒绝（exit 3），不写文件；`--include-self` 才放行。
// 判据只依赖进程树（ppid 链上第一个 `comm == "pi"` 的祖先），不做 cwd/名字推断 —— 同目录多会话时猜错
// 就是本上下文被污染。终端里直接手跑（没有 pi 祖先）时不存在「自己」，行为不变。
//
// 夹具注意：所有命令必须在**同一个** fake-pi 进程里跑完。每次 spawn 都是新的 `$$`，跨进程比对 pid 的断言
// 只会测出「pid 变了」；而且不能 `exec` 到 node（execve 会把 comm 换回 node，进程链上就没 pi 了）。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));

/** 名册夹具：本会话（`$$` = fake pi 的 pid）+ 一个别人的 pid（真活着的 sleep）。 */
const FIXTURE_SH = `
set -u
MB="$1"; root="$2"; other="$3"; cmds="$4"
SELF=$$
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
mkdir -p "$root/presence"
printf '{"pid":%s,"sessionId":"self-session","cwd":"/repo/self","heartbeatAt":"%s","boot":false}' "$$" "$now" > "$root/presence/$$.json"
printf '{"pid":%s,"sessionId":"other-session","cwd":"/repo/other","heartbeatAt":"%s","boot":false}' "$other" "$now" > "$root/presence/$other.json"
run() { PI_MAILBOX_DIR="$root" "$NODE_BIN" "$MB" "$@" 2>&1; echo "@@@rc=$?"; }
show() { find "$root/inbox" -name '*.json' -printf '%P\n' 2>/dev/null | sort; echo "@@@rc=0"; }
showPending() { find "$root/pending" -name '*.json' -printf '%P\n' 2>/dev/null | sort; echo "@@@rc=0"; }
. "$cmds"
`;

/**
 * 用「comm 叫 pi 的 bash」当上层会话：kernel 的 `comm` 取 argv[0] 的 basename，把 bash 软链成 `pi` 就能在
 * 没有真 pi 的机器上造出「我的祖先是 pi」这条进程链（真机上那份就是 `ps` 里的 `pi` 进程）。
 *
 * @returns {{ sections: {rc: number, out: string}[], root: string }}
 */
function runUnderFakePi(root, otherPid, cmdLines) {
	const dir = mkdtempSync(join(tmpdir(), "pi-mailbox-self-"));
	const fakePi = join(dir, "pi");
	symlinkSync("/bin/bash", fakePi);
	const fixture = join(dir, "fixture.sh");
	writeFileSync(fixture, FIXTURE_SH);
	const cmds = join(dir, "cmds.sh");
	writeFileSync(cmds, `${cmdLines.join("\n")}\n`);
	const result = spawnSync(fakePi, [fixture, MAILBOX_SEND, root, String(otherPid), cmds], {
		env: { ...process.env, NODE_BIN: process.execPath, MAILBOX_FROM: "" },
		encoding: "utf8",
	});
	rmSync(dir, { recursive: true, force: true });
	assert.equal(result.error, undefined, `夹具起不来：${result.error}`);
	const parts = result.stdout.split("@@@rc=");
	// 结构：out0 + "@@@rc=" + "<rc0>\n" + out1 + "@@@rc=" + "<rc1>\n" + …
	const head = parts[0];
	const tails = parts.slice(1).map((p) => {
		const nl = p.indexOf("\n");
		return { rc: Number(p.slice(0, nl)), out: p.slice(nl + 1) };
	});
	const sections = tails.map((t, i) => ({ rc: t.rc, out: i === 0 ? head : tails[i - 1].out }));
	return { sections, root };
}

const inboxOf = (root, pid) => join(root, "inbox", String(pid));
const filesIn = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")) : []);

/** 跑一轮 fake-pi 夹具、收尾清临时根；`fn(root, other)` 里拿 `other` 的 pid。 */
function withRoot(fn) {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-self-root-"));
	const other = spawn("sleep", ["30"], { stdio: "ignore" });
	try {
		return fn(root, other.pid);
	} finally {
		other.kill();
		rmSync(root, { recursive: true, force: true });
	}
}

test("mailbox-send：--list 标出本会话（文本 ← 本会话 / JSON self:true）", () => {
	withRoot((root, other) => {
		const { sections } = runUnderFakePi(root, other, ["run --list", "run --list --json"]);
		const [text, jsonRun] = sections;
		assert.equal(text.rc, 0, text.out);
		const selfLine = text.out.split("\n").find((l) => l.includes("/repo/self"));
		const otherLine = text.out.split("\n").find((l) => l.includes("/repo/other"));
		assert.ok(selfLine, `名册里应有本会话那行：\n${text.out}`);
		assert.match(selfLine, /← 本会话/, "本会话那行必须带标记（否则调用方只能靠猜 pid）");
		assert.doesNotMatch(otherLine, /← 本会话/, "别人的行不许被标成本会话");

		const entries = JSON.parse(jsonRun.out);
		const byCwd = new Map(entries.map((e) => [e.cwd, e.self]));
		assert.equal(byCwd.get("/repo/self"), true, "--json 要给 self:true");
		assert.equal(byCwd.get("/repo/other"), false, "--json 别人的 self 是 false");
	});
});

test("mailbox-send：--pid 指向自己 ⇒ exit 3 且不写文件；--include-self 才放行", () => {
	withRoot((root, other) => {
		const { sections } = runUnderFakePi(root, other, [
			"run --pid $SELF 自投测试",
			"run --pid $SELF --include-self 自投测试",
			"run --list --json",
		]);
		const [refused, allowed, listing] = sections;
		assert.equal(refused.rc, 3, `自投必须 exit 3（前置不满足），实际 ${refused.rc}\n${refused.out}`);
		assert.match(refused.out, /就是本会话自己/, "拒绝理由要说明目标是本会话");
		assert.match(refused.out, /--include-self/, "要给出放行开关");
		const selfPid = JSON.parse(listing.out).find((e) => e.cwd === "/repo/self").pid;
		assert.equal(selfPid, Number(runUnderFakePiSelfPid(refused.out)), "名册里的 pid 就是拒绝信息里那个");

		assert.equal(allowed.rc, 0, allowed.out);
		assert.equal(filesIn(inboxOf(root, selfPid)).length, 1, "--include-self 才写进自己的收件箱");
	});
});

/** 从拒绝信息里取回本会话 pid（`pid 12345 就是本会话自己`）。 */
function runUnderFakePiSelfPid(stderrText) {
	const m = /pid (\d+) 就是本会话自己/.exec(stderrText);
	assert.ok(m, `拒绝信息里要带 pid：${stderrText}`);
	return m[1];
}

test("mailbox-send：--all 默认跳过自己只投别人；--include-self 全投；--pid 别人不受影响", () => {
	withRoot((root, other) => {
		const { sections } = runUnderFakePi(root, other, [
			"run --all 广播测试",
			"show",
			"run --all --include-self 广播测试",
			"show",
			"run --pid $other 定向测试",
			"show",
			"run --list --json",
		]);
		const [broadcast, afterBroadcast, all, afterAll, toOther, afterOther, listing] = sections;
		const selfPid = JSON.parse(listing.out).find((e) => e.cwd === "/repo/self").pid;
		const paths = (s) => s.out.split("\n").filter(Boolean);

		assert.equal(broadcast.rc, 0, broadcast.out);
		assert.deepEqual(
			paths(afterBroadcast).filter((p) => p.startsWith(`${selfPid}/`)),
			[],
			"--all 默认不许投给自己",
		);
		assert.equal(paths(afterBroadcast).filter((p) => p.startsWith(`${other}/`)).length, 1, "别人那一条要投到");
		assert.match(broadcast.out, new RegExp(`跳过本会话 pid ${selfPid}`), "跳过要留痕（不是静默少投）");

		assert.equal(all.rc, 0, all.out);
		assert.equal(paths(afterAll).filter((p) => p.startsWith(`${selfPid}/`)).length, 1, "--include-self 后自己那条也投");

		// 负控：目标不是自己时闸门不许误伤（--pid 别人必须照投）
		assert.equal(toOther.rc, 0, `--pid 别人不能被自投闸拦下：${toOther.out}`);
		assert.equal(paths(afterOther).filter((p) => p.startsWith(`${other}/`)).length, 3, "定向那条也要落盘（广播 2 条 + 定向 1 条）");
	});
});

test("mailbox-send：只命中自己且不给 --include-self ⇒ exit 3，提示「只命中本会话自己」", () => {
	withRoot((root, other) => {
		const { sections } = runUnderFakePi(root, other, ["run -C /repo/self 只命中自己", "run --list --json"]);
		const [result, listing] = sections;
		assert.equal(result.rc, 3, `实际 ${result.rc}\n${result.out}`);
		assert.match(result.out, /只命中本会话自己/, "空投递的理由要具体（不是笼统的「没有匹配会话」）");
		const selfPid = JSON.parse(listing.out).find((e) => e.cwd === "/repo/self").pid;
		assert.deepEqual(filesIn(inboxOf(root, selfPid)), []);
	});
});

test("mailbox-send：只命中自己且带 --session-id --queue-if-offline ⇒ 落 pending 而不是 exit 3（自动化写方防丢件）", () => {
	withRoot((root, other) => {
		const { sections } = runUnderFakePi(root, other, [
			"run --session-id self-session --queue-if-offline --id self-q-1 离线排队自投",
			"showPending",
		]);
		const [result, pending] = sections;
		assert.equal(result.rc, 0, `实际 ${result.rc}\n${result.out}`);
		assert.match(result.out, /queued id=self-q-1 session=self-session/);
		assert.deepEqual(pending.out.split("\n").filter(Boolean), ["self-session/self-q-1.json"]);
	});
});
