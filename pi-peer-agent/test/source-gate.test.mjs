import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	UNATTENDED_SOURCES,
	allowWorkspace,
	parseAllowDocument,
	resolveAllowFile,
	sourceAllowed,
} from "../src/spawn/allow.mjs";

function tmpDir(t, label = "peer-source-gate-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("来源闸与无值守来源词表", () => {
	assert.deepEqual(UNATTENDED_SOURCES, ["mailbox", "auto", "handoff"]);
	for (const fn of [parseAllowDocument, allowWorkspace, resolveAllowFile, sourceAllowed]) {
		assert.equal(typeof fn, "function");
	}
});

test("parseAllowDocument 合法文档：条目 enabled 缺省 true、显式 false 保留", () => {
	const parsed = parseAllowDocument({
		version: 1,
		defaultEnabled: true,
		workspaces: [
			{ path: "/a", enabled: false },
			{ path: "/b" },
		],
	});
	assert.equal(parsed.defaultEnabled, true);
	assert.deepEqual(parsed.workspaces, { "/a": false, "/b": true });
	assert.equal(parsed.problem, undefined);
	assert.equal(Object.prototype.hasOwnProperty.call(parsed, "problem"), false);
});

test("成功时精确 deepEqual 无 problem 键；workspaces 缺省 = 空表（合法）", () => {
	assert.deepEqual(parseAllowDocument({ version: 1, defaultEnabled: false }), { defaultEnabled: false, workspaces: {} });
	const parsed = parseAllowDocument({ version: 1, defaultEnabled: true, workspaces: [] });
	assert.deepEqual(parsed, { defaultEnabled: true, workspaces: {} });
	assert.deepEqual(Object.keys(parsed).sort(), ["defaultEnabled", "workspaces"]);
});

test("parseAllowDocument 空文档 / 非对象：allow-version 与 allow-not-object 码", () => {
	for (const bad of [null, undefined, [], "x", 1, true]) {
		const parsed = parseAllowDocument(bad);
		assert.equal(parsed.problem, "allow-not-object", String(bad));
		assert.equal(parsed.defaultEnabled, false);
		assert.deepEqual(parsed.workspaces, {});
	}
	assert.equal(parseAllowDocument({}).problem, "allow-version");
	assert.equal(parseAllowDocument({ version: 2, defaultEnabled: true, workspaces: [] }).problem, "allow-version");
	assert.equal(parseAllowDocument({ defaultEnabled: true, workspaces: [] }).problem, "allow-version");
});

test("parseAllowDocument schema 非法：defaultEnabled / workspaces 类型错误各自带码", () => {
	assert.equal(parseAllowDocument({ version: 1, defaultEnabled: "yes" }).problem, "allow-default-not-bool");
	assert.equal(parseAllowDocument({ version: 1, defaultEnabled: false, workspaces: {} }).problem, "allow-workspaces-not-list");
	assert.equal(parseAllowDocument({ version: 1, defaultEnabled: false, workspaces: "x" }).problem, "allow-workspaces-not-list");
});

test("parseAllowDocument 条目非法：非对象 / 空路径 / enabled 非布尔各带码", () => {
	const base = { version: 1, defaultEnabled: true };
	assert.equal(parseAllowDocument({ ...base, workspaces: [null] }).problem, "allow-entry-not-object");
	assert.equal(parseAllowDocument({ ...base, workspaces: [[]] }).problem, "allow-entry-not-object");
	assert.equal(parseAllowDocument({ ...base, workspaces: [{ path: "" }] }).problem, "allow-entry-path");
	assert.equal(parseAllowDocument({ ...base, workspaces: [{ path: "   " }] }).problem, "allow-entry-path");
	assert.equal(parseAllowDocument({ ...base, workspaces: [{ path: 7 }] }).problem, "allow-entry-path");
	assert.equal(parseAllowDocument({ ...base, workspaces: [{ path: "/x", enabled: "yes" }] }).problem, "allow-entry-enabled");
});

test("parseAllowDocument 失败一律 fail-closed：defaultEnabled=false、workspaces={} 且带 problem", () => {
	const badDocs = [
		null,
		[],
		{ version: 2, defaultEnabled: true, workspaces: [] },
		{ version: 1, defaultEnabled: "yes" },
		{ version: 1, defaultEnabled: false, workspaces: {} },
		{ version: 1, defaultEnabled: false, workspaces: [{ path: "" }] },
		{ version: 1, defaultEnabled: false, workspaces: [{ path: "/x", enabled: "yes" }] },
	];
	for (const bad of badDocs) {
		const parsed = parseAllowDocument(bad);
		assert.equal(parsed.defaultEnabled, false, JSON.stringify(bad));
		assert.deepEqual(parsed.workspaces, {});
		assert.ok(parsed.problem);
		assert.equal(typeof parsed.problem, "string");
	}
});

test("parseAllowDocument workspaces 相对路径/原始串按原样作键（不做规范化/realpath）", () => {
	const parsed = parseAllowDocument({
		version: 1,
		defaultEnabled: false,
		workspaces: [
			{ path: "relative/proj", enabled: true },
			{ path: "./dot/proj/", enabled: true },
		],
	});
	assert.deepEqual(parsed.workspaces, { "relative/proj": true, "./dot/proj/": true });
	assert.equal(parsed.problem, undefined);
});

test("allowWorkspace：条目优先，否则 defaultEnabled；空 cwd 一律 false", () => {
	const allow = { defaultEnabled: true, workspaces: { "/a": false, "/b": true } };
	assert.equal(allowWorkspace(allow, "/a"), false);
	assert.equal(allowWorkspace(allow, "/b"), true);
	assert.equal(allowWorkspace(allow, "/c"), true);
	assert.equal(allowWorkspace({ defaultEnabled: false, workspaces: { "/a": true } }, "/a"), true);
	assert.equal(allowWorkspace({ defaultEnabled: false, workspaces: { "/a": true } }, "/b"), false);
	assert.equal(allowWorkspace({ defaultEnabled: true, workspaces: {} }, ""), false);
	assert.equal(allowWorkspace({ defaultEnabled: true, workspaces: {} }, undefined), false);
	// 路径不相等（尾斜杠/未展开）不匹配，走 defaultEnabled
	assert.equal(allowWorkspace(allow, "/b/"), true);
	assert.equal(allowWorkspace({ defaultEnabled: false, workspaces: { "/b": true } }, "/b/"), false);
});

test("allowWorkspace 不做 realpath（调用方负责），符号链接路径需由调用方 realpath 后匹配", (t) => {
	const dir = tmpDir(t);
	const real = path.join(dir, "real-project");
	fs.mkdirSync(real);
	const link = path.join(dir, "link-project");
	fs.symlinkSync(real, link, "dir");
	const realpath = fs.realpathSync(link);
	assert.notEqual(realpath, link);

	const allowByReal = { defaultEnabled: false, workspaces: { [realpath]: true } };
	// 本库按传入串原样比较：未 realpath 的链接路径不匹配。
	assert.equal(allowWorkspace(allowByReal, link), false);
	// 调用方先 realpath 后匹配。
	assert.equal(allowWorkspace(allowByReal, realpath), true);
});

test("sourceAllowed：非无值守来源放行，无值守来源要 explicitAllow 或白名单", () => {
	assert.equal(sourceAllowed({ source: "tool" }), true);
	assert.equal(sourceAllowed({ source: "cli" }), true);
	assert.equal(sourceAllowed({ source: "unknown-source" }), true);
	for (const source of UNATTENDED_SOURCES) {
		assert.equal(sourceAllowed({ source }), false);
		assert.equal(sourceAllowed({ source, explicitAllow: true }), true);
		assert.equal(sourceAllowed({ source, allow: { defaultEnabled: true, workspaces: {} }, cwdReal: "/c" }), true);
		assert.equal(
			sourceAllowed({ source, allow: { defaultEnabled: false, workspaces: { "/c": true } }, cwdReal: "/c" }),
			true,
		);
		assert.equal(
			sourceAllowed({ source, allow: { defaultEnabled: false, workspaces: { "/c": false } }, cwdReal: "/c" }),
			false,
		);
	}
	// explicitAllow:false 不等价 true；allow 缺省按全关。
	assert.equal(sourceAllowed({ source: "auto", explicitAllow: false, allow: { defaultEnabled: true, workspaces: {} }, cwdReal: "" }), false);
});

test("resolveAllowFile 默认路径：PI_CODING_AGENT_DIR/state/auto/takeover/allow.json", () => {
	const env = { PI_CODING_AGENT_DIR: "/custom/agent" };
	assert.equal(resolveAllowFile(env), path.join("/custom/agent", "state", "auto", "takeover", "allow.json"));
	assert.equal(
		resolveAllowFile({ PI_CODING_AGENT_DIR: "  /trimmed/agent  " }),
		path.join("/trimmed/agent", "state", "auto", "takeover", "allow.json"),
	);
	// PI_CODING_AGENT_DIR 空白按未设 ⇒ <HOME>/.pi/agent
	assert.equal(
		resolveAllowFile({ PI_CODING_AGENT_DIR: "   ", HOME: "/home/user" }),
		"/home/user/.pi/agent/state/auto/takeover/allow.json",
	);
	assert.equal(resolveAllowFile({}), `${os.homedir()}/.pi/agent/state/auto/takeover/allow.json`);
});

test("resolveAllowFile：PI_AUTO_AGENT_STATE 覆盖默认 auto 根（trim 后非空）", () => {
	assert.equal(
		resolveAllowFile({ PI_AUTO_AGENT_STATE: "/auto/root", PI_CODING_AGENT_DIR: "/ignored/agent" }),
		path.join("/auto/root", "takeover", "allow.json"),
	);
	assert.equal(
		resolveAllowFile({ PI_AUTO_AGENT_STATE: "  /trimmed/auto  " }),
		path.join("/trimmed/auto", "takeover", "allow.json"),
	);
	assert.equal(
		resolveAllowFile({ PI_AUTO_AGENT_STATE: "   ", PI_CODING_AGENT_DIR: "/custom/agent" }),
		path.join("/custom/agent", "state", "auto", "takeover", "allow.json"),
	);
});

test("Peer 只读 PI_SPAWN_ALLOW_FILE，不读 PI_TASKBOARD_ALLOW_FILE", () => {
	const env = { PI_TASKBOARD_ALLOW_FILE: "/tb/allow.json", PI_AUTO_AGENT_STATE: "/auto/root" };
	const fallback = path.join("/auto/root", "takeover", "allow.json");
	assert.equal(resolveAllowFile(env), fallback);
	assert.equal(resolveAllowFile({ ...env, PI_SPAWN_ALLOW_FILE: "   " }), fallback);
	assert.equal(resolveAllowFile({ ...env, PI_SPAWN_ALLOW_FILE: " /spawn/allow.json " }), "/spawn/allow.json");
});

test("resolveAllowFile 显式路径展开：~ / ~/x / ~user / 相对路径原样保留", () => {
	const env = { HOME: "/home/user" };
	assert.equal(resolveAllowFile({ ...env, PI_SPAWN_ALLOW_FILE: "~" }), "/home/user");
	assert.equal(resolveAllowFile({ ...env, PI_SPAWN_ALLOW_FILE: "~/allow.json" }), "/home/user/allow.json");
	assert.equal(resolveAllowFile({ ...env, PI_SPAWN_ALLOW_FILE: "~other/x.json" }), "~other/x.json");
	assert.equal(resolveAllowFile({ ...env, PI_SPAWN_ALLOW_FILE: "rel/allow.json" }), "rel/allow.json");
	assert.equal(resolveAllowFile({ ...env, PI_SPAWN_ALLOW_FILE: "./a/allow.json" }), "./a/allow.json");
	// HOME 空白/缺省 ⇒ os.homedir()
	assert.equal(
		resolveAllowFile({ HOME: "   ", PI_SPAWN_ALLOW_FILE: "~/allow.json" }),
		path.join(os.homedir(), "allow.json"),
	);
	assert.equal(resolveAllowFile({ PI_SPAWN_ALLOW_FILE: "~/allow.json" }), path.join(os.homedir(), "allow.json"));
});

test("resolveAllowFile 总是返回字符串（显式路径不做存在性检查/解析）", () => {
	for (const env of [{}, { PI_SPAWN_ALLOW_FILE: "/nope/missing.json" }, { PI_TASKBOARD_ALLOW_FILE: "relative.json" }]) {
		const resolved = resolveAllowFile(env);
		assert.equal(typeof resolved, "string");
		assert.ok(resolved.length > 0);
	}
});
