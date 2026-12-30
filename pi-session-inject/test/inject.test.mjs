// pi-session-inject 库面（src/inject.mjs）判据：选项规范化、调用形状、返回值透传、命令通道、stale 判据。
import assert from "node:assert/strict";
import test from "node:test";

test("continuationDraft preserves earlier drafts without synthesizing user input", () => {
	const prior = Object.freeze([{ type: "custom", customType: "other" }]);
	assert.deepEqual(continuationDraft(prior, "guard", "finish"), {
		entries: [...prior, { type: "custom_message", customType: "guard", content: "finish", display: true }],
		continue: true,
	});
	for (const args of [[null, "guard", "ok"], [[], "", "ok"], [[], "guard", " "]]) {
		assert.throws(() => continuationDraft(...args), TypeError);
	}
});

import {
	COMMAND_PREFIX,
	DELIVER_MODES,
	INJECT_API_VERSION,
	continuationDraft,
	injectCommand,
	injectPluginWake,
	injectUserMessage,
	isStaleContextError,
	normalizeInjectOptions,
	tryInjectUserMessage,
} from "../src/inject.mjs";

test("plugin wakes use visible custom messages and return the host result without user fallback", () => {
	const result = Promise.resolve();
	const target = {
		sendMessage(message, options) {
			assert.deepEqual(message, { customType: "notice", content: "done", display: true });
			assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
			return result;
		},
		sendUserMessage: assert.fail,
	};
	assert.equal(injectPluginWake(target, "notice", "done"), result);
	assert.throws(() => injectPluginWake(target, "notice", "done", "nextTurn"), TypeError);
	assert.throws(() => injectPluginWake({ sendUserMessage: assert.fail }, "notice", "done"), TypeError);
});

/** 记录每次 sendUserMessage 调用的参数个数与实参，并按给定返回值返回。 */
function makeTarget(returnValue) {
	const calls = [];
	return {
		calls,
		sendUserMessage(...args) {
			calls.push(args);
			return returnValue;
		},
	};
}

test("常量与接口版本按锁定值导出，DELIVER_MODES 已冻结", () => {
	assert.equal(INJECT_API_VERSION, 1);
	assert.deepEqual(DELIVER_MODES, ["steer", "followUp"]);
	assert.ok(Object.isFrozen(DELIVER_MODES));
	assert.equal(COMMAND_PREFIX, "/");
});

test("normalizeInjectOptions 空选项一律返回 undefined", () => {
	assert.equal(normalizeInjectOptions(undefined), undefined);
	assert.equal(normalizeInjectOptions(null), undefined);
	assert.equal(normalizeInjectOptions({}), undefined);
	assert.equal(normalizeInjectOptions({ unknownOnly: 123 }), undefined);
});

test("normalizeInjectOptions 保留合法键并忽略未知键，返回新对象而非调用方引用", () => {
	const single = normalizeInjectOptions({ deliverAs: "steer" });
	assert.deepEqual(single, { deliverAs: "steer" });

	const both = normalizeInjectOptions({
		deliverAs: "followUp",
		expandPromptTemplates: false,
		futureHostField: "ignored",
	});
	assert.deepEqual(both, { deliverAs: "followUp", expandPromptTemplates: false });

	const input = { deliverAs: "steer" };
	const normalized = normalizeInjectOptions(input);
	assert.notEqual(normalized, input, "结果必须是新对象");
	assert.deepEqual(input, { deliverAs: "steer" }, "输入不被改写");
	normalized.deliverAs = "followUp";
	assert.equal(input.deliverAs, "steer", "结果与输入不共享引用");
});

test("normalizeInjectOptions 阴性样本：非法 deliverAs 必抛 TypeError（不静默默认）", () => {
	for (const bad of ["now", "", "Steer", "steer ", null, 0, false, ["steer"]]) {
		assert.throws(
			() => normalizeInjectOptions({ deliverAs: bad }),
			TypeError,
			`deliverAs=${JSON.stringify(bad)} 必须抛 TypeError`,
		);
	}
});

test("normalizeInjectOptions 阴性样本：非法 expandPromptTemplates 必抛 TypeError", () => {
	for (const bad of ["true", 1, 0, null, {}]) {
		assert.throws(
			() => normalizeInjectOptions({ expandPromptTemplates: bad }),
			TypeError,
			`expandPromptTemplates=${JSON.stringify(bad)} 必须抛 TypeError`,
		);
	}
});

test("normalizeInjectOptions 阴性样本：非对象 options 必抛 TypeError", () => {
	for (const bad of ["steer", 42, true, ["steer"]]) {
		assert.throws(() => normalizeInjectOptions(bad), TypeError);
	}
});

test("injectUserMessage 无有效选项时用单参数调用，content 原样透传", () => {
	const target = makeTarget("ret-1");
	const content = { text: "hello", attachments: [{ path: "/tmp/a" }] };
	const out = injectUserMessage(target, content);
	assert.equal(out, "ret-1");
	assert.equal(target.calls.length, 1);
	assert.equal(target.calls[0].length, 1, "规范化选项为 undefined 时必须单参数");
	assert.equal(target.calls[0][0], content, "content 原样透传（同一引用，不改写）");

	assert.equal(injectUserMessage(target, "plain", {}), "ret-1");
	assert.equal(target.calls[1].length, 1, "空对象选项同样走单参数");
	assert.equal(injectUserMessage(target, "plain", { unknownOnly: 1 }), "ret-1");
	assert.equal(target.calls[2].length, 1, "只有未知键也走单参数");
});

test("injectUserMessage 有有效选项时用双参数调用，且传规范化后的新对象", () => {
	const target = makeTarget(undefined);
	const options = { deliverAs: "steer", unknown: true };
	const out = injectUserMessage(target, "hi", options);
	assert.equal(out, undefined);
	assert.equal(target.calls[0].length, 2, "有效选项必须双参数");
	assert.equal(target.calls[0][0], "hi");
	assert.deepEqual(target.calls[0][1], { deliverAs: "steer" });
	assert.notEqual(target.calls[0][1], options, "传给宿主的是裁剪后的新对象");
});

test("injectUserMessage 原样透传 thenable 返回值（不 await、不探测）", () => {
	let thenCalled = false;
	const thenable = {
		then() {
			thenCalled = true;
		},
	};
	const target = makeTarget(thenable);
	const out = injectUserMessage(target, "hi", { deliverAs: "followUp" });
	assert.equal(out, thenable, "返回宿主原对象");
	assert.equal(thenCalled, false, "本库不触发 then（不 await）");
});

test("injectUserMessage 阴性样本：空/坏 target 必抛 TypeError", () => {
	for (const bad of [undefined, null, {}, { sendUserMessage: "nope" }, { sendUserMessage: null }]) {
		assert.throws(() => injectUserMessage(bad, "hi"), TypeError, "缺 sendUserMessage 必须 fail-fast");
	}
});

test("injectUserMessage 阴性样本：非法选项在调用宿主前抛 TypeError", () => {
	const target = makeTarget(undefined);
	assert.throws(() => injectUserMessage(target, "hi", { deliverAs: "bogus" }), TypeError);
	assert.equal(target.calls.length, 0, "校验失败不得调用宿主");
});

test("tryInjectUserMessage 成功时返回 {ok:true,result}，thenable 原样放进 result 且不吞", () => {
	let thenCalled = false;
	const thenable = {
		then() {
			thenCalled = true;
			return this;
		},
	};
	const target = makeTarget(thenable);
	const out = tryInjectUserMessage(target, "hi", { deliverAs: "steer" });
	assert.equal(out.ok, true);
	assert.equal(out.result, thenable);
	assert.equal(thenCalled, false, "不得 await/触发 thenable");
});

test("tryInjectUserMessage 只接同步抛错：捕获宿主同步异常并原样带回 error", () => {
	const boom = new Error("sync boom");
	const target = {
		sendUserMessage() {
			throw boom;
		},
	};
	const out = tryInjectUserMessage(target, "hi");
	assert.equal(out.ok, false);
	assert.equal(out.error, boom, "返回同一个 error 实例");

	const badTarget = tryInjectUserMessage(null, "hi");
	assert.equal(badTarget.ok, false);
	assert.ok(badTarget.error instanceof TypeError, "坏 target 的同步校验错也被包装");
});

test("injectCommand 强制 expandPromptTemplates=true，并保留合法 deliverAs", () => {
	const target = makeTarget("done");
	assert.equal(injectCommand(target, "/echo hi"), "done");
	assert.equal(target.calls[0].length, 2);
	assert.equal(target.calls[0][0], "/echo hi");
	assert.deepEqual(target.calls[0][1], { expandPromptTemplates: true });

	injectCommand(target, "/handoff-new", { deliverAs: "followUp" });
	assert.deepEqual(target.calls[1][1], { deliverAs: "followUp", expandPromptTemplates: true });

	injectCommand(target, "/undo", { expandPromptTemplates: true });
	assert.deepEqual(target.calls[2][1], { expandPromptTemplates: true });
});

test("injectCommand 阴性样本：显式 expandPromptTemplates=false 必抛 TypeError", () => {
	const target = makeTarget(undefined);
	assert.throws(() => injectCommand(target, "/echo", { expandPromptTemplates: false }), TypeError);
	assert.equal(target.calls.length, 0, "拒绝时不得调用宿主");
});

test("injectCommand 阴性样本：非 / 命令名必抛 TypeError", () => {
	const target = makeTarget(undefined);
	for (const bad of ["hello", "", "/", " /echo", "echo /x", 123, null, undefined]) {
		assert.throws(() => injectCommand(target, bad), TypeError, `command=${JSON.stringify(bad)} 必须抛 TypeError`);
	}
	assert.equal(target.calls.length, 0, "非法命令名不得调用宿主");
});

test("injectCommand 阴性样本：非法 deliverAs 与坏 target 必抛 TypeError", () => {
	assert.throws(() => injectCommand(makeTarget(undefined), "/echo", { deliverAs: "nope" }), TypeError);
	assert.throws(() => injectCommand(null, "/echo"), TypeError);
	assert.throws(() => injectCommand({}, "/echo"), TypeError);
});

test("isStaleContextError 正/负样本按逐字同式判据", () => {
	assert.equal(isStaleContextError(new Error("stale after session replacement or reload")), true);
	assert.equal(isStaleContextError("Session STALE AFTER SESSION REPLACEMENT OR RELOAD: pid mismatch"), true);
	assert.equal(isStaleContextError("wrapper: Stale after session replacement or reload"), true);

	assert.equal(isStaleContextError(new Error("unrelated failure")), false);
	assert.equal(isStaleContextError("stale after session"), false);
	assert.equal(isStaleContextError(""), false);
	assert.equal(isStaleContextError(undefined), false);
	assert.equal(isStaleContextError(null), false);
	assert.equal(isStaleContextError({ message: "nothing" }), false);
});
