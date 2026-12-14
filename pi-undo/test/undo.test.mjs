// 栈式撤销门禁：核心诉求是「连按 /undo 能逐级回退」，所以这里直接驱动扩展的
// 命令 handler，用假 SessionManager 模拟 leaf 移动，断言每一次弹出的文本与 leaf。
// 纯函数层（findLastUserEntry / resolveUndoStep）另有独立断言。
//
// 假宿主的导航语义必须与真宿主一致（dist/core/agent-session.js）：
//   resolveTreeNavigationTarget：user 条目 → newLeafId = parentId；其它 → 自己的 id
//   no-op 判定：targetId === oldLeafId && newLeafId === targetId（user 目标永不成立）
//   newLeafId === null → resetLeaf() + _refreshFinalizedContext()
// 只有这样，「首条消息」与「文件末条正是该 user 消息」两条用例才是在测真行为。
import assert from "node:assert/strict";
import test from "node:test";

import { extractText, findLastUserEntry, resolveUndoStep } from "../src/undo.ts";

const user = (id, parentId, text) => ({ type: "message", id, parentId, message: { role: "user", content: text } });
const assistant = (id, parentId, text) => ({ type: "message", id, parentId, message: { role: "assistant", content: [{ type: "text", text }] } });

/** 假 session：append-only entries + leaf 指针；getBranch 从 leaf 回溯到根 */
function makeSession(entries) {
	const state = { entries: [...entries], leaf: entries.length ? entries[entries.length - 1].id : null, navCalls: [], memory: null };
	let pinSeq = 0;
	const byId = () => new Map(state.entries.map((e) => [e.id, e]));
	const sm = {
		getSessionId: () => "sid-1",
		getLeafId: () => state.leaf,
		getBranch: () => {
			const map = byId();
			const out = [];
			let cur = state.leaf;
			while (cur) {
				const e = map.get(cur);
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
	/** 宿主 _refreshFinalizedContext() 的最小模型：当前分支上的消息文本 */
	const projectMessages = () => sm.getBranch().filter((e) => e.type === "message").map((e) => extractText(e.message.content));
	state.memory = projectMessages();
	return { state, sm, projectMessages };
}

async function boot({ entries, editor = "", idle = true, pending = false }) {
	const mod = await import(`../extensions/undo.ts?t=${Date.now()}-${Math.random()}`);
	const { state, sm, projectMessages } = makeSession(entries);
	const callOrder = [];
	// 宿主 navigateTree 的语义（见文件头注释）
	const navigateTree = async (targetId) => {
		const target = state.entries.find((e) => e.id === targetId);
		if (!target) throw new Error(`Entry ${targetId} not found`);
		const newLeafId = target.type === "message" && target.message?.role === "user" ? target.parentId : target.id;
		if (targetId === state.leaf && newLeafId === targetId) return { cancelled: false }; // 宿主 no-op 早退
		state.navCalls.push({ targetId, newLeafId, oldLeafId: state.leaf });
		state.leaf = newLeafId; // newLeafId === null 就是宿主的 resetLeaf()
		state.memory = projectMessages(); // 宿主 _refreshFinalizedContext()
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
	const clock = { idle };
	const ctx = {
		hasUI: true,
		mode: "tui",
		cwd: "/tmp/project",
		ui,
		sessionManager: sm,
		isIdle: () => clock.idle,
		hasPendingMessages: () => pending,
		abort: () => {
			callOrder.push("abort");
			clock.idle = true;
		},
		waitForIdle: async () => {
			callOrder.push("waitForIdle");
		},
		navigateTree,
	};
	return { state, ui, ctx, commands, shortcuts, handlers, appended, callOrder, navigateTree: (id) => navigateTree(id) };
}

const run = (env) => env.commands.undo.handler("", env.ctx);

/** 哨兵的 parent = 导航落点（pin 自己成了新 leaf） */
const pinAt = (env, id) => env.state.entries.find((e) => e.id === id).parentId;

test("纯函数：extractText 只拼 text 段", () => {
	assert.equal(extractText("hi"), "hi");
	assert.equal(extractText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]), "ab");
	assert.equal(extractText(undefined), "");
});

test("纯函数：findLastUserEntry 跳过助手/哨兵/空文本", () => {
	const branch = [user("u1", null, "one"), assistant("a1", "u1", "ok"), { type: "custom", id: "p1", parentId: "a1" }, user("u2", "p1", "  ")];
	assert.equal(findLastUserEntry(branch).entryId, "u1");
});

test("纯函数：导航目标恒为该 user 条目自身（不需要 leaf 特判）", () => {
	const found = { entryId: "u2", parentId: "a1", text: "two" };
	assert.deepEqual(resolveUndoStep(found), { kind: "navigate", targetId: "u2" });
	// 首条消息（parentId=null）：宿主自己 resetLeaf，扩展仍只交条目 id
	assert.deepEqual(resolveUndoStep({ entryId: "u1", parentId: null, text: "one" }), { kind: "navigate", targetId: "u1" });
});

test("正常撤销：leaf 移到该 user 条目的 parent，文本进编辑器", async () => {
	const env = await boot({
		entries: [user("u1", null, "第一句"), assistant("a1", "u1", "r1"), user("u2", "a1", "第二句"), assistant("a2", "u2", "r2")],
	});
	await run(env);
	assert.deepEqual(env.state.navCalls, [{ targetId: "u2", newLeafId: "a1", oldLeafId: "a2" }]);
	assert.equal(pinAt(env, env.state.leaf), "a1");
	assert.equal(env.ui.text, "第二句");
	assert.deepEqual(env.state.memory, ["第一句", "r1"]);
	assert.deepEqual(env.appended, [{ type: "pi-undo-pin", data: { v: 1, at: "a1" } }]);
});

test("栈式：连按 /undo 逐级回退到每条 user 消息之前", async () => {
	const env = await boot({
		entries: [user("u1", null, "第一句"), assistant("a1", "u1", "r1"), user("u2", "a1", "第二句"), assistant("a2", "u2", "r2")],
	});
	await run(env);
	assert.equal(env.ui.text, "第二句");
	assert.equal(pinAt(env, env.state.leaf), "a1");
	assert.equal(env.appended.length, 1);

	// 关键：编辑器里是上次撤销的回填物，不算草稿，必须允许再撤
	await run(env);
	assert.equal(env.ui.text, "第一句");
	assert.equal(env.appended.length, 2);
	assert.equal(pinAt(env, env.state.leaf), null); // u1 无 parent ⇒ 宿主 resetLeaf 回空分支

	// 已到顶：不再导航，只提示（pin 之后分支上已无 user 消息）
	const leafAtTop = env.state.leaf;
	await run(env);
	assert.equal(env.state.leaf, leafAtTop);
	assert.equal(env.appended.length, 2);
	assert.match(env.ui.notices.at(-1).msg, /No message to undo/);
});

test("首条消息：target 是该 user 条目，宿主走 null 路径且内存视图清空、不再复活", async () => {
	const env = await boot({ entries: [user("u1", null, "唯一一句"), assistant("a1", "u1", "r1")] });
	await run(env);
	// 扩展交的是条目自身 id（不是 parent，也不是 reset-root 分支）
	assert.deepEqual(env.state.navCalls, [{ targetId: "u1", newLeafId: null, oldLeafId: "a1" }]);
	assert.deepEqual(env.state.memory, []); // _refreshFinalizedContext 的等价物：空上下文
	assert.equal(env.ui.text, "唯一一句");
	assert.deepEqual(env.appended, [{ type: "pi-undo-pin", data: { v: 1, at: null } }]);
	assert.equal(pinAt(env, env.state.leaf), null);

	// 再按：leaf 挂在 null 上的哨兵，分支里没有 user 消息 ⇒ 不复活、不重复落哨兵
	await run(env);
	assert.equal(env.appended.length, 1);
	assert.match(env.ui.notices.at(-1).msg, /No message to undo/);
	assert.equal(findLastUserEntry(env.ctx.sessionManager.getBranch()), null);
});

test("崩溃 resume：文件末条正是该 user 消息时仍然真的移动 leaf", async () => {
	// 上一轮 prompt 提交后进程崩了：文件末条是 u2，leaf 就是 u2（没有助手回复）
	const env = await boot({ entries: [user("u1", null, "第一句"), assistant("a1", "u1", "r1"), user("u2", "a1", "第二句")] });
	assert.equal(env.ctx.sessionManager.getLeafId(), "u2");
	await run(env);
	assert.deepEqual(env.state.navCalls, [{ targetId: "u2", newLeafId: "a1", oldLeafId: "u2" }]);
	assert.equal(pinAt(env, env.state.leaf), "a1");
	assert.equal(env.ui.text, "第二句");
	// 哨兵把分支终点钉在 a1：resume 从文件末条重建 leaf 时不会复活 u2
	assert.equal(env.state.entries.at(-1).type, "custom");
	assert.equal(findLastUserEntry(env.ctx.sessionManager.getBranch()).entryId, "u1");
});

test("草稿守卫：用户自己敲的内容不许被覆盖，也不落哨兵", async () => {
	const env = await boot({
		entries: [user("u1", null, "第一句"), assistant("a1", "u1", "r1")],
		editor: "我自己在写的字",
	});
	await run(env);
	assert.equal(env.state.leaf, "a1"); // 未导航
	assert.deepEqual(env.state.navCalls, []);
	assert.equal(env.appended.length, 0); // 未落哨兵
	assert.match(env.ui.notices.at(-1).msg, /Editor has draft/);
});

test("哨兵只在真正移动后写：导航被取消时什么都不改", async () => {
	const env = await boot({ entries: [user("u1", null, "第一句"), assistant("a1", "u1", "r1")] });
	env.ctx.navigateTree = async () => ({ cancelled: true }); // session_before_tree 被别的扩展取消
	await run(env);
	assert.equal(env.state.leaf, "a1");
	assert.equal(env.appended.length, 0);
	assert.match(env.ui.notices.at(-1).msg, /did not take effect/);
});

test("队列待发：交给 alt+up，不动会话", async () => {
	const env = await boot({ entries: [user("u1", null, "第一句")], pending: true });
	await run(env);
	assert.equal(env.state.leaf, "u1");
	assert.deepEqual(env.state.navCalls, []);
	assert.match(env.ui.notices.at(-1).msg, /alt\+up/);
});

test("执行中：先 abort 再 waitForIdle，然后才导航", async () => {
	const env = await boot({ entries: [user("u1", null, "第一句"), assistant("a1", "u1", "r1")], idle: false });
	await run(env);
	assert.deepEqual(env.callOrder, ["abort", "waitForIdle"]);
	assert.equal(env.ui.text, "第一句");
	assert.equal(env.state.navCalls.length, 1);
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
