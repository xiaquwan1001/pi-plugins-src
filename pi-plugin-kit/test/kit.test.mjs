// pi-plugin-kit 自测：每个导出一个正例 + 一个失败口径（不抛）。零宿主、零状态，只在临时目录里动盘。
import assert from "node:assert/strict";
import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";

import {
	DEFAULT_LOG_MAX_BYTES,
	agentDir,
	bootFlagEnabled,
	bootMarker,
	canonPath,
	deliverAsOf,
	expandHome,
	inChildProcess,
	localDate,
	once,
	pidAlive,
	procStart,
	readJson,
	rotateLog,
	rotateLogUnique,
	sessionIdentity,
	shellQuote,
	writeFileAtomic,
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

test("writeJsonAtomic：非法入参（非字符串 file）也返回 false、不抛", () => {
	assert.equal(writeJsonAtomic(undefined, { ok: true }), false);
	assert.equal(writeJsonAtomic(null, { ok: true }), false);
	assert.equal(writeJsonAtomic(123, { ok: true }), false);
});

test("writeJsonAtomic：失败返回 false 且不留下 .tmp", () => {
	// 让 tmp 路径的父目录是一个普通文件 ⇒ mkdirSync 必失败。
	const blocker = join(dir, "blocker");
	writeFileSync(blocker, "x");
	const file = join(blocker, "a.json");
	assert.equal(writeJsonAtomic(file, { ok: true }), false);
	assert.equal(existsSync(`${file}.tmp`), false);
});

test("writeJsonAtomic：compact 写单行 JSON（带结尾换行），不传仍 pretty", () => {
	const compact = join(dir, "compact", "a.json");
	assert.equal(writeJsonAtomic(compact, { a: 1, b: [2] }, { compact: true }), true);
	assert.equal(readFileSync(compact, "utf8"), '{"a":1,"b":[2]}\n', "单行 + 结尾换行");
	const pretty = join(dir, "pretty", "a.json");
	assert.equal(writeJsonAtomic(pretty, { a: 1, b: [2] }), true);
	assert.match(readFileSync(pretty, "utf8"), /\n  "a": 1/, "不传 compact 仍 pretty");
});

test("writeJsonAtomic：fsyncDir 真的 fsync 父目录，不传则不调用", () => {
	const original = fs.fsyncSync;
	let calls = 0;
	fs.fsyncSync = (...args) => {
		calls += 1;
		return original.apply(fs, args);
	};
	try {
		const withFsync = join(dir, "fsync", "a.json");
		assert.equal(writeJsonAtomic(withFsync, { x: 1 }, { fsyncDir: true }), true);
		assert.equal(calls, 1, "fsyncDir:true 调用一次目录 fsync");
		const without = join(dir, "no-fsync", "b.json");
		assert.equal(writeJsonAtomic(without, { x: 1 }), true);
		assert.equal(calls, 1, "不传 fsyncDir 不做目录 fsync");
	} finally {
		fs.fsyncSync = original;
	}
});

test("writeJsonAtomic：compact+fsyncDir 失败仍返回 false 且不残留 tmp", () => {
	const blocker = join(dir, "blocker-compact");
	writeFileSync(blocker, "x");
	const file = join(blocker, "a.json");
	assert.equal(writeJsonAtomic(file, { ok: true }, { compact: true, fsyncDir: true }), false);
	assert.equal(existsSync(`${file}.${process.pid}.tmp`), false, "失败路径清理自己那份 tmp");
});

test("writeFileAtomic：文本逐字写入（不做 JSON 包裹），不留下 .tmp", () => {
	const file = join(dir, "text", "POINTER.md");
	const text = "# 手写头\n\n<!-- BEGIN -->\n正文\t带制表符\n<!-- END -->\n尾注\n";
	assert.equal(writeFileAtomic(file, text), true);
	assert.equal(readFileSync(file, "utf8"), text, "逐字节一致，不加 JSON 引号/换行");
	assert.equal(readFileSync(file, "utf8").startsWith('"'), false);
	assert.deepEqual(readdirSync(dirname(file)), ["POINTER.md"], "成功路径没有 .tmp 残留");
});

test("writeFileAtomic：mode 与 dirMode 分别落到文件与新建目录（0644 / 0700）", () => {
	const root = join(dir, "fperm");
	const file = join(root, "sub", "POINTER.md");
	assert.equal(writeFileAtomic(file, "x", { mode: 0o644, dirMode: 0o700 }), true);
	assert.equal(statSync(file).mode & 0o777, 0o644);
	assert.equal(statSync(join(root, "sub")).mode & 0o777, 0o700);
});

test("writeFileAtomic：tmp 名带 pid+随机后缀 —— 不碰别人在写的 tmp", () => {
	const file = join(dir, "text-shared", "POINTER.md");
	mkdirSync(dirname(file), { recursive: true });
	const foreign = `${file}.${process.pid + 1}.tmp`;
	const legacyTmp = `${file}.tmp-${process.pid}-1`;
	writeFileSync(foreign, "half-written by another process");
	writeFileSync(legacyTmp, "half-written under the old naming");
	assert.equal(writeFileAtomic(file, "mine"), true);
	assert.equal(readFileSync(file, "utf8"), "mine");
	assert.equal(readFileSync(foreign, "utf8"), "half-written by another process");
	assert.equal(readFileSync(legacyTmp, "utf8"), "half-written under the old naming");
});

test("writeFileAtomic：失败返回 false 且不留下 .tmp", () => {
	// 目标是一个目录 ⇒ renameSync 必失败，tmp 已经写出来，验证失败路径真清掉它。
	const root = join(dir, "ffail");
	mkdirSync(root);
	const target = join(root, "target-dir");
	mkdirSync(target);
	assert.equal(writeFileAtomic(target, "text"), false);
	assert.deepEqual(readdirSync(root), ["target-dir"], "失败路径零 .tmp 残留");
	// 父路径是普通文件 ⇒ mkdirSync 失败，同样返回 false 不抛。
	const blocker = join(dir, "fblocker");
	writeFileSync(blocker, "x");
	assert.equal(writeFileAtomic(join(blocker, "a.md"), "text"), false);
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

// ---------------------------------------------------------------- 多进程同写的唯一名轮转
test("rotateLogUnique：未超阈值 ⇒ false 且文件在；超阈值 ⇒ true 且只剩 .<pid>（不再产出 .1）", () => {
	const file = join(dir, "unique", "audit.log");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "small");
	assert.equal(rotateLogUnique(file, 1024), false, "没超阈值就不是轮转");
	assert.equal(readFileSync(file, "utf8"), "small", "没轮转就不能动文件");
	assert.equal(existsSync(`${file}.${process.pid}`), false);

	writeFileSync(file, "y".repeat(50));
	assert.equal(rotateLogUnique(file, 10), true);
	assert.equal(existsSync(file), false, "原文件已被搬走（下一次 append 自己重建）");
	assert.equal(readFileSync(`${file}.${process.pid}`, "utf8").length, 50, "搬的是整份，不截断");
	assert.equal(existsSync(`${file}.1`), false, "阴性控制：唯一名轮转不该再产出覆盖式的 .1");
});

test("rotateLogUnique：顺手清掉旧覆盖式的 .1，但别人的 .<otherpid> 一点不动", () => {
	// 事故形态：A 轮转出 .1，B 的下一次 rename 直接覆盖它。改了唯一名之后，任何进程都只碰自己那份。
	const file = join(dir, "mixed", "audit.log");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(`${file}.1`, "left over from the old covering rotation");
	const foreign = `${file}.${process.pid + 1}`;
	writeFileSync(foreign, "another live session's generation");
	writeFileSync(file, "z".repeat(40));

	assert.equal(rotateLogUnique(file, 10), true);
	assert.equal(existsSync(`${file}.1`), false, "旧 .1 是覆盖式的残留，清掉（不再有人读它）");
	assert.equal(existsSync(foreign), true, "别人新鲜的 .<otherpid> 必须还在：那正是被覆盖丢掉的那一半证据");
	assert.equal(readFileSync(foreign, "utf8"), "another live session's generation");
});

test("rotateLogUnique：超保留期的 .<pid> 被清，新鲜的不动（now 注入，保留期可判）", () => {
	const file = join(dir, "prune", "audit.log");
	mkdirSync(dirname(file), { recursive: true });
	const now = Date.now(); // 注入点：函数自己不去读时钟，保留期完全由 now 与 mtime 比出来
	const week = 7 * 86_400_000;
	const stale = `${file}.424242`;
	const fresh = `${file}.424243`;
	writeFileSync(stale, "old generation");
	writeFileSync(fresh, "recent generation");
	utimesSync(stale, (now - week - 60_000) / 1000, (now - week - 60_000) / 1000);
	utimesSync(fresh, (now - 60_000) / 1000, (now - 60_000) / 1000);
	writeFileSync(file, "w".repeat(40));

	assert.equal(rotateLogUnique(file, 10, undefined, now), true);
	assert.equal(existsSync(stale), false, "超过 7 天保留期（默认 keepMs）的历史要清掉，否则无界长");
	assert.equal(existsSync(fresh), true, "保留期内的历史要留着追现场");
	assert.equal(existsSync(`${file}.${process.pid}`), true, "刚轮转出的那一代当然在");
});

test("rotateLogUnique：keepMs 可调（0 = 轮转后立刻清掉自己上一代）", () => {
	const file = join(dir, "keep0", "audit.log");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "k".repeat(40));
	// keepMs=0 ⇒ 连刚搬出去的那一代都算过期（不留历史）；now 往后抬 1s，避开 mtime 的亚毫秒精度。
	assert.equal(rotateLogUnique(file, 10, 0, Date.now() + 1000), true);
	assert.equal(existsSync(`${file}.${process.pid}`), false);
});

test("rotateLogUnique：文件不存在 / rename 搬不动 ⇒ false 不抛", () => {
	assert.equal(rotateLogUnique(join(dir, "nope", "audit.log"), 10), false, "文件还不存在");

	// rename 失败的真实现场：目标唯一名已被一个非空目录占住（搬不动），原文件必须原地不动。
	const file = join(dir, "blocked", "audit.log");
	mkdirSync(dirname(file), { recursive: true });
	mkdirSync(`${file}.${process.pid}`, { recursive: true });
	writeFileSync(join(`${file}.${process.pid}`, "x"), "x");
	writeFileSync(file, "b".repeat(40));
	assert.equal(rotateLogUnique(file, 10), false, "rename 失败 = 这次没轮转（别的进程刚动过）");
	assert.equal(readFileSync(file, "utf8").length, 40, "失败路径不能把原文件丢了");
});

// ---------------------------------------------------------------- 家目录展开
test("expandHome：`~` / `~/x` 展开，`~user/x` 与空值原样", () => {
	assert.equal(expandHome("~", { HOME: "/home/u" }), "/home/u");
	assert.equal(expandHome("~/x/y", { HOME: "/home/u" }), "/home/u/x/y");
	assert.equal(expandHome("~", { HOME: "  /home/u  " }), "/home/u", "HOME 带空白先 trim（与 agentDir 同口径）");
	assert.equal(expandHome("~", {}), homedir(), "HOME 没写 ⇒ os.homedir()");
	assert.equal(expandHome("~", { HOME: "   " }), homedir(), "空白 HOME 当没写");
	assert.equal(expandHome("~root/x", { HOME: "/home/u" }), "~root/x", "别的用户的家目录本机不知道 ⇒ 原样");
	assert.equal(expandHome("x/~/y", { HOME: "/home/u" }), "x/~/y", "只展开开头那个 ~");
	assert.equal(expandHome("/abs/x", { HOME: "/home/u" }), "/abs/x");
	assert.equal(expandHome("", { HOME: "/home/u" }), "", "空串原样（调用方自己判空）");
	assert.equal(expandHome(undefined), undefined, "没写就是没写，不编兜底");
	assert.equal(expandHome(null), null);
	assert.equal(expandHome(42), 42);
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

// ---------------------------------------------------------------- 进程身份 / 托管口径

test("inChildProcess：6 个 marker 逐个命中（与 pi-agent-handoff src/config.ts 逐条对齐）", () => {
	// 阳性控制：每个 marker 单独给上就够判「这是子进程」。名单少一个 = 那类子进程又会去注册工具/命令。
	const hits = {
		PI_SUBAGENT_CHILD: "1",
		PI_SUBAGENT_DEPTH: "1",
		PI_FABRIC_DEPTH: "2",
		PI_FABRIC_AGENT_NAME: "worker",
		PI_SUBAGENT_PARENT_SESSION: "sess-parent",
		PI_ASYNC_NATIVE_RUNNER: "1",
	};
	for (const [name, value] of Object.entries(hits)) {
		assert.equal(inChildProcess({ [name]: value }), true, `${name}=${JSON.stringify(value)} 应判子进程`);
	}
	assert.equal(inChildProcess({}), false, "阴性控制：空 env 不是子进程（父会话照常注册）");
	assert.equal(
		inChildProcess(Object.fromEntries(["PI_SUBAGENT_CHILD", "PI_SUBAGENT_DEPTH"].map((n) => [n, "0"]))),
		false,
		"六个 marker 全阴性 = false",
	);
});

test("inChildProcess：只认约定写法 —— `1` / 数字深度 / 非空串，`true` `0` 空串都不算", () => {
	// 阴性控制：宽松化（Boolean(v) 代替 v==="1"）会让 PI_SUBAGENT_CHILD=0 的父会话误判成子进程，
	// 于是父会话不注册任何工具/命令。
	assert.equal(inChildProcess({ PI_SUBAGENT_CHILD: "true" }), false, "`true` 不算（只认字面 `1`）");
	assert.equal(inChildProcess({ PI_SUBAGENT_CHILD: "0" }), false);
	assert.equal(inChildProcess({ PI_ASYNC_NATIVE_RUNNER: "yes" }), false);
	assert.equal(inChildProcess({ PI_SUBAGENT_DEPTH: "0" }), false);
	assert.equal(inChildProcess({ PI_SUBAGENT_DEPTH: "abc" }), false, "非数字 = 没有深度信息");
	assert.equal(inChildProcess({ PI_SUBAGENT_DEPTH: "" }), false);
	assert.equal(inChildProcess({ PI_FABRIC_DEPTH: "1.5" }), true, ">=1 即可（不要求整数）");
	assert.equal(inChildProcess({ PI_FABRIC_AGENT_NAME: "" }), false, "空串 = 没有名字");
	assert.equal(inChildProcess({ PI_FABRIC_AGENT_NAME: " " }), true, "照抄源实现：非空即真，不 trim 空白");
	assert.equal(inChildProcess({ PI_SUBAGENT_PARENT_SESSION: "" }), false);
	assert.equal(inChildProcess({ PI_SUBAGENT_PARENT_SESSION: "s" }), true);
});

test("bootFlagEnabled：PI_BOOT 是通用开关位，PI_HUB_BOOT 是兼容别名（只认 `1`）", () => {
	assert.equal(bootFlagEnabled({ PI_BOOT: "1" }), true);
	assert.equal(bootFlagEnabled({ PI_HUB_BOOT: "1" }), true, "旧 hub 注入名保持生效");
	assert.equal(bootFlagEnabled({ PI_BOOT: " 1 " }), true, "trim 后是 `1` 也算");
	assert.equal(bootFlagEnabled({ PI_BOOT: "true" }), false, "阴性控制：`true` 不是开关位");
	assert.equal(bootFlagEnabled({ PI_BOOT: "0" }), false);
	assert.equal(bootFlagEnabled({ PI_HUB_BOOT: "yes" }), false);
	assert.equal(bootFlagEnabled({ PI_BOOT_SESSION_ID: "boot-1" }), false, "历史 id 只算 boot，不是开关位");
	assert.equal(bootFlagEnabled({}), false);
});

test("bootMarker：8 个名字任一命中就是 boot；开关位（PI_BOOT / PI_HUB_BOOT）只认 `1`", () => {
	for (const name of ["PI_AUTO_SESSION_ID", "PI_RUN_DIR", "PI_GUARD_DIR"]) {
		const marker = bootMarker({ [name]: `x-${name}` });
		assert.equal(marker.boot, true, `${name} 非空 ⇒ boot`);
		assert.equal(marker.bootSession, null, `${name} 说的是「被拉起」，不是「叫什么」（只有 PI_BOOT_SESSION / PI_BOOT_SESSION_ID 定名）`);
	}
	for (const [name, session] of [
		["PI_BOOT_SESSION_ID", "boot-1"],
		["PI_BOOT_SESSION", "boot-2"],
	]) {
		assert.deepEqual(
			bootMarker({ [name]: session }),
			{ boot: true, bootSession: session },
			`${name} 既算 boot 又能定名`,
		);
	}
	for (const name of ["PI_BOOT", "PI_HUB_BOOT"]) {
		assert.equal(bootMarker({ [name]: "1" }).boot, true, `${name}=1 ⇒ boot`);
		assert.equal(bootMarker({ [name]: "true" }).boot, false, `${name} \`true\` 不是开关位`);
		assert.equal(bootMarker({ [name]: "0" }).boot, false);
		assert.equal(bootMarker({ [name]: " 1 " }).boot, true, `${name} trim 后是 \`1\` 也算`);
	}
	assert.equal(bootMarker({ PI_BOOT: "1", PI_HUB_BOOT: "1" }).boot, true, "两个开关位同时给也照常");
	assert.equal(bootMarker({ PI_RUN_DIR: "" }).boot, false, "空串 = 没写");
	assert.equal(bootMarker({ PI_RUN_DIR: "   " }).boot, false, "空白串 = 没写");
	assert.deepEqual(bootMarker({}), { boot: false, bootSession: null }, "阴性控制：手开会话，boot 与名字都给空");
});

test("bootMarker：bootSession 的 env 优先级 —— 显式 id > 固定名 `hub-boot` > null", () => {
	assert.equal(bootMarker({ PI_BOOT_SESSION_ID: "boot-7" }).bootSession, "boot-7");
	assert.equal(bootMarker({ PI_BOOT_SESSION: "boot-8" }).bootSession, "boot-8");
	assert.equal(
		bootMarker({ PI_BOOT_SESSION: "boot-8", PI_BOOT_SESSION_ID: "boot-7" }).bootSession,
		"boot-8",
		"通用名 PI_BOOT_SESSION 优先于兼容别名 PI_BOOT_SESSION_ID",
	);
	assert.equal(
		bootMarker({ PI_BOOT_SESSION_ID: "boot-7", PI_HUB_BOOT: "1" }).bootSession,
		"boot-7",
		"显式 id 优先：hub 拉起时也别把真名换成 hub-boot（否则名册里两个会话同名）",
	);
	for (const switchEnv of [{ PI_BOOT: "1" }, { PI_HUB_BOOT: "1" }]) {
		assert.equal(bootMarker(switchEnv).bootSession, "hub-boot", "只有开关位 ⇒ 固定名（旧名保留兼容）");
	}
	assert.equal(bootMarker({ PI_BOOT_SESSION_ID: "  boot-7  " }).bootSession, "boot-7", "两侧空白去掉");
	assert.equal(bootMarker({ PI_BOOT_SESSION: "  boot-8  " }).bootSession, "boot-8", "两侧空白去掉");
	assert.equal(
		bootMarker({ PI_BOOT_SESSION_ID: "", PI_BOOT_SESSION: "  ", PI_HUB_BOOT: "1" }).bootSession,
		"hub-boot",
		"空串当没写：不回退会出现「boot:false 却有 bootSession」的自相矛盾记录",
	);
	assert.equal(bootMarker({ PI_AUTO_SESSION_ID: "auto-1" }).bootSession, null, "不认识的名字不编名字");
});

/** 一个「照常工作」的 ctx 替身（只带 sessionIdentity 读的那几样）。 */
function fakeCtx({ sessionId = "sess-1", sessionFile = "/tmp/sess-1.jsonl", getCwd = "/w", cwd = "/w-fallback" } = {}) {
	return {
		cwd,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => sessionFile,
			getCwd: () => getCwd,
		},
	};
}

test("sessionIdentity：正常 ctx —— pid/sessionId/sessionFile/cwd + boot 字段", () => {
	const id = sessionIdentity(fakeCtx(), {});
	assert.equal(id.pid, process.pid);
	assert.equal(id.sessionId, "sess-1");
	assert.equal(id.sessionFile, "/tmp/sess-1.jsonl");
	assert.equal(id.cwd, "/w", "getCwd() 优先（与 pi-mailbox 名册的写实口径一致）");
	assert.equal(id.boot, false);
	assert.equal(id.bootSession, null);
	const booted = sessionIdentity(fakeCtx(), { PI_BOOT_SESSION_ID: "boot-9" });
	assert.deepEqual([booted.boot, booted.bootSession], [true, "boot-9"], "boot 两个字段来自 bootMarker(env)");
});

test("sessionIdentity：getCwd 为空时退回 ctx.cwd，都取不到给 null（不编包内兜底值）", () => {
	assert.equal(sessionIdentity(fakeCtx({ getCwd: "", cwd: "/w2" }), {}).cwd, "/w2");
	const noManager = sessionIdentity({ cwd: "/w3" }, {});
	assert.equal(noManager.cwd, "/w3");
	assert.equal(noManager.sessionId, null, "没有 sessionManager ⇒ null（不用 \"unknown\"/\"__global__\" 这类自造值）");
	assert.equal(noManager.sessionFile, null);
	assert.equal(sessionIdentity({ sessionManager: { getSessionId: () => "", getSessionFile: () => null } }, {}).sessionId, null);
});

test("sessionIdentity：失效 ctx（getter 一碰就抛）不抛，字段给 null", () => {
	// 旧 ctx 在 /resume、会话被替换后访问属性就抛；这里每次访问各包一层 try/catch，所以逐个埋雷都要试。
	const throwingManager = {};
	for (const name of ["getSessionId", "getSessionFile", "getCwd"]) {
		Object.defineProperty(throwingManager, name, {
			get() {
				throw new Error(`${name}: stale ctx`);
			},
		});
	}
	const throwingCtx = { sessionManager: throwingManager };
	Object.defineProperty(throwingCtx, "cwd", {
		get() {
			throw new Error("cwd: stale ctx");
		},
	});
	Object.defineProperty(throwingCtx, "sessionManager", {
		get() {
			throw new Error("sessionManager: stale ctx");
		},
		configurable: true,
	});
	let id;
	assert.doesNotThrow(() => {
		id = sessionIdentity(throwingCtx, {});
	});
	assert.deepEqual(id, { pid: process.pid, sessionId: null, sessionFile: null, cwd: null, boot: false, bootSession: null });
	assert.doesNotThrow(() => sessionIdentity(undefined, {}));
	assert.deepEqual(sessionIdentity(null, {}).sessionId, null);
});

test("deliverAsOf：消息字段 > PI_MAILBOX_DELIVER > 默认 steer", () => {
	assert.equal(deliverAsOf({ deliverAs: "followUp" }, {}), "followUp");
	assert.equal(deliverAsOf({}, { PI_MAILBOX_DELIVER: "followUp" }), "followUp", "消息没写 ⇒ 看 env");
	assert.equal(
		deliverAsOf({ deliverAs: "steer" }, { PI_MAILBOX_DELIVER: "followUp" }),
		"steer",
		"消息自带字段优先（写方比读方的 env 更懂这条消息）",
	);
	assert.equal(deliverAsOf({}, {}), "steer", "阴性控制：两边都没写 ⇒ pi 的默认口径 steer");
	assert.equal(deliverAsOf(undefined, undefined), "steer");
});

test("deliverAsOf：写法归一（大小写/连字符），非法值回退且不吞消息", () => {
	assert.equal(deliverAsOf({ deliverAs: "follow_up" }, {}), "followUp");
	assert.equal(deliverAsOf({ deliverAs: " FOLLOW-UP " }, {}), "followUp");
	assert.equal(deliverAsOf({ deliverAs: "Steer" }, {}), "steer");
	assert.equal(
		deliverAsOf({ deliverAs: "bogus" }, { PI_MAILBOX_DELIVER: "followUp" }),
		"followUp",
		"非法值当没写：逐级回退（不是当成 steer 直接短路，否则 env 被无声覆盖）",
	);
	assert.equal(deliverAsOf({ deliverAs: 42 }, {}), "steer");
	assert.equal(deliverAsOf({ deliverAs: "bogus" }, { PI_MAILBOX_DELIVER: "also-bogus" }), "steer");
	const throwing = {
		get deliverAs() {
			throw new Error("stale message");
		},
	};
	assert.equal(deliverAsOf(throwing, {}), "steer", "读消息抛异常也不外泄（本条仍照常投递）");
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

test("claimSettleDispatch：同一 settle 周期（同一 event 引用）只放行一个，下一个周期再放行", async () => {
	const { claimSettleDispatch } = await import("../index.mjs");
	const cycle1 = { type: "agent_settled", aborted: false };
	assert.deepEqual(claimSettleDispatch(cycle1, "handoff"), { ok: true, owner: "handoff" });
	assert.deepEqual(
		claimSettleDispatch(cycle1, "reload-queue"),
		{ ok: false, owner: "reload-queue", winner: "handoff" },
		"同一周期第二个派发者必须被拒，并知道谁赢了",
	);
	// 另一个周期（宿主下一次 settle 给的仍是同一个字段结构，但是新对象）
	const cycle2 = { type: "agent_settled", aborted: false };
	assert.deepEqual(claimSettleDispatch(cycle2, "reload-queue"), { ok: true, owner: "reload-queue" });
	// 同一个 owner 在同一周期重复调也不许放行（防重复派发）
	assert.equal(claimSettleDispatch(cycle2, "reload-queue").ok, false);
});

test("claimSettleDispatch：仲裁槽在 globalThis 上（跨模块副本共享），参数非法直接抛（编程错误不静默）", async () => {
	const { claimSettleDispatch } = await import("../index.mjs");
	const cycle = { type: "agent_settled", aborted: false };
	claimSettleDispatch(cycle, "handoff");
	const slot = globalThis[Symbol.for("pi.settleDispatch.v1")];
	assert.equal(slot?.cycle, cycle, "槽必须挂在 globalThis 的 symbol 键上：从 npm 装的各插件各带一份 kit，模块级变量不共享");
	assert.throws(() => claimSettleDispatch(cycle, "  "), /owner 不能为空/);
	assert.throws(() => claimSettleDispatch(null, "handoff"), /cycle 必须是宿主事件对象/);
	assert.throws(() => claimSettleDispatch("agent_settled", "handoff"), /cycle 必须是宿主事件对象/);
});

test("canonPath：~ 按 env.HOME 展开后 realpath；缺失退回 path.resolve；空/非字符串返回空串", () => {
	const home = join(dir, "home");
	const proj = join(home, "proj");
	mkdirSync(proj, { recursive: true });
	assert.equal(canonPath("~/proj", { HOME: home }), fs.realpathSync(proj));
	const missing = join(dir, "does-not-exist");
	assert.equal(canonPath(missing), missing);
	assert.equal(canonPath(""), "");
	assert.equal(canonPath(42), "");
});
