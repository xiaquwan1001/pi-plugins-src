// 弃用登记表的机器判据（2026-12-13）：本文件存在的意义是让「清理 legacy」这条线不可悄悄倒退。
//
// 判据四条（对应 src/deprecations.mjs 头注释的纪律）：
//   1. 登记行本身自洽：id 唯一、kind 在枚举内、since/removeIn 可解析且 removeIn > since、replace/impact 非空；
//   2. 每条 id 在 README「弃用与不兼容预告」表与 CHANGELOG 里**逐字**出现（npm 用户能读到）；
//   3. 每条 id 的触发点在那份源码里真的存在（登记了但代码没警告 = 用户看不到，等于没登记）；
//   4. 运行时语义：同进程同 id 只出一条；未登记的 id 也照出（不静默吞掉）；
//      两条线上触发点（旧 env 别名 / 旧 .delivering 名）命中时**真的**翻成已警告状态。
import assert from "node:assert/strict";
import fs from "node:fs";
import { existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	DEPRECATIONS,
	DEPRECATION_IDS,
	deprecationText,
	deprecationWarned,
	resetDeprecationWarnings,
	warnDeprecated,
} from "../src/deprecations.mjs";
import { mailboxRoot } from "../src/paths.mjs";
import { drainInbox } from "../src/delivery/drain.ts";
import { collectInboxGarbage, DELIVERING_STALE_MS } from "../src/gc.ts";

test("旧 Auto 来源提示不含消息，普通件逐条投递，旧交接隔离", (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-notice-"));
	t.after(() => { resetDeprecationWarnings(); rmSync(root, { recursive: true, force: true }); });
	resetDeprecationWarnings();
	const inboxDir = join(root, "inbox", "1234"), lines = [], sent = [];
	mkdirSync(inboxDir, { recursive: true });
	t.mock.method(process.stderr, "write", line => { lines.push(String(line)); return true; });
	const seed = (name, from) => writeFileSync(join(inboxDir, name), JSON.stringify({ from, text: "fixture-body", dedupeKey: "same" }));
	const drain = () => drainInbox({ root, inboxDir, send: text => { sent.push(text); } });
	seed("1.json", "mailbox-send");
	drain();
	assert.deepEqual(lines, []);
	assert.equal(sent.length, 1);
	seed("2.json", "pi-auto");
	seed("3.json", "pi-auto");
	drain();
	assert.equal(sent.length, 3, "同 dedupeKey 的旧 Auto 普通件也逐条投递");
	assert.equal(lines.length, 1);
	assert.match(lines[0], /format:legacy-auto-delivery.*1\.0\.0/);
	assert.doesNotMatch(lines[0], /fixture-body/);
	writeFileSync(join(inboxDir, "4.json"), JSON.stringify({ from: "pi-auto", kind: "handoff", text: "fixture-body" }));
	drain();
	assert.equal(sent.length, 3, "旧交接不注入");
	assert.equal(lines.length, 1, "每进程只提示一次");
	assert.ok(existsSync(join(inboxDir, "4.json.stale")), "旧交接改名留证");
});

const PKG = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => fs.readFileSync(join(PKG, rel), "utf8");
const KINDS = new Set(["env-alias", "kill-switch", "cli-flag", "file-format", "export"]);
const parseVer = (v) => {
	const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? ""));
	return m ? m.slice(1).map(Number) : null;
};
const cmpVer = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

test("登记行自洽：id 唯一、枚举合法、removeIn > since、说明非空", () => {
	assert.ok(DEPRECATIONS.length >= 4, "legacy 面至少 4 条（kill switch / --no-pin / 旧文件格式 / 旧导出）");
	assert.equal(new Set(DEPRECATION_IDS).size, DEPRECATION_IDS.length, "id 必须唯一");
	for (const d of DEPRECATIONS) {
		assert.ok(KINDS.has(d.kind), `${d.id}: kind=${d.kind} 不在枚举内`);
		const since = parseVer(d.since);
		const removeIn = parseVer(d.removeIn);
		assert.ok(since, `${d.id}: since=${d.since} 不是 x.y.z`);
		assert.ok(removeIn, `${d.id}: removeIn=${d.removeIn} 不是 x.y.z`);
		assert.ok(cmpVer(removeIn, since) > 0, `${d.id}: removeIn(${d.removeIn}) 必须大于 since(${d.since})`);
		assert.ok(removeIn[1] === 0 && removeIn[2] === 0, `${d.id}: removeIn 必须是不可兼容版本（x.0.0）`);
		for (const field of ["replace", "impact"]) {
			assert.ok(String(d[field] ?? "").trim().length >= 10, `${d.id}: ${field} 太短/为空（用户读不到「改成什么」）`);
		}
		assert.match(d.trigger?.file ?? "", /^(index\.ts|bin\/|src\/)/, `${d.id}: trigger.file 形状不对`);
	}
});

test("对 npm 用户的告知：每条 id 逐字出现在 README 的弃用表与 CHANGELOG 里", () => {
	const readme = read("README.md");
	const changelog = read("CHANGELOG.md");
	assert.match(readme, /## 弃用与不兼容预告/, "README 必须有「弃用与不兼容预告」段（npm 页就是它的渲染）");
	for (const id of DEPRECATION_IDS) {
		assert.ok(readme.includes(id), `README 未逐字提到 ${id}`);
		assert.ok(changelog.includes(id), `CHANGELOG 未逐字提到 ${id}`);
	}
	// 告知必须点名「不兼容」，否则读者会当一般 deprecated 处理
	assert.match(readme, /不兼容/, "README 的弃用段必须出现「不兼容」字样");
});

test("触发点存在：登记了却没有 warnDeprecated 调用 = 用户看不到（本用例就是那条纪律）", () => {
	for (const d of DEPRECATIONS) {
		const src = read(d.trigger.file);
		assert.ok(
			src.includes(d.trigger.needle),
			`${d.id}: ${d.trigger.file} 里找不到触发点 \`${d.trigger.needle}\`（删了？改行了？）`,
		);
	}
});

test("运行期：同 id 只出一条；未登记的 id 也照出（不静默吞）", () => {
	resetDeprecationWarnings();
	const lines = [];
	const write = (line) => lines.push(line);
	assert.equal(warnDeprecated("env:PI_MAILBOX_DIR", { write }), true, "未登记 id：也必须出一条（返回 true 表示写了）");
	assert.equal(lines.length, 1, "未登记 id 仍必须出一条（含「未登记，属实现缺陷」）");
	assert.match(lines[0], /未登记/);
	const id = DEPRECATION_IDS[0];
	assert.equal(warnDeprecated(id, { write }), true);
	assert.equal(warnDeprecated(id, { write }), false, "同进程同 id 第二次不再出");
	assert.equal(lines.length, 2);
	assert.ok(lines[1].includes(id) && lines[1].includes("移除"), "文案必须带 id 与移除版本");
	assert.ok(deprecationText(id).includes(DEPRECATIONS[0].replace), "文案必须给出替代方案");
});

test("旧 env 别名已删除：不再影响根解析，也不再有对应弃用项", () => {
	assert.equal(DEPRECATION_IDS.includes("env:PI_AUTO_MAILBOX_DIR"), false);
	assert.equal(DEPRECATION_IDS.includes("env:PI_WECHAT_MAILBOX"), false);
	const home = process.env.HOME;
	assert.equal(mailboxRoot({ HOME: home, PI_AUTO_MAILBOX_DIR: "/tmp/mba" }), mailboxRoot({ HOME: home }), "旧名 PI_AUTO_MAILBOX_DIR 被忽略");
	assert.equal(mailboxRoot({ HOME: home, PI_WECHAT_MAILBOX: "/tmp/mbw" }), mailboxRoot({ HOME: home }), "旧名 PI_WECHAT_MAILBOX 被忽略");
	assert.equal(mailboxRoot({ HOME: home, PI_MAILBOX_DIR: "/tmp/mbn", PI_AUTO_MAILBOX_DIR: "/tmp/mba" }), "/tmp/mbn", "正式名仍生效");
});

test("旧 .delivering 名（无认领 pid）命中时警告一次，且仍按老口径放回", () => {
	resetDeprecationWarnings();
	const root = mkdtempSync(join(tmpdir(), "pi-mailbox-dep-"));
	try {
		const dir = join(root, "424242");
		mkdirSync(dir, { recursive: true });
		const old = join(dir, "1-abc.json.delivering");
		writeFileSync(old, JSON.stringify({ text: "x" }));
		const past = new Date(Date.now() - DELIVERING_STALE_MS - 60_000);
		utimesSync(old, past, past);
		const before = deprecationWarned("format:delivering-without-pid");
		const result = collectInboxGarbage(root, Date.now(), () => false);
		assert.equal(before, false);
		assert.equal(deprecationWarned("format:delivering-without-pid"), true, "旧格式兼容读必须报警告");
		assert.equal(result.requeued, 1, "本版仍要放回（弃用 ≠ 现在改行为）");
		assert.ok(fs.existsSync(join(dir, "1-abc.json")), "放回后的名字是新写方格式");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
