// 栈式撤销门禁：核心诉求是「连按 /undo 能逐级回退」，所以这里直接驱动扩展的
// 命令 handler，用假 SessionManager 模拟 leaf 移动，断言每一次弹出的文本与 leaf。
// 纯函数层（findLastUserEntry / resolveUndoStep）另有独立断言。
import assert from "node:assert/strict";
import test from "node:test";

import { extractText, findLastUserEntry, resolveUndoStep } from "../src/undo.ts";

const user = (id, parentId, text) => ({ type: "message", id, parentId, message: { role: "user", content: text } });
const assistant = (id, parentId, text) => ({ type: "message", id, parentId, message: { role: "assistant", content: [{ type: "text", text }] } });

/** 假 session：append-only entries + leaf 指针；getBranch 从 leaf 回溯到根 */
function makeSession(entries) {
	const state = { entries: [...entries], leaf: entries.length ? entries[entries.length - 1].id : null };
	let pinSeq = 0;
	const sm = {
		getSessionId: () => "sid-1",
		getLeafId: () => state.leaf,
		getBranch: () => {
			const byId = new Map(state.entries.map((e) => [e.id, e]));
			const out = [];
			let cur = state.leaf;
			while (cur) {
				const e = byId.get(cur);
				if (!e) break;
				out.unshift(e);
				cur = e.parentId;
			}
			return out;
		},
		appendPin: (type, data) => {
			const id = `pin-${++pinSeq}`;
			state.entries.push({ type: "custom", customType: type, id, parentId: state.leaf, data });
			state.leaf = id;
			return id;
		},
	};
	return { state, sm };
}

async function boot({ entries, editor = "", idle = true, pending = false }) {
	const mod = await import(`../extensions/undo.ts?t=${Date.now()}-${Math.random()}`);
	const { state, sm } = makeSession(entries);
	// 宿主的 user 目标特判：leaf 移到该 entry 的 parentId
	const navigateTree = async (targetId) => {
		const target = state.entries.find((e) => e.id === targetId);
		if (!target) throw new Error(`Entry ${targetId} not found`);
		if (targetId === state.leaf) return { cancelled: false };
		state.leaf = target.type === "message" && target.message?.role === "user" ? target.parentId : target.id;
		return { cancelled: false };
	};
	const ui = {
		text: editor,
		notices: [],
		notify(msg, level) {
			this.notices.push({ msg, level });
		},
		getEditorText() {
			return this.text;
		},
		setEditorText(t) {
			this.text = t;
		},
	};
	const handlers = {};
	const commands = {};
	const shortcuts = {};
	const appended = [];
	const pi = {
		on: (ev, cb) => {
			handlers[ev] = cb;
		},
		registerCommand: (name, def) => {
			commands[name] = def;
		},
		registerShortcut: (key, def) => {
			shortcuts[key] = def;
		},
		appendEntry: (type, data) => {
			appended.push({ type, data });
			sm.appendPin(type, data);
		},
		sendUserMessage: async () => undefined,
	};
	mod.default(pi);
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: "/tmp/project",
		ui,
		sessionManager: sm,
		isIdle: () => idle,
		hasPendingMessages: () => pending,
		abort: () => {
			throw new Error("abort should not be called in these cases");
		},
		waitForIdle: async () => undefined,
		navigateTree,
	};
	return { state, ui, ctx, commands, shortcuts, handlers, appended };
}

const run = (env) => env.commands.undo.handler("", env.ctx);

test("纯函数：extractText 只拼 text 段", () => {
	assert.equal(extractText("hi"), "hi");
	assert.equal(extractText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]), "ab");
	assert.equal(extractText(undefined), "");
});

test("纯函数：findLastUserEntry 跳过助手/哨兵/空文本", () => {
	const branch = [user("u1", null, "one"), assistant("a1", "u1", "ok"), { type: "custom", id: "p1", parentId: "a1" }, user("u2", "p1", "  ")];
	assert.equal(findLastUserEntry(branch).entryId, "u1");
});

test("纯函数：leaf 恰为目标时改导航 parent；首条则 reset-root", () => {
	const found = { entryId: "u2", parentId: "a1", text: "two" };
	assert.deepEqual(resolveUndoStep(found, "a2"), { kind: "navigate", targetId: "u2" });
	assert.deepEqual(resolveUndoStep(found, "u2"), { kind: "navigate", targetId: "a1" });
	assert.deepEqual(resolveUndoStep({ entryId: "u1", parentId: null, text: "one" }, "u1"), { kind: "reset-root" });
	assert.deepEqual(resolveUndoStep(found, undefined), { kind: "navigate", targetId: "u2" });
});

test("栈式：连按 /undo 逐级回退到每条 user 消息之前", async () => {
	const env = await boot({
		entries: [user("u1", null, "第一句"), assistant("a1", "u1", "r1"), user("u2", "a1", "第二句"), assistant("a2", "u2", "r2")],
	});
	// leaf 回退到 u2 的 parent，随后哨兵钉在该处成为新 leaf
	const leafOfPin = (id) => env.state.entries.find((e) => e.id === id).parentId;
	await run(env);
	assert.equal(env.ui.text, "第二句"); // 弹出的文本进编辑器
	assert.equal(leafOfPin(env.state.leaf), "a1");
	assert.deepEqual(env.appended, [{ type: "pi-undo-pin", data: { v: 1, at: "a1" } }]);

	// 关键：编辑器里是上次撤销的回填物，不算草稿，必须允许再撤
	await run(env);
	assert.equal(env.ui.text, "第一句");
	assert.equal(env.appended.length, 2);
	assert.equal(leafOfPin(env.state.leaf), null); // u1 无 parent ⇒ 回到空分支

	// 已到顶：不再导航，只提示
	const leafAtTop = env.state.leaf;
	await run(env);
	assert.equal(env.state.leaf, leafAtTop);
	assert.equal(env.appended.length, 2);
	assert.match(env.ui.notices.at(-1).msg, /No message to undo/);
});

test("草稿守卫：用户自己敲的内容不许被覆盖", async () => {
	const env = await boot({
		entries: [user("u1", null, "第一句"), assistant("a1", "u1", "r1")],
		editor: "我自己在写的字",
	});
	await run(env);
	assert.equal(env.state.leaf, "a1"); // 未导航
	assert.equal(env.appended.length, 0); // 未落哨兵
	assert.match(env.ui.notices.at(-1).msg, /Editor has draft/);
});

test("队列待发：交给 alt+up，不动会话；执行中也不在测试里 abort", async () => {
	const env = await boot({ entries: [user("u1", null, "第一句")], pending: true });
	await run(env);
	assert.equal(env.state.leaf, "u1");
	assert.match(env.ui.notices.at(-1).msg, /alt\+up/);
});

test("哨兵不进上下文：pin 是 custom 条目，findLastUserEntry 仍命中上一条 user", async () => {
	const env = await boot({ entries: [user("u1", null, "一"), assistant("a1", "u1", "r"), user("u2", "a1", "二")] });
	await run(env);
	const branch = env.ctx.sessionManager.getBranch();
	assert.equal(branch.at(-1).type, "custom");
	assert.equal(findLastUserEntry(branch).entryId, "u1");
});

test("快捷键委托 /undo（不直接跑 doUndo）", async () => {
	const env = await boot({ entries: [user("u1", null, "一")] });
	assert.equal(typeof env.shortcuts["alt+u"].handler, "function");
	assert.equal(env.commands.undo.handler.length, 2);
});

test("快捷键注册失败：不在 stderr 喊，session_start 用 ui.notify 说一次", async () => {
	const { default: undoExtension } = await import("../extensions/undo.ts");
	const events = {};
	const notes = [];
	const pi = {
		registerCommand: () => {},
		registerShortcut: () => {
			throw new Error("alt+u is taken");
		},
		on: (name, fn) => {
			(events[name] ??= []).push(fn);
		},
		appendEntry: () => {},
		sendUserMessage: () => {},
	};
	undoExtension(pi);
	const ctx = {
		sessionManager: { getSessionId: () => "sid" },
		ui: { notify: (message, level) => notes.push({ message, level }) },
	};
	for (const fn of events.session_start ?? []) await fn({}, ctx);
	assert.equal(notes.length, 1, "注册失败要在 session_start 提示一次");
	assert.match(notes[0].message, /alt\+u/);
	assert.equal(notes[0].level, "warning");
	for (const fn of events.session_start ?? []) await fn({}, ctx);
	assert.equal(notes.length, 1, "同一次失败只提示一次，不刷屏");
});
