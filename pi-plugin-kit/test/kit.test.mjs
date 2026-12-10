// pi-plugin-kit 自测：每个导出一个正例 + 一个失败口径（不抛）。零宿主、零状态，只在临时目录里动盘。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";

import {
	DEFAULT_LOG_MAX_BYTES,
	agentDir,
	localDate,
	once,
	pidAlive,
	procStart,
	readJson,
	rotateLog,
	shellQuote,
	writeJsonAtomic,
} from "../index.mjs";

let dir;
before(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-plugin-kit-"));
});
after(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("agentDir：env 优先，其次 HOME，再退 homedir", () => {
	assert.equal(agentDir({ PI_CODING_AGENT_DIR: "  /x/agent  " }), "/x/agent");
	assert.equal(agentDir({ HOME: "/home/u" }), "/home/u/.pi/agent");
	assert.match(agentDir({}), /\.pi\/agent$/);
	assert.match(agentDir(), /\.pi\/agent$/);
});

test("readJson：坏 JSON / 缺文件返回 undefined，不抛", () => {
	const file = join(dir, "bad.json");
	writeFileSync(file, "{not json");
	assert.equal(readJson(file), undefined);
	assert.equal(readJson(join(dir, "nope.json")), undefined);
	writeFileSync(file, '{"a":1}');
	assert.deepEqual(readJson(file), { a: 1 });
});

test("writeJsonAtomic：写入成功且不留下 .tmp", () => {
	const file = join(dir, "state", "a.json");
	assert.equal(writeJsonAtomic(file, { ok: true }), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { ok: true });
	assert.equal(existsSync(`${file}.tmp`), false);
	assert.equal(existsSync(`${file}.${process.pid}.tmp`), false, "自己那份 tmp 已 rename 掉");
});

test("writeJsonAtomic：tmp 名带 pid —— 不碰别人在写的 tmp，也不隐式共享同一个中期名", () => {
	// 固定 `<file>.tmp` 时两个进程写同一个目标会互相踩（A 的半截文件被 B rename 成目标）。
	// 这里用「别人的 pid 名」当现场：本进程的写必须只动自己那份。
	const file = join(dir, "shared", "a.json");
	mkdirSync(dirname(file), { recursive: true });
	const foreign = `${file}.${process.pid + 1}.tmp`;
	const legacyTmp = `${file}.tmp`;
	writeFileSync(foreign, "{ half-written by another process");
	writeFileSync(legacyTmp, "{ half-written under the old fixed name");

	assert.equal(writeJsonAtomic(file, { who: "me" }), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { who: "me" });
	assert.equal(existsSync(foreign), true, "别人的 tmp 既不能被 rename 成目标，也不能被失败清理删掉");
	assert.equal(
		readFileSync(legacyTmp, "utf8"),
		"{ half-written under the old fixed name",
		"固定名 `<file>.tmp` 不是我的中期文件（用了就会踩掉别人的半截写）",
	);
});

test("writeJsonAtomic：mode 选项真的落到文件上（0600），不传就沿用 umask", () => {
	// pi-session-integrity 的 claim/owner 文件要求 0600；kit 若吞掉 mode，迁过来就等于放宽了权限。
	const secret = join(dir, "perm", "owner.json");
	assert.equal(writeJsonAtomic(secret, { me: true }, { mode: 0o600 }), true);
	assert.equal(statSync(secret).mode & 0o777, 0o600);

	const plain = join(dir, "perm", "plain.json");
	assert.equal(writeJsonAtomic(plain, { x: 1 }), true);
	// 不传 mode ⇒ 默认 0666 & ~umask（umask 可能是 022/002/077，只断言「不是 0600 那条硬编码」不够，
	// 这里断言「与同进程直接 writeFileSync 出来的权限一致」——那才是 umask 的行为）。
	const ref = join(dir, "perm", "ref.json");
	writeFileSync(ref, "x");
	assert.equal(statSync(plain).mode & 0o777, statSync(ref).mode & 0o777);
});

test("writeJsonAtomic：失败返回 false 且不留下 .tmp", () => {
	// 让 tmp 路径的父目录是一个普通文件 ⇒ mkdirSync 必失败。
	const blocker = join(dir, "blocker");
	writeFileSync(blocker, "x");
	const file = join(blocker, "a.json");
	assert.equal(writeJsonAtomic(file, { ok: true }), false);
	assert.equal(existsSync(`${file}.tmp`), false);
});

test("rotateLog：超阈值只留 .1，未超不动", () => {
	const file = join(dir, "audit.log");
	writeFileSync(file, "x".repeat(DEFAULT_LOG_MAX_BYTES + 1));
	assert.equal(rotateLog(file), true);
	assert.equal(existsSync(`${file}.1`), true);
	assert.equal(existsSync(`${file}.2`), false);
	assert.equal(readFileSync(`${file}.1`, "utf8").length, DEFAULT_LOG_MAX_BYTES + 1);
	assert.equal(rotateLog(file), false); // 文件已不在 = 没得轮转
	writeFileSync(file, "small");
	assert.equal(rotateLog(file, 1024), false);
	assert.equal(existsSync(`${file}.1`), true);
});

test("rotateLog：阈值可调，文件不存在不抛", () => {
	const file = join(dir, "r2.log");
	writeFileSync(file, "y".repeat(20));
	assert.equal(rotateLog(file, 10), true);
	assert.equal(rotateLog(join(dir, "missing.log"), 10), false);
});

test("procStart / pidAlive：本进程可判活，非法输入与死 pid 为假", () => {
	const own = procStart();
	assert.equal(typeof own, "string");
	assert.ok(own.length > 0);
	assert.equal(procStart(process.pid), own);
	assert.equal(pidAlive(process.pid, own), true);
	assert.equal(pidAlive(process.pid, "definitely-not-ours"), false);
	assert.equal(pidAlive(999_999_99), false, "ESRCH / 文件不在 = 真的不在");
	assert.equal(pidAlive(process.pid, ""), true, "空 start = 只判存在");
	assert.equal(procStart(0), undefined);
	assert.equal(procStart(-1), undefined);
	assert.equal(procStart(1.5), undefined);
});

test("shellQuote：单引号转义", () => {
	assert.equal(shellQuote("plain"), "'plain'");
	assert.equal(shellQuote("a'b"), `'a'\\''b'`);
});

test("once：到点触发一次，负延时视为 0", async () => {
	let calls = 0;
	const fired = new Promise((resolve) => {
		once(-5, () => {
			calls += 1;
			resolve();
		});
	});
	await fired;
	assert.equal(calls, 1);
});

test("localDate：按本地日历日，不用 UTC", () => {
	assert.equal(localDate(new Date(2026, 0, 2, 23, 0)), "2026-01-02");
	assert.equal(localDate(new Date(2026, 0, 3, 0, 30)), "2026-01-03");
});

// ---------------------------------------------------------------- 消息来源标签（notify tag）
test("notifyTag：`【pi:<source>】` / `【pi:<source>:<kind>】`；参数不合法直接抛（编程错误不许静默）", async () => {
	const { notifyTag } = await import("../index.mjs");
	assert.equal(notifyTag("auto"), "【pi:auto】");
	assert.equal(notifyTag("auto", "timer"), "【pi:auto:timer】");
	assert.equal(notifyTag(" auto ", " bg-done "), "【pi:auto:bg-done】", "两侧空白去掉");
	assert.equal(notifyTag("wechat", ""), "【pi:wechat】", "空 kind = 不带 kind");
	assert.throws(() => notifyTag("Auto"), /bad source/, "大写不行：解析正则只认小写");
	assert.throws(() => notifyTag("auto", "bg_done"), /bad kind/, "下划线/空格不行");
	assert.throws(() => notifyTag(""), /bad source/);
	assert.throws(() => notifyTag("auto:bg"), /bad source/, "冒号是分隔符，不能藏在 source 里");
});

test("parseNotifyTag：只有开头的标签算数；没有标签 = 用户自己敲的话（undefined）", async () => {
	const { parseNotifyTag } = await import("../index.mjs");
	assert.deepEqual(parseNotifyTag("【pi:auto:timer】 到点"), { source: "auto", kind: "timer", tag: "【pi:auto:timer】" });
	assert.deepEqual(parseNotifyTag("【pi:mailbox】x"), { source: "mailbox", tag: "【pi:mailbox】" });
	assert.equal(parseNotifyTag("普通消息"), undefined);
	assert.equal(parseNotifyTag("【微信】旧前缀"), undefined, "旧的散文式方括号不是标签（没升过级的写方也不冒充）");
	assert.equal(parseNotifyTag("  【pi:auto】 前面有空格"), undefined, "标签必须在开头，前面有空白就不认");
	assert.equal(parseNotifyTag("正文里提到【pi:auto:timer】不算"), undefined);
	assert.equal(parseNotifyTag(undefined), undefined);
});

test("tagMessage：幂等（已带标签不套娃），未带标签才加", async () => {
	const { tagMessage } = await import("../index.mjs");
	assert.equal(tagMessage("到点", "mailbox"), "【pi:mailbox】 到点");
	assert.equal(tagMessage("【pi:auto:timer】 到点", "mailbox"), "【pi:auto:timer】 到点", "生产者标签优先，信箱不覆盖");
	assert.equal(tagMessage("【pi:batch】同一批到达", "mailbox"), "【pi:batch】同一批到达");
	assert.equal(tagMessage("", "mailbox"), "【pi:mailbox】 ", "空文本也留标签（调用方应避免投空件）");
});
