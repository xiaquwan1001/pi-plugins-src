// 状态机纯函数门禁：忙时登记、重复请求去重、settled 只兑现一次。
import assert from "node:assert/strict";
import test from "node:test";

import { enqueue, IDLE, isPending, takeOnSettle } from "../src/queue.ts";

test("初始状态没有待办", () => {
	assert.equal(isPending(IDLE), false);
	assert.deepEqual(takeOnSettle(IDLE), { state: IDLE, outcome: "none" });
});

test("忙时登记 → queued，留下一次待办", () => {
	const r = enqueue(IDLE);
	assert.equal(r.outcome, "queued");
	assert.equal(isPending(r.state), true);
});

test("重复请求去重：第二次只回 already-queued，状态原样返回", () => {
	const first = enqueue(IDLE);
	const second = enqueue(first.state);
	assert.equal(first.outcome, "queued");
	assert.equal(second.outcome, "already-queued");
	assert.equal(second.state, first.state);
});

test("settled 兑现：pending 时 fire 一次，随后不再 fire", () => {
	const queued = enqueue(IDLE);
	const first = takeOnSettle(queued.state);
	const second = takeOnSettle(first.state);
	assert.equal(first.outcome, "fire");
	assert.equal(second.outcome, "none");
	assert.deepEqual(first.state, IDLE);
	assert.deepEqual(second.state, IDLE);
});

test("fire 之后重新登记仍然有效（下一次请求另算一次）", () => {
	const queued = enqueue(IDLE);
	const fired = takeOnSettle(queued.state);
	const again = enqueue(fired.state);
	assert.equal(again.outcome, "queued");
	assert.equal(takeOnSettle(again.state).outcome, "fire");
});
