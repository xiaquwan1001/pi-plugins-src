// pi-source-gate：来源闸判据的单元测试。
//
// 覆盖迁移前两边实现的 3 处行为差异（详见 ASSESSMENT §1.7 / 专项 4）：
//   1. `parseAllowDocument` 失败时带 `problem` 码、成功时无 `problem` 键（精确 deepEqual 不多键）；
//   2. `allowWorkspace` 要求调用方已 realpath（本库不 realpath）；pump 侧薄适配负责 realpath 与剥 problem；
//   3. `resolveAllowFile` 的 `PI_SPAWN_ALLOW_FILE` > `PI_TASKBOARD_ALLOW_FILE` > 默认路径；
// 以及 schema 非法 / 未知版本 / 空文档 / 缺省值 / workspaces 相对路径 / 家目录展开 / 来源闸。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
	SOURCE_GATE_API_VERSION,
	UNATTENDED_SOURCES,
	allowWorkspace,
	parseAllowDocument,
	resolveAllowFile,
	sourceAllowed,
} from "../index.mjs";

function tmpDir(t, label = "pi-source-gate-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("导出面与常量锁定：SOURCE_GATE_API_VERSION=1、UNATTENDED_SOURCES 词表", () => {
	assert.equal(SOURCE_GATE_API_VERSION, 1);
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

test("差异 1：成功时精确 deepEqual 无 problem 键；workspaces 缺省 = 空表（合法）", () => {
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

test("差异 2：allowWorkspace 不做 realpath（调用方负责），符号链接路径需由调用方 realpath 后匹配", (t) => {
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

	// pump 的 workspaceAllowed 薄适配等价物：内部 realpathSync（失败保留原串）+ allowWorkspace。
	const pumpWorkspaceAllowed = (doc, cwd) => {
		let cwdReal = String(cwd ?? "");
		try {
			cwdReal = fs.realpathSync(cwdReal);
		} catch {
			/* 不可解析保持原串比较 */
		}
		return allowWorkspace(doc, cwdReal);
	};
	assert.equal(pumpWorkspaceAllowed(allowByReal, link), true);
	// cwd 不可 realpath（不存在）⇒ 保留原串：defaultEnabled 生效，白名单不匹配。
	assert.equal(pumpWorkspaceAllowed({ defaultEnabled: false, workspaces: { [realpath]: true } }, path.join(dir, "missing")), false);
	assert.equal(pumpWorkspaceAllowed({ defaultEnabled: true, workspaces: {} }, path.join(dir, "missing")), true);
});

test("差异 1（消费方适配）：剥掉 problem 后与 pump 精确形状一致，失败仍 fail-closed", () => {
	const slimParse = (doc) => {
		const { defaultEnabled, workspaces } = parseAllowDocument(doc);
		return { defaultEnabled, workspaces };
	};
	assert.deepEqual(slimParse({ defaultEnabled: true, workspaces: [] }), { defaultEnabled: false, workspaces: {} });
	assert.deepEqual(slimParse({ version: 1, defaultEnabled: true, workspaces: [{ path: "/x", enabled: "yes" }] }), {
		defaultEnabled: false,
		workspaces: {},
	});
	assert.deepEqual(slimParse({ version: 1, defaultEnabled: false, workspaces: [{ path: "/x" }] }), {
		defaultEnabled: false,
		workspaces: { "/x": true },
	});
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
		resolveAllowFile({ PI_CODING_AGENT_DIR: "   ", HOME: "/home/tester" }),
		path.join("/home/tester", ".pi", "agent", "state", "auto", "takeover", "allow.json"),
	);
	assert.equal(resolveAllowFile({}), path.join(os.homedir(), ".pi", "agent", "state", "auto", "takeover", "allow.json"));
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

test("差异 3：PI_SPAWN_ALLOW_FILE > PI_TASKBOARD_ALLOW_FILE > 默认路径", () => {
	const both = {
		PI_SPAWN_ALLOW_FILE: "/spawn/allow.json",
		PI_TASKBOARD_ALLOW_FILE: "/taskboard/allow.json",
		PI_AUTO_AGENT_STATE: "/auto/root",
	};
	assert.equal(resolveAllowFile(both), "/spawn/allow.json");
	// 空白 spawn 按未设，落到 taskboard 覆盖
	assert.equal(
		resolveAllowFile({ ...both, PI_SPAWN_ALLOW_FILE: "   " }),
		"/taskboard/allow.json",
	);
	// 只设 taskboard ⇒ 用它（默认行为）
	assert.equal(
		resolveAllowFile({ PI_TASKBOARD_ALLOW_FILE: " /tb/allow.json ", PI_AUTO_AGENT_STATE: "/auto/root" }),
		"/tb/allow.json",
	);
	// taskboardEnv:false 关闭 taskboard 层（peer 旧口径）
	assert.equal(
		resolveAllowFile({ PI_TASKBOARD_ALLOW_FILE: "/tb/allow.json", PI_AUTO_AGENT_STATE: "/auto/root" }, { taskboardEnv: false }),
		path.join("/auto/root", "takeover", "allow.json"),
	);
	assert.equal(
		resolveAllowFile(
			{ PI_SPAWN_ALLOW_FILE: "/spawn/allow.json", PI_TASKBOARD_ALLOW_FILE: "/tb/allow.json" },
			{ taskboardEnv: false },
		),
		"/spawn/allow.json",
	);
});

test("resolveAllowFile 显式路径展开：~ / ~/x / ~user / 相对路径原样保留", () => {
	const env = { HOME: "/home/tester" };
	assert.equal(resolveAllowFile({ ...env, PI_SPAWN_ALLOW_FILE: "~" }), "/home/tester");
	assert.equal(resolveAllowFile({ ...env, PI_SPAWN_ALLOW_FILE: "~/allow.json" }), "/home/tester/allow.json");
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
