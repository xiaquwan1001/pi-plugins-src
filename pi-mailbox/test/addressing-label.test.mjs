// 信箱可寻址身份（契约 §1/§2/§4，2026-12-11 L1）：`label` 选人 + `-C` 降级为范围 + 写方盖实例指纹。
//
// 事故（2026-12-11，`~/.pi/agent/mailbox/logs/delivered.log:401`）：上一会话跑
// `mailbox-send -C /home/xuqianhui/pi-plugins "两条低风险通报"`，名册里同 cwd 有 {自己, 2.5 分钟前刚起的
// 新会话}。旧歧义门算的是「跳过自己之后剩几个」⇒ 剩 1 个 ⇒ 门不触发 ⇒ 通报投给了那个无关会话。
//
// 本文件钉住的口径：
//   1. **阴性控制 a（T1/T2）**：{自己, 新会话} 同 cwd + `-C` ⇒ exit 3、0 个 inbox 文件（判据是自投过滤
//      **之前**的命中数，「剩 1 个」永远不作为投递依据）；
//   2. `--to` / `--to-role` / `--session-id` 三条身份选择器（互斥；`-C` 是可叠加的范围）；
//   3. 身份选择器命中 0 或 >1 ⇒ exit 3，一条不投；显式 `--all` 才是广播；
//   4. 写方默认 `--pin` 盖 `toPid` / `toSessionId` / `toLabel`；`--no-pin` 退回旧写方形；
//   5. presence 的 `labels` 来源（`PI_MAILBOX_LABELS` 覆盖 `<cwd>/.pi/mailbox-target`）与 `procStart`。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const MAILBOX_SEND = fileURLToPath(new URL("../bin/mailbox-send", import.meta.url));
const ISO_UTC_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

/** 名册夹具：心跳 = 现在（不被 `--stale` 当僵尸），其余字段按用例给。 */
function presence(root, pid, { cwd, sessionId, labels, boot = false, startedAt, mode = "tui" } = {}) {
	mkdirSync(join(root, "presence"), { recursive: true });
	const entry = { pid, cwd, heartbeatAt: new Date().toISOString(), boot, mode };
	if (sessionId != null) entry.sessionId = sessionId;
	if (labels) entry.labels = labels;
	if (startedAt) entry.startedAt = startedAt;
	writeFileSync(join(root, "presence", `${pid}.json`), JSON.stringify(entry));
}

/** 真活着的进程（名册里的 pid 必须 `kill(pid,0)` 判活，否则 `aliveEntries()` 会当残留删掉）。 */
function alive() {
	return spawn("sleep", ["60"], { stdio: "ignore" });
}

function inboxFiles(root, pid) {
	const dir = join(root, "inbox", String(pid));
	return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

/** 读一份投递件（断言「恰好一份」再读，避免悄悄读错文件）。 */
function payloadOf(root, pid) {
	const files = inboxFiles(root, pid);
	assert.equal(files.length, 1, `inbox/${pid} 应恰好一份，实际 ${files.length}`);
	return JSON.parse(readFileSync(join(root, "inbox", String(pid), files[0]), "utf8"));
}

function runSend(root, args) {
	const res = spawnSync(process.execPath, [MAILBOX_SEND, ...args], {
		env: { ...process.env, PI_MAILBOX_DIR: root, PI_MAILBOX_LABELS: "", MAILBOX_FROM: "" },
		encoding: "utf8",
	});
	return { rc: res.status, out: `${res.stdout}${res.stderr}` };
}

// ── 夹具：在「上位进程 comm == pi」的 bash 里跑 mailbox-send ────────────────────────────────
// 真机上那份就是 `pi` 进程；内核的 comm 取 exec 文件名的 basename，所以把 bash 软链成 `pi` 就能在本机
// 造出「我的祖先是 pi」这条进程链（`owningPiPid()` 的判据）。名册里「自己」那行必须由这个 shell 写
// （只有它知道 `$$`）。
const FIXTURE_SH = `
set -u
MB="$1"; root="$2"; cmds="$3"
SELF=$$
echo "@@@self=$SELF"
mkdir -p "$root/presence"
printf '{"pid":%s,"cwd":"%s","heartbeatAt":"%s","boot":%s,"sessionId":"%s","startedAt":"%s","mode":"%s","labels":%s}\\n' \\
  "$$" "$SELF_CWD" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$SELF_BOOT" "$SELF_SESSION_ID" "$SELF_STARTED" "$SELF_MODE" "$SELF_LABELS" \\
  > "$root/presence/$$.json"
run() { PI_MAILBOX_DIR="$root" "$NODE_BIN" "$MB" "$@" 2>&1; echo "@@@rc=$?"; }
. "$cmds"
`;

/**
 * 跑一组命令：每次 spawn 都是新的 `$$`，所以「自己」的 pid 只能在这个夹具里取（同 `test/self-send.test.mjs`）。
 * @returns {{ sections: {rc: number, out: string}[], selfPid: number }}
 */
function runAsFakePi(root, self, commands) {
	const dir = mkdtempSync(join(tmpdir(), "pi-mailbox-addr-"));
	const fakePi = join(dir, "pi");
	symlinkSync("/bin/bash", fakePi);
	const fixture = join(dir, "fixture.sh");
	writeFileSync(fixture, FIXTURE_SH);
	const cmds = join(dir, "cmds.sh");
	writeFileSync(cmds, `${commands.join("\n")}\n`);
	const result = spawnSync(fakePi, [fixture, MAILBOX_SEND, root, cmds], {
		env: {
			...process.env,
			NODE_BIN: process.execPath,
			MAILBOX_FROM: "",
			PI_MAILBOX_LABELS: "",
			SELF_CWD: self.cwd,
			SELF_SESSION_ID: self.sessionId ?? "",
			SELF_STARTED: self.startedAt ?? new Date().toISOString(),
			SELF_MODE: self.mode ?? "tui",
			SELF_BOOT: self.boot ? "true" : "false",
			SELF_LABELS: JSON.stringify(self.labels ?? []),
		},
		encoding: "utf8",
	});
	rmSync(dir, { recursive: true, force: true });
	assert.equal(result.error, undefined, `夹具起不来：${result.error}`);
	const selfPid = Number(/@@@self=(\d+)/.exec(result.stdout)?.[1]);
	assert.ok(selfPid > 0, `夹具没吐出本会话 pid：\n${result.stdout}\n${result.stderr}`);
	const parts = result.stdout.split("@@@rc=");
	const head = parts[0].slice(parts[0].indexOf("\n") + 1); // 去掉 @@@self= 那行
	const tails = parts.slice(1).map((p) => {
		const nl = p.indexOf("\n");
		return { rc: Number(p.slice(0, nl)), out: p.slice(nl + 1) };
	});
	const sections = tails.map((t, i) => ({ rc: t.rc, out: i === 0 ? head : tails[i - 1].out }));
	return { sections, selfPid };
}

/** 跑一轮夹具 + 收尾清理临时根；`fn(root, cwd, others)` 里拿活着的「别人」。 */
function withRoot(fn) {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-addr-root-"));
	const cwd = join(root, "repo");
	mkdirSync(cwd, { recursive: true });
	const spawned = [];
	const spawnAlive = () => {
		const child = alive();
		spawned.push(child);
		return child.pid;
	};
	try {
		return fn(root, cwd, spawnAlive);
	} finally {
		for (const child of spawned) child.kill();
		rmSync(root, { recursive: true, force: true });
	}
}

test("T1 阴性控制 a（事故形态）：{自己, 新会话} 同 cwd + -C ⇒ exit 3、两个收件箱都为空", () => {
	withRoot((root, cwd, spawnAlive) => {
		const newer = spawnAlive();
		const startedAt = new Date(Date.now() + 1000).toISOString(); // 「2.5 分钟前才起」＝比发件晚
		presence(root, newer, { cwd, sessionId: "sid-new", startedAt, mode: "rpc" });
		const { sections, selfPid } = runAsFakePi(root, { cwd, sessionId: "sid-self", startedAt: new Date(Date.now() - 600_000).toISOString() }, [
			`run -C ${cwd} 两条低风险通报`,
		]);
		const [send] = sections;
		assert.equal(send.rc, 3, `必须 exit 3（实际 ${send.rc}）：\n${send.out}`);
		assert.match(send.out, /\[ambiguous\]/, "歧义拒绝要有统一前缀（退出码仍 3）");
		assert.ok(send.out.includes(String(selfPid)), "候选里要列本会话自己（判据是过滤之前的计数）");
		assert.ok(send.out.includes(String(newer)), "候选里要列那个新会话");
		assert.match(send.out, /--session-id/, "下一步要给出可执行的选项");
		assert.deepEqual(inboxFiles(root, selfPid), [], "拒绝时一条都不许投（自己那箱）");
		assert.deepEqual(inboxFiles(root, newer), [], "阴性控制：新会话绝不能收到这条通报");
	});
});

test("T2 阴性控制 a 的变体：新会话心跳/启动时间更新（跳过自己后只剩 1 个）⇒ 仍 exit 3", () => {
	withRoot((root, cwd, spawnAlive) => {
		const newer = spawnAlive();
		// 心跳就是现在（`aliveEntries()` 只留最新那份），startedAt 更晚：旧逻辑「过滤后剩 1 个」正好命中。
		presence(root, newer, { cwd, sessionId: "sid-new", startedAt: new Date(Date.now() + 5000).toISOString() });
		const { sections, selfPid } = runAsFakePi(root, { cwd, sessionId: "sid-self" }, [`run -C ${cwd} 通报`]);
		const [send] = sections;
		assert.equal(send.rc, 3, `「剩 1 个」不得作为投递依据（实际 ${send.rc}）：\n${send.out}`);
		assert.match(send.out, /命中 2 个会话/, "要说明命中数（含自己 2 个）");
		assert.deepEqual(inboxFiles(root, newer), []);
		assert.deepEqual(inboxFiles(root, selfPid), []);
	});
});

test("T3 显式 --all 才广播：-C <dir> --all ⇒ 新会话 1 份、自己 0 份", () => {
	withRoot((root, cwd, spawnAlive) => {
		const newer = spawnAlive();
		presence(root, newer, { cwd, sessionId: "sid-new" });
		const { sections, selfPid } = runAsFakePi(root, { cwd, sessionId: "sid-self" }, [`run -C ${cwd} --all 广播`]);
		const [send] = sections;
		assert.equal(send.rc, 0, send.out);
		assert.equal(inboxFiles(root, newer).length, 1, "广播意图明确时每个匹配会话各一份");
		assert.deepEqual(inboxFiles(root, selfPid), [], "广播面默认仍跳过自己（语义不变）");
	});
});

test("T4 --to lane:L1 唯一命中 ⇒ 投递并盖 toPid/toSessionId/toLabel", () => {
	withRoot((root, cwd, spawnAlive) => {
		const target = spawnAlive();
		presence(root, target, { cwd, sessionId: "sid-target", labels: ["lane:L1", "repo:pi-plugins"] });
		const send = runSend(root, ["--to", "lane:L1", "只给 L1"]);
		assert.equal(send.rc, 0, send.out);
		const payload = payloadOf(root, target);
		assert.equal(payload.toPid, target);
		assert.equal(payload.toSessionId, "sid-target", "实例钉 = 发件时刻名册里的 sessionId");
		assert.equal(payload.toLabel, "lane:l1", "toLabel 记实际命中的那个标签（规范化为小写）");
		assert.equal(payload.text, "只给 L1");
	});
});

test("T5 --to 命中 0 个 ⇒ exit 3，列出现有 labels 并提示 --list --json，一条不投", () => {
	withRoot((root, cwd, spawnAlive) => {
		const other = spawnAlive();
		presence(root, other, { cwd, sessionId: "sid-other", labels: ["lane:L2"] });
		const send = runSend(root, ["--to", "lane:L9", "没人收"]);
		assert.equal(send.rc, 3, send.out);
		assert.match(send.out, /没有命中任何在线会话/);
		assert.match(send.out, /lane:l2/, "要列出现有 labels（一眼看出是没设还是打错）");
		assert.match(send.out, /--list --json/, "给出查名册的命令");
		assert.deepEqual(inboxFiles(root, other), []);
	});
});

test("T6 --to 命中两个同标签会话 ⇒ exit 3 列两个 pid，一条不投", () => {
	withRoot((root, cwd, spawnAlive) => {
		const a = spawnAlive();
		const b = spawnAlive();
		presence(root, a, { cwd, sessionId: "sid-a", labels: ["role:reviewer"] });
		presence(root, b, { cwd, sessionId: "sid-b", labels: ["role:reviewer"] });
		const send = runSend(root, ["--to-role", "reviewer", "给 reviewer"]);
		assert.equal(send.rc, 3, send.out);
		assert.match(send.out, /\[ambiguous\]/);
		for (const pid of [a, b]) assert.ok(send.out.includes(String(pid)), `候选要列 pid ${pid}`);
		assert.deepEqual(inboxFiles(root, a), []);
		assert.deepEqual(inboxFiles(root, b), []);
	});
});

test("T7 两个身份选择器同时给（--pid + --session-id）⇒ exit 2 用法错，不投", () => {
	withRoot((root, cwd, spawnAlive) => {
		const target = spawnAlive();
		presence(root, target, { cwd, sessionId: "sid-x" });
		const send = runSend(root, ["--pid", String(target), "--session-id", "sid-x", "两条命令指一个人"]);
		assert.equal(send.rc, 2, `隐式「窄者胜」会被当成 bug（实际 ${send.rc}）：\n${send.out}`);
		assert.match(send.out, /身份选择器只能给一个/);
		assert.deepEqual(inboxFiles(root, target), []);
	});
});

test("T8 --session-id：存在的实例 ⇒ 投且钉对；不存在的 ⇒ exit 3", () => {
	withRoot((root, cwd, spawnAlive) => {
		const target = spawnAlive();
		presence(root, target, { cwd, sessionId: "sid-present" });
		const ok = runSend(root, ["--session-id", "sid-present", "钉住实例"]);
		assert.equal(ok.rc, 0, ok.out);
		assert.equal(payloadOf(root, target).toSessionId, "sid-present");
		const missing = runSend(root, ["--session-id", "sid-absent", "没人"]);
		assert.equal(missing.rc, 3, missing.out);
		assert.match(missing.out, /没有命中任何在线会话/);
		assert.equal(inboxFiles(root, target).length, 1, "命中 0 时不许顺手投给别的会话");
	});
});

test("T9 boot 会话：--pid 点名照投；广播面默认跳过，--include-boot 才投", () => {
	withRoot((root, cwd, spawnAlive) => {
		const boot = spawnAlive();
		const normal = spawnAlive();
		presence(root, boot, { cwd, sessionId: "sid-boot", boot: true, mode: "rpc", labels: ["boot:hub-boot"] });
		presence(root, normal, { cwd, sessionId: "sid-normal" });
		const byPid = runSend(root, ["--pid", String(boot), "点名给 boot"]);
		assert.equal(byPid.rc, 0, byPid.out);
		assert.equal(inboxFiles(root, boot).length, 1, "显式单目标 = 有意，绕开 boot 过滤");
		const broadcast = runSend(root, ["--all", "广播"]);
		assert.equal(broadcast.rc, 0, broadcast.out);
		assert.equal(inboxFiles(root, boot).length, 1, "广播面默认跳过 boot-*（它们有自己的 tmux 通道）");
		assert.equal(inboxFiles(root, normal).length, 1);
		const withBoot = runSend(root, ["--all", "--include-boot", "连 boot 一起"]);
		assert.equal(withBoot.rc, 0, withBoot.out);
		assert.equal(inboxFiles(root, boot).length, 2, "--include-boot 才投给托管会话");
		assert.equal(inboxFiles(root, normal).length, 2);
	});
});

test("T10 --no-pin ⇒ 旧写方形（不写 toPid/toSessionId/toLabel）", () => {
	withRoot((root, cwd, spawnAlive) => {
		const target = spawnAlive();
		presence(root, target, { cwd, sessionId: "sid-target", labels: ["lane:L1"] });
		const send = runSend(root, ["--no-pin", "--to", "lane:L1", "旧写方形"]);
		assert.equal(send.rc, 0, send.out);
		const payload = payloadOf(root, target);
		assert.equal("toPid" in payload, false);
		assert.equal("toSessionId" in payload, false);
		assert.equal("toLabel" in payload, false);
		assert.deepEqual(Object.keys(payload).sort(), ["from", "text", "ts"], "只剩基础三字段（读方 fail-open 照投）");
	});
});

test("T11 旧 presence（无 sessionId/labels）+ --all ⇒ 基础字段逐字不变，pin 只补 toPid", () => {
	withRoot((root, cwd, spawnAlive) => {
		const legacy = spawnAlive();
		presence(root, legacy, { cwd }); // 没有 sessionId / labels（滚动升级期的活进程）
		const send = runSend(root, ["--all", "老名册也能收"]);
		assert.equal(send.rc, 0, send.out);
		const payload = payloadOf(root, legacy);
		assert.equal(payload.text, "老名册也能收");
		assert.equal(payload.from, "mailbox-send");
		assert.match(String(payload.ts), ISO_UTC_MS, "ts 口径不变");
		assert.equal(payload.toPid, legacy);
		assert.equal("toSessionId" in payload, false, "名册没有 sessionId 就钉不了实例（不许瞎编）");
		assert.equal("toLabel" in payload, false);
	});
});

test("T12 -C <没有会话的目录> ⇒ exit 3（「没有匹配会话」路径不被新逻辑破坏）", () => {
	withRoot((root, cwd, spawnAlive) => {
		const elsewhere = mkdtempSync(join(tmpdir(), "pi-mailbox-empty-"));
		const other = spawnAlive();
		presence(root, other, { cwd, sessionId: "sid-other" });
		try {
			const send = runSend(root, ["-C", elsewhere, "空目录"]);
			assert.equal(send.rc, 3, send.out);
			assert.match(send.out, /没有匹配的在线会话/);
			assert.deepEqual(inboxFiles(root, other), []);
		} finally {
			rmSync(elsewhere, { recursive: true, force: true });
		}
	});
});

test("T13 --to 的值解析出 0 个标签（`,` / ` , `）⇒ exit 2 用法错，绝不静默退化成全广播", () => {
	withRoot((root, cwd, spawnAlive) => {
		const a = spawnAlive();
		const b = spawnAlive();
		presence(root, a, { cwd, sessionId: "sid-a", labels: ["lane:L1"] });
		presence(root, b, { cwd, sessionId: "sid-b", labels: ["lane:L2"] });
		for (const value of [",", " , "]) {
			const send = runSend(root, ["--to", value, "本该报错"]);
			// 旧病：`to=[]` + `all=false` 被当成「没给身份选择器」⇒ 2 个活会话各落 1 件（猜错就污染别人上下文）。
			assert.equal(send.rc, 2, `--to ${JSON.stringify(value)} 必须 exit 2（实际 ${send.rc}）：\n${send.out}`);
			assert.match(send.out, /没有非空标签/, "报错要说清是值里没有标签");
		}
		assert.deepEqual(inboxFiles(root, a), [], "两个活会话都不许收到（不是广播）");
		assert.deepEqual(inboxFiles(root, b), []);
	});
});

test("T14 --to-role 空值 ⇒ exit 2 用法错（同一个坑的糖入口），不投", () => {
	withRoot((root, cwd, spawnAlive) => {
		const a = spawnAlive();
		presence(root, a, { cwd, sessionId: "sid-a", labels: ["role:reviewer"] });
		const send = runSend(root, ["--to-role", "", "本该报错"]);
		assert.equal(send.rc, 2, send.out);
		assert.match(send.out, /--to-role 需要角色名/);
		assert.deepEqual(inboxFiles(root, a), []);
	});
});

test("T15 显式 --all 与 --to 并给：两序同义（广播面 = 所有满足 --to 的会话），都不许 rc 3", () => {
	withRoot((root, cwd, spawnAlive) => {
		const a = spawnAlive();
		const b = spawnAlive();
		presence(root, a, { cwd, sessionId: "sid-a", labels: ["role:reviewer"] });
		presence(root, b, { cwd, sessionId: "sid-b", labels: ["role:reviewer"] });
		const first = runSend(root, ["--all", "--to", "role:reviewer", "广播优先"]);
		assert.equal(first.rc, 0, `--all 先给不得被 --to 覆写成窄投（实际 ${first.rc}）：\n${first.out}`);
		assert.doesNotMatch(first.out, /\[ambiguous\]/, "显式 --all 就不该走歧义门");
		assert.equal(inboxFiles(root, a).length, 1);
		assert.equal(inboxFiles(root, b).length, 1, "广播面是**全部**满足 --to 的会话");
		const second = runSend(root, ["--to", "role:reviewer", "--all", "广播优先"]);
		assert.equal(second.rc, 0, second.out);
		assert.equal(inboxFiles(root, a).length, 2, "换序同义（各再投一份）");
		assert.equal(inboxFiles(root, b).length, 2);
	});
});

// ── 写方：presence.labels 来源 + procStart（契约 §1）──────────────────────────────────────
/** 装一份全新模块实例（`state` 是模块级的）+ 假宿主，名册落到临时根。 */
async function bootWriter({ cwd, labelsEnv }) {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-labels-"));
	const prevRoot = process.env.PI_MAILBOX_DIR;
	const prevLabels = process.env.PI_MAILBOX_LABELS;
	process.env.PI_MAILBOX_DIR = root;
	if (labelsEnv === undefined) delete process.env.PI_MAILBOX_LABELS;
	else process.env.PI_MAILBOX_LABELS = labelsEnv;
	const mod = await import(`../index.ts?t=${Math.random()}`);
	const handlers = {};
	mod.default({
		on: (event, cb) => ((handlers[event] = cb), undefined),
		getSessionName: () => null,
		sendUserMessage: () => undefined,
		registerCommand: () => undefined,
	});
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd,
		sessionManager: { getSessionId: () => "sid-labels", getSessionFile: () => null, getCwd: () => cwd },
		isIdle: () => true,
		ui: { notify: () => undefined },
	};
	await handlers.session_start({ reason: "startup" }, ctx);
	const presenceFile = join(root, "presence", `${process.pid}.json`);
	const read = () => JSON.parse(readFileSync(presenceFile, "utf8"));
	/** 再跑一次 `session_start`（= 再写一次名册；心跳每 15s 走的就是 `writePresence()` 这条路）。 */
	const start = () => handlers.session_start({ reason: "reload" }, ctx);
	const close = () => {
		handlers.session_shutdown?.({ reason: "test-close" });
		if (prevRoot === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prevRoot;
		if (prevLabels === undefined) delete process.env.PI_MAILBOX_LABELS;
		else process.env.PI_MAILBOX_LABELS = prevLabels;
		rmSync(root, { recursive: true, force: true });
	};
	return { root, read, start, close };
}

test("L1 写方：PI_MAILBOX_LABELS 规范化（小写、去重）并整体覆盖项目标签文件；procStart 写时现取", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-mailbox-labels-cwd-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "mailbox-target"), "repo:from-file\n");
	const writer = await bootWriter({ cwd, labelsEnv: " Lane:L1 , repo:PI-Plugins, lane:L1 " });
	try {
		const presence = writer.read();
		assert.deepEqual(presence.labels, ["lane:l1", "repo:pi-plugins"], "给了 env 就只看 env（不合并文件）+ 规范化小写 + 去重");
		assert.equal(presence.labelSource, "env");
		assert.equal(typeof presence.procStart, "string", "procStart 与 pi-plugin-kit.procStart() 同口径（Linux 上必有）");
	} finally {
		writer.close();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("L2 写方：<cwd>/.pi/mailbox-target 一行一条（# 注释/空行忽略），非法条目逐条丢弃并记 error.log，超过 4 条截断", async () => {
	const prevCap = process.env.PI_MAILBOX_LABELS_MAX;
	process.env.PI_MAILBOX_LABELS_MAX = "4";
	const cwd = mkdtempSync(join(tmpdir(), "pi-mailbox-labels-cwd-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "mailbox-target"),
		["# 项目默认标签", "", "repo:pi-plugins", "lane:L1", "not a label", "role:reviewer", "boot:hub-boot", "lane:L2"].join("\n"),
	);
	const writer = await bootWriter({ cwd, labelsEnv: undefined });
	try {
		const presence = writer.read();
		assert.deepEqual(presence.labels, ["repo:pi-plugins", "lane:l1", "role:reviewer", "boot:hub-boot"], "最多 4 条，多的截断");
		assert.equal(presence.labelSource, "file");
		const errors = readFileSync(join(writer.root, "logs", "error.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		const labelErrors = errors.filter((line) => line.where === "labels");
		assert.equal(labelErrors.length, 1, "非法条目要留痕（一条汇总行，不是每 15s 刷一次）");
		assert.deepEqual(labelErrors[0].dropped, ["not a label", "lane:l2"], "非法的那条 + 截断掉的那条都记进 dropped");
		assert.equal(labelErrors[0].source, "file");
	} finally {
		writer.close();
		if (prevCap === undefined) delete process.env.PI_MAILBOX_LABELS_MAX;
		else process.env.PI_MAILBOX_LABELS_MAX = prevCap;
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("L3 写方：标签总长 64/65 边界与文档一致（ns 16 + `:` + value 47 接受、value 48 拒绝）", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-mailbox-labels-cwd-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	const okLabel = `${"a".repeat(16)}:${"b".repeat(47)}`; // 16 + 1 + 47 = 64
	const tooLong = `${"a".repeat(16)}:${"b".repeat(48)}`; // 65：文档说超限，必须拒绝
	assert.equal(okLabel.length, 64);
	assert.equal(tooLong.length, 65);
	writeFileSync(join(cwd, ".pi", "mailbox-target"), `${okLabel}\n${tooLong}\n`);
	const writer = await bootWriter({ cwd, labelsEnv: undefined });
	try {
		assert.deepEqual(writer.read().labels, [okLabel], "恰好 64 接受；65 必须丢弃（不是 65 也收）");
		const errors = readFileSync(join(writer.root, "logs", "error.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		const labelErrors = errors.filter((line) => line.where === "labels");
		assert.equal(labelErrors.length, 1);
		assert.deepEqual(labelErrors[0].dropped, [tooLong], "被拒的那条要能对账");
	} finally {
		writer.close();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("L4 写方：<cwd>/.pi/mailbox-target 超 64KiB 只读上限内内容（半行切掉）、记一次 error.log、不抛", async () => {
	const prevCap = process.env.PI_MAILBOX_LABELS_FILE_MAX_BYTES;
	process.env.PI_MAILBOX_LABELS_FILE_MAX_BYTES = String(64 * 1024);
	const cwd = mkdtempSync(join(tmpdir(), "pi-mailbox-labels-cwd-"));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	const labelsFile = join(cwd, ".pi", "mailbox-target");
	// 前 64KiB = 一条合法标签 + 一个被截断成半行的超长 value：半行必须整条丢掉，而不是变成一条恒定的
	// `dropped` 噪声（否则每 15s 心跳都会重新解析这个未设上限的大文件）。
	writeFileSync(labelsFile, `repo:pi-plugins\nlane:${"z".repeat(70 * 1024)}\n`);
	const writer = await bootWriter({ cwd, labelsEnv: undefined });
	try {
		assert.ok(fs.statSync(labelsFile).size > 64 * 1024, "夹具确实是超限文件");
		assert.deepEqual(writer.read().labels, ["repo:pi-plugins"], "只解析上限内的整行；半行不当作标签");
		const labelErrors = () =>
			readFileSync(join(writer.root, "logs", "error.log"), "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line))
				.filter((line) => line.where === "labels");
		assert.equal(labelErrors().length, 1, "超限截断要留痕一次");
		assert.equal(labelErrors()[0].truncated, true, "日志能看出是「文件超限」而不是「标签写错」");
		assert.deepEqual(labelErrors()[0].dropped, [], "截断处的半行不算 dropped");
		await writer.start(); // 再跑一次心跳路径（= writePresence）：同样的截断不得再刷一行
		assert.equal(labelErrors().length, 1, "同一份超限文件只记一次（心跳每 15s 不许刷日志）");
		assert.deepEqual(writer.read().labels, ["repo:pi-plugins"], "重复解析不抛、结果稳定");
	} finally {
		writer.close();
		if (prevCap === undefined) delete process.env.PI_MAILBOX_LABELS_FILE_MAX_BYTES;
		else process.env.PI_MAILBOX_LABELS_FILE_MAX_BYTES = prevCap;
		rmSync(cwd, { recursive: true, force: true });
	}
});
