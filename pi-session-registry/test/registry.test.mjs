// pi-session-registry 库面（src/registry.mjs）判据：路径/名册/TTL/labels/原子写/GC/同项目 peer 判据。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	canonPath,
	collectPresenceGarbage,
	DEAD_PRESENCE_AGE_MS,
	DEFAULT_HEARTBEAT_MS,
	DEFAULT_STALE_MS,
	isDescendantProcess,
	isSubagentRunSessionFile,
	listLivePresence,
	listPresence,
	peerSessionPresence,
	peersInCwd,
	pickReusablePeer,
	pidAlive,
	PRESENCE_CONTRACT_VERSION,
	PRESENCE_GC_INTERVAL_MS,
	PRESENCE_REQUIRED,
	presenceDir,
	readPresence,
	readProcStart,
	REGISTRY_API_VERSION,
	registryRoot,
	resolveLabels,
	writePresenceFile,
} from "../src/registry.mjs";

/** 找一个当前肯定不存在的 pid（保证 listLivePresence / GC 的「死 pid」样本确定）。 */
function findDeadPid() {
	for (let pid = 3_999_999; pid > 3_000_000; pid -= 1) {
		if (!pidAlive(pid)) return pid;
	}
	throw new Error("找不到死 pid 样本");
}

test("常量与接口版本按锁定值导出", () => {
	assert.equal(REGISTRY_API_VERSION, 1);
	assert.equal(PRESENCE_CONTRACT_VERSION, 2);
	assert.equal(DEFAULT_HEARTBEAT_MS, 15000);
	assert.equal(DEFAULT_STALE_MS, 90000);
	assert.equal(DEAD_PRESENCE_AGE_MS, 300000);
	assert.equal(PRESENCE_GC_INTERVAL_MS, 60000);
	assert.deepEqual(PRESENCE_REQUIRED, ["pid", "cwd", "heartbeatAt"]);
});

test("registryRoot 优先级与 mailboxRoot 完全同式：PI_MAILBOX_DIR > 旧名 > 默认根；空白按未设；~ 展开", () => {
	assert.equal(registryRoot({ PI_MAILBOX_DIR: "/tmp/mbx-main" }), "/tmp/mbx-main");
	assert.equal(registryRoot({ PI_AUTO_MAILBOX_DIR: "/tmp/mbx-auto" }), "/tmp/mbx-auto");
	assert.equal(registryRoot({ PI_WECHAT_MAILBOX: "/tmp/mbx-wechat" }), "/tmp/mbx-wechat");
	assert.equal(
		registryRoot({ PI_MAILBOX_DIR: "/tmp/mbx-1", PI_AUTO_MAILBOX_DIR: "/tmp/mbx-2", PI_WECHAT_MAILBOX: "/tmp/mbx-3" }),
		"/tmp/mbx-1",
	);
	assert.equal(registryRoot({ PI_MAILBOX_DIR: "   ", PI_AUTO_MAILBOX_DIR: "/tmp/mbx-blank" }), "/tmp/mbx-blank", "空白按未设");
	assert.equal(registryRoot({ PI_MAILBOX_DIR: "~/mbox" }), path.join(os.homedir(), "mbox"), "~ 前缀展开");
	assert.equal(registryRoot({}), path.join(os.homedir(), ".pi", "agent", "mailbox"), "默认根");
	assert.equal(presenceDir("/tmp/r"), "/tmp/r/presence");
});

test("pidAlive：活 pid 为真、非法/死 pid 为假；EPERM 算活", () => {
	assert.equal(pidAlive(process.pid), true);
	assert.equal(pidAlive(-1), false);
	assert.equal(pidAlive(0), false);
	assert.equal(pidAlive(1.5), false);
	assert.equal(pidAlive(findDeadPid()), false);
	const original = process.kill;
	try {
		process.kill = () => {
			const err = new Error("operation not permitted");
			err.code = "EPERM";
			throw err;
		};
		assert.equal(pidAlive(12345), true, "EPERM = 进程存在但无权限，必须算活");
	} finally {
		process.kill = original;
	}
});

test("readProcStart：Linux 上读到数字串；非法 pid / 读不到返回 undefined", () => {
	const actual = readProcStart(process.pid);
	if (existsSync(`/proc/${process.pid}/stat`)) assert.match(String(actual), /^\d+$/);
	assert.equal(readProcStart(-1), undefined);
	assert.equal(readProcStart(1.5), undefined);
});

test("writePresenceFile 原子写：返回路径正确、JSON 可解析、不留 tmp、mode 0644", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-registry-write-"));
	try {
		const payload = {
			pid: 4242,
			contractVersion: PRESENCE_CONTRACT_VERSION,
			cwd: "/tmp/project",
			heartbeatAt: new Date().toISOString(),
			labels: ["lane:l1"],
		};
		const file = writePresenceFile(4242, payload, root);
		assert.equal(file, path.join(root, "presence", "4242.json"));
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), payload);
		assert.deepEqual(fs.readdirSync(path.join(root, "presence")), ["4242.json"], "不得残留 .tmp.*");
		assert.equal(fs.statSync(file).mode & 0o777, 0o644);
		assert.deepEqual(readPresence(4242, root), payload);
		assert.equal(readPresence(9999, root), null, "缺失的 pid 返回 null（fail-open）");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("readPresence：半截 JSON 返回 null（坏件 fail-open）", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-registry-read-"));
	try {
		mkdirSync(presenceDir(root), { recursive: true });
		writeFileSync(path.join(presenceDir(root), "555.json"), '{"pid":555,"cwd":"/x"');
		assert.equal(readPresence(555, root), null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("listPresence：pid+cwd 齐、心跳未过期；缺 heartbeatAt 不算过期；坏件/非 json 静默跳过", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-registry-list-"));
	try {
		const now = Date.now();
		const write = (name, value) => writeFileSync(path.join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
		write("201.json", { pid: 201, cwd: "/p/a", heartbeatAt: new Date(now - 1_000).toISOString() });
		write("202.json", { pid: 202, cwd: "/p/b", heartbeatAt: new Date(now - 10 * 60_000).toISOString() }); // 过期
		write("203.json", { pid: 203, cwd: "/p/c" }); // 没心跳：ts=0 不算过期
		write("204.json", { cwd: "/p/d" }); // 缺 pid
		write("205.json", "{坏"); // 半截 JSON
		write("notes.txt", "ignored");
		const pids = listPresence(dir).map((entry) => entry.pid).sort((a, b) => a - b);
		assert.deepEqual(pids, [201, 203]);
		assert.deepEqual(listPresence(path.join(dir, "nope")), [], "目录读不了 ⇒ 空数组（fail-open）");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("listPresence：staleMs 可调（不吃死 90s）", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-registry-list2-"));
	try {
		writeFileSync(
			path.join(dir, "301.json"),
			JSON.stringify({ pid: 301, cwd: "/p", heartbeatAt: new Date(Date.now() - 120_000).toISOString() }),
		);
		assert.deepEqual(listPresence(dir).map((e) => e.pid), [], "默认 90s：120s 前的心跳算过期");
		assert.deepEqual(listPresence(dir, { staleMs: 600_000 }).map((e) => e.pid), [301], "放宽到 10min 就能看到");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("listLivePresence：活 pid + 心跳未过期 + 有 procStart 时与现读比对不符即剔除；半截 JSON/死 pid 跳过", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-registry-live-"));
	try {
		const dir = presenceDir(root);
		mkdirSync(dir, { recursive: true });
		const now = Date.now();
		const recent = new Date(now).toISOString();
		const old = new Date(now - 10 * 60_000).toISOString();
		const dead = findDeadPid();
		const actual = readProcStart(process.pid);
		const write = (name, payload) => writeFileSync(path.join(dir, name), JSON.stringify(payload));

		write("good.json", { pid: process.pid, cwd: "/p/good", heartbeatAt: recent, tag: "good", ...(actual ? { procStart: actual } : {}) });
		write("expired.json", { pid: process.pid, cwd: "/p/old", heartbeatAt: old, tag: "expired" });
		write("dead.json", { pid: dead, cwd: "/p/dead", heartbeatAt: recent, tag: "dead" });
		write("nocwd.json", { pid: process.pid, heartbeatAt: recent, tag: "nocwd" });
		writeFileSync(path.join(dir, "half.json"), '{"pid":' + process.pid + ',"cwd":"/p/half"');
		if (actual !== undefined) {
			write("mismatch.json", { pid: process.pid, cwd: "/p/mismatch", heartbeatAt: recent, procStart: `${actual}9`, tag: "mismatch" });
		}

		const tags = listLivePresence({ root, now }).map((e) => e.tag).sort();
		assert.deepEqual(tags, ["good"], "只留活 pid + 新鲜心跳 + procStart 一致的那条");
		assert.deepEqual(listLivePresence({ root: path.join(root, "nope") }), [], "目录读不了 ⇒ 空数组");

		const relaxed = listLivePresence({ root, now, staleMs: 600_000 }).map((e) => e.tag).sort();
		assert.ok(relaxed.includes("expired"), "staleMs 放宽后过期心跳可见");
		assert.ok(!relaxed.includes("dead"), "死 pid 任何 staleMs 都剔除");
		assert.ok(!relaxed.includes("nocwd"), "缺 cwd 剔除");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- labels（严格照搬 pi-mailbox/index.ts 语义）
test("resolveLabels：PI_MAILBOX_LABELS 规范化（小写/去重/trim）并整体覆盖项目标签文件", () => {
	const cwd = mkdtempSync(path.join(os.tmpdir(), "pi-registry-labels-"));
	try {
		mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		writeFileSync(path.join(cwd, ".pi", "mailbox-target"), "repo:from-file\n");
		const fromEnv = resolveLabels(cwd, { PI_MAILBOX_LABELS: " Lane:L1 , repo:PI-Plugins, lane:L1 " });
		assert.deepEqual(fromEnv.labels, ["lane:l1", "repo:pi-plugins"], "给了 env 就只看 env（不合并）+ 小写 + 去重");
		assert.equal(fromEnv.source, "env");
		assert.deepEqual(fromEnv.dropped, []);
		assert.equal(fromEnv.truncated, false);

		const fromFile = resolveLabels(cwd, {});
		assert.deepEqual(fromFile.labels, ["repo:from-file"]);
		assert.equal(fromFile.source, "file");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("resolveLabels：非法条目逐条丢弃、上限截断进 dropped、注释/空行忽略、无文件 = none/[]", () => {
	const cwd = mkdtempSync(path.join(os.tmpdir(), "pi-registry-labels2-"));
	try {
		mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			path.join(cwd, ".pi", "mailbox-target"),
			["# 注释", "", "repo:pi-plugins", "lane:L1", "not a label", "role:reviewer", "boot:hub-boot", "lane:L2"].join("\n"),
		);
		const capped = resolveLabels(cwd, { PI_MAILBOX_LABELS_MAX: "4" });
		assert.deepEqual(capped.labels, ["repo:pi-plugins", "lane:l1", "role:reviewer", "boot:hub-boot"], "最多 4 条");
		assert.deepEqual(capped.dropped, ["not a label", "lane:l2"], "非法那条 + 超限那条都记进 dropped");
		assert.equal(capped.source, "file");

		const emptyDir = mkdtempSync(path.join(os.tmpdir(), "pi-registry-labels-empty-"));
		try {
			const empty = resolveLabels(emptyDir, {});
			assert.deepEqual(empty, { labels: [], source: "none", dropped: [], truncated: false });
		} finally {
			rmSync(emptyDir, { recursive: true, force: true });
		}
		assert.deepEqual(
			resolveLabels(cwd, { PI_MAILBOX_LABELS: "ok:value", PI_MAILBOX_LABELS_MAX: "0" }).labels,
			["ok:value"],
			"上限 0 = 不限制",
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("resolveLabels：标签文件超 64KiB 只读上限内整行（半行切掉）、truncated:true、不抛", () => {
	const cwd = mkdtempSync(path.join(os.tmpdir(), "pi-registry-labels3-"));
	try {
		mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		const labelsFile = path.join(cwd, ".pi", "mailbox-target");
		writeFileSync(labelsFile, `repo:pi-plugins\nlane:${"z".repeat(70 * 1024)}\n`);
		assert.ok(fs.statSync(labelsFile).size > 64 * 1024);
		const r = resolveLabels(cwd, { PI_MAILBOX_LABELS_FILE_MAX_BYTES: String(64 * 1024) });
		assert.deepEqual(r.labels, ["repo:pi-plugins"], "只解析整行；截断处的半行不算标签");
		assert.equal(r.truncated, true);
		assert.deepEqual(r.dropped, []);
		assert.equal(r.source, "file");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 名册卫生（GC）
test("collectPresenceGarbage：只删死 pid 且过 5min 宽限期；活 pid 与自己的 pid 永不动；坏名文件按 mtime 清", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-registry-gc-"));
	try {
		const now = Date.now();
		const past = (now - DEAD_PRESENCE_AGE_MS - 1000) / 1000;
		const oldDead = findDeadPid();
		const freshDead = oldDead === 2 ? 1 : oldDead - 1;
		const livePid = process.pid;
		const write = (name, body = "{}") => writeFileSync(path.join(dir, name), body);
		write(`${oldDead}.json`, JSON.stringify({ pid: oldDead, cwd: "/tmp/a", heartbeatAt: new Date(now).toISOString() }));
		write("not-a-pid.json", ""); // 0 字节半截 / 垃圾名
		write(`${freshDead}.json`, JSON.stringify({ pid: freshDead, cwd: "/tmp/b", heartbeatAt: new Date(now).toISOString() }));
		write("444444.json", JSON.stringify({ pid: 444444, cwd: "/tmp/c", heartbeatAt: new Date(now).toISOString() }));
		write(`${livePid}.json`, JSON.stringify({ pid: livePid, cwd: "/tmp/live", heartbeatAt: new Date(now - 3_600_000).toISOString() }));
		for (const f of [`${oldDead}.json`, "not-a-pid.json", "444444.json", `${livePid}.json`]) {
			fs.utimesSync(path.join(dir, f), past, past);
		}
		// ownPid=444444（哪怕 isAlive 说不活也不许删）；livePid 活着但心跳旧（休眠/长阻塞）也不许删。
		const r = collectPresenceGarbage(dir, now, (pid) => pid === livePid, 444444);
		assert.deepEqual(r.removed, [oldDead], "只记录被删的正整数 pid（坏名文件不进 removed）");
		assert.equal(r.inspected, 5);
		assert.deepEqual(
			fs.readdirSync(dir).sort(),
			[`${freshDead}.json`, "444444.json", `${livePid}.json`].sort(),
			"宽限期内的死件 / 自己的 pid / 活 pid 保留；垃圾名过期文件删掉",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 同项目会话判据（pi-peer-agent 迁入）
test("canonPath：realpath 归一（不存在退回 resolve）", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-registry-canon-"));
	try {
		const real = fs.realpathSync(root);
		assert.equal(canonPath(root), real);
		assert.equal(canonPath(path.join(root, ".", "sub", "..")), real);
		assert.equal(canonPath(""), "");
		const missing = path.join(root, "does-not-exist");
		assert.equal(canonPath(missing), path.resolve(missing));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("isSubagentRunSessionFile：只认 subagent-artifacts 或 run-<n> 路径段", () => {
	assert.equal(isSubagentRunSessionFile("/x/subagent-artifacts/abc/run-0/session.jsonl"), true);
	assert.equal(isSubagentRunSessionFile("/x/sessions/abc/run-12/session.jsonl"), true);
	assert.equal(isSubagentRunSessionFile("/x/sessions/normal/session.jsonl"), false);
	assert.equal(isSubagentRunSessionFile(null), false);
	assert.equal(isSubagentRunSessionFile(""), false);
});

test("isDescendantProcess：/proc ppid 链识别真后代；自己/非法/爬不到一律 false", async () => {
	assert.equal(isDescendantProcess(process.pid, process.pid), false);
	assert.equal(isDescendantProcess(-1, process.pid), false);
	assert.equal(isDescendantProcess(process.pid, -1), false);
	if (!existsSync(`/proc/${process.pid}/stat`)) {
		assert.equal(isDescendantProcess(999999, process.pid), false);
		return;
	}
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	try {
		// 等 /proc/<child.pid>/stat 出现（spawn 返回时子进程可能还没 exec 完）
		for (let i = 0; i < 100 && !existsSync(`/proc/${child.pid}/stat`); i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(isDescendantProcess(child.pid, process.pid), true, "子进程的 ppid 链能爬到本进程");
	} finally {
		child.kill("SIGKILL");
		await new Promise((resolve) => child.once("exit", resolve));
	}
});

test("peerSessionPresence / peersInCwd：排除自己/无效 pid/子代理归档；同 cwd realpath 精确匹配", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-registry-peers-"));
	try {
		const sub = path.join(root, "sub");
		mkdirSync(sub, { recursive: true });
		const entries = [
			{ pid: process.pid, cwd: root, sessionFile: "/x/s.jsonl" },
			{ pid: 0, cwd: root },
			{ pid: -1, cwd: root },
			{ pid: 1.5, cwd: root },
			null,
			{ pid: 9_999_999, cwd: root, sessionFile: "/x/subagent-artifacts/r/run-0/session.jsonl" },
			{ pid: 9_999_999, cwd: root, sessionFile: "/x/s.jsonl", tag: "same" },
			{ pid: 9_999_998, cwd: sub, sessionFile: "/x/s.jsonl", tag: "nested" },
			{ pid: 9_999_997, cwd: "/elsewhere", sessionFile: "/x/s.jsonl", tag: "other" },
		];
		const peers = peerSessionPresence(entries, { selfPid: process.pid });
		assert.deepEqual(
			peers.map((e) => e.tag),
			["same", "nested", "other"],
			"排除自己/无效 pid/子代理归档；其余保留（死活在 listLivePresence 判）",
		);
		const sameDir = peersInCwd(peers, canonPath(root));
		assert.deepEqual(sameDir.map((e) => e.tag), ["same"], "同 cwd 按 realpath 精确匹配，不做前缀匹配");
		assert.deepEqual(peersInCwd(entries, ""), [], "空 cwdReal ⇒ 空数组");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pickReusablePeer：只回收空闲真·平级会话，返回统一 { pid, sessionId, cwd, labels } 形状", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-registry-reuse-"));
	try {
		const proj = path.join(root, "proj");
		const other = path.join(root, "other");
		mkdirSync(proj, { recursive: true });
		mkdirSync(other, { recursive: true });
		const cwd = canonPath(proj);
		const alias = path.join(root, ".", "proj");
		const base = { pid: 4321, cwd, sessionId: "peer-1", sessionFile: path.join(cwd, "session.jsonl"), busy: false };

		const hit = pickReusablePeer([base], { cwd });
		assert.deepEqual(hit, { pid: 4321, sessionId: "peer-1", cwd, labels: [] }, "labels 缺失数组化为 []，额外字段不带出");
		assert.deepEqual(
			pickReusablePeer([{ ...base, labels: ["lane:L1", "project:x"] }], { cwd }),
			{ pid: 4321, sessionId: "peer-1", cwd, labels: ["lane:L1", "project:x"] },
		);
		assert.equal(pickReusablePeer([{ ...base, cwd: alias }], { cwd })?.sessionId, "peer-1", "同 cwd 按 realpath 比较");

		// 逐条判据：任何一条命中即跳过该 peer；全不命中时返回 null
		for (const [label, peer] of [
			["self:true", { ...base, self: true }],
			["busy:true", { ...base, busy: true }],
			["busy 缺失", { ...base, busy: undefined }],
			["boot:true", { ...base, boot: true }],
			["bootSession 非空", { ...base, bootSession: "boot-1" }],
			["pid 0", { ...base, pid: 0 }],
			["pid 非整数", { ...base, pid: 1.5 }],
			["sessionId 空", { ...base, sessionId: "   " }],
			["sessionId 缺失", { ...base, sessionId: undefined }],
			["子代理 run 归档", { ...base, sessionFile: "/x/subagent-artifacts/run-1/run-0/session.jsonl" }],
		]) {
			assert.equal(pickReusablePeer([peer], { cwd }), null, `${label} 不命中`);
		}
		assert.equal(pickReusablePeer([{ ...base, cwd: other }], { cwd }), null, "异 cwd 不命中");
		assert.equal(
			pickReusablePeer([base], { cwd, excludeSessionIds: new Set(["peer-1"]) }),
			null,
			"excludeSessionIds 命中不回收",
		);
		assert.equal(
			pickReusablePeer([{ ...base, self: true }, { ...base, pid: 4322, sessionId: "peer-2" }], { cwd })?.sessionId,
			"peer-2",
			"跳过不可用项，返回第一个可用项",
		);
		assert.equal(pickReusablePeer([{ ...base, cwd: other }], {})?.sessionId, "peer-1", "不给 cwd 则不做 cwd 过滤");
		assert.equal(
			pickReusablePeer([{ ...base, sessionId: " peer-trim " }], { cwd })?.sessionId,
			"peer-trim",
			"sessionId 按 trim 后取值",
		);

		// cwd 的 `~` 展开认传入 env（taskboard 旧口径兼容）
		const home = path.join(root, "home");
		const homeProj = path.join(home, "proj");
		mkdirSync(homeProj, { recursive: true });
		const homeReal = canonPath(homeProj);
		const homePeer = { ...base, cwd: homeReal };
		assert.equal(pickReusablePeer([homePeer], { cwd: "~/proj", env: { HOME: home } })?.sessionId, "peer-1");
		assert.equal(pickReusablePeer([homePeer], { cwd: "~/proj", env: { HOME: path.join(root, "nope") } }), null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
