// L3「等待件按会话归属」的会话侧判据（拆分后留在 pi-auto）：换会话回灌 / 开关 / 归属策略矩阵。
// 计时器与后台命令的归属用例已随 units 迁到 pi-auto-timer/test 与 pi-auto-bg/test。
import assert from "node:assert/strict";
import test from "node:test";

import { inheritPolicyFor } from "../src/units/session/start.ts";
import { createHost } from "./helpers.mjs";

test("⑪ off 之后 /new 关闭归零、/reload 保留 off（修「off 后 reload 变 on」）", async () => {
	// 第一段：off 的会话被 /new 换掉 ⇒ 新会话按默认开关（on），预算从 0 起算。
	const a = createHost({ sessionId: "s1" });
	await a.boot({ reason: "startup" });
	await a.callTool("auto_switch", { action: "off" });
	await a.shutdown("new");
	const b = createHost({ dir: a.dir, sessionId: "s2", cwd: "/tmp" });
	try {
		await b.boot({ reason: "new" });
		assert.equal(b.state().keepAlive, true, "新会话回到默认开关（off 不该被 /new 带走）");
		assert.equal(b.state().idleNudges, undefined, "新会话不继承上一会话的 idle 预算");
		assert.match(b.audit(), /"kind":"session-start".*"sessionId":"s2"/);
	} finally {
		b.cleanup();
	}

	// 第二段：off 的会话被 /reload 换实例 ⇒ off 必须留着（旧实现在 shutdown 里 removeState，reload 后变 on）。
	const c = createHost({ sessionId: "s1" });
	await c.boot({ reason: "startup" });
	await c.callTool("auto_switch", { action: "off" });
	await c.shutdown("reload");
	const d = createHost({ dir: c.dir, sessionId: "s1" });
	try {
		await d.boot({ reason: "reload" });
		assert.equal(d.state().keepAlive, false, "同一个会话换实例：off 是会话的账，不能丢");
		assert.ok(!d.state().idleDueAt, "off 会话不许排 idle");
		assert.match(d.audit(), /"kind":"skip","reason":"off-after-start"/);
	} finally {
		d.cleanup();
	}
});


test("inheritPolicyFor 策略矩阵：startup:none / reload,resume:own / fork:adopt / new(parent?):adopt|none / 未知:none", () => {
	assert.equal(inheritPolicyFor("startup"), "none");
	assert.equal(inheritPolicyFor("reload"), "own");
	assert.equal(inheritPolicyFor("resume"), "own");
	assert.equal(inheritPolicyFor("fork"), "adopt");
	assert.equal(inheritPolicyFor("fork", "/tmp/p.jsonl"), "adopt");
	assert.equal(inheritPolicyFor("new"), "none");
	assert.equal(inheritPolicyFor("new", ""), "none", "空串 = 没有血缘");
	assert.equal(inheritPolicyFor("new", "/tmp/p.jsonl"), "adopt");
	assert.equal(inheritPolicyFor("whatever"), "none", "未知 reason 一律保守");
});

