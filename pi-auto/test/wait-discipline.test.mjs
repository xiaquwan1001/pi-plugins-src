// 轮内 `sleep` 探针（wait-discipline lane，2026-12-12）。
//
// 现象依据（已核实）：netease-mini-player 会话已经用 `auto_bg` 起了长命令（完成通知照样送达），
// 同轮又排 `sleep 240; tail -4 /tmp/ci-verify.log` —— 白占 4 分 43 秒，一 abort 就全废；
// 2026-12-05 limbus 那次 113 min 里 110 min 是 `bash sleep 1500`。
//
// 这里钉两件事：① 判据只认「独立成句的 sleep ≥60 s」；② 本会话已有等待件时**拒掉**这次白等，
// 没有等待件时只提醒一次（不拦，脚本内含 sleep 的合理等待不归本包管）。
import assert from "node:assert/strict";
import test from "node:test";

import { createHost } from "./helpers.mjs";
import { BLOCKING_SLEEP_MIN_SECONDS, blockingSleepSeconds, sleepVerdict } from "../src/policy/wait-discipline.ts";

test("判据：只认独立成句的 sleep，取最长的一段，≥60 s 才算阻塞等待", () => {
	assert.equal(blockingSleepSeconds("tail -4 /tmp/x.log"), null);
	assert.equal(blockingSleepSeconds("echo sleep 300"), null, "嵌在参数里不算");
	assert.equal(blockingSleepSeconds("f() { sleep 300; }"), null, "嵌在函数体里不算（不是本轮在等）");
	assert.equal(blockingSleepSeconds("sleep 30"), 30);
	assert.equal(blockingSleepSeconds("sleep 2m"), 120);
	assert.equal(blockingSleepSeconds("sleep 240; tail -4 /tmp/ci-verify.log; date +%H:%M"), 240);
	assert.equal(blockingSleepSeconds("cd /tmp && sleep 90 && cat out.log"), 90);
	assert.equal(blockingSleepSeconds("sleep 5\nsleep 120"), 120, "多段取最长");
	assert.equal(blockingSleepSeconds("timeout -k 5 30 sleep 120"), 120);
	assert.equal(sleepVerdict("sleep 30", true), null, "不到 60 s 不管");
	assert.equal(BLOCKING_SLEEP_MIN_SECONDS, 60);
});

test("没有等待件时只提醒一次，第二次不再刷（不拦调用）", async () => {
	const h = createHost();
	try {
		await h.boot({ reason: "startup" });
		const first = await h.emit("tool_call", { toolCallId: "c1", toolName: "bash", input: { command: "sleep 240; tail -4 /tmp/x.log" } });
		assert.equal(first[0], undefined, "没有等待件 ⇒ 不 block");
		assert.equal(h.notifies.filter((n) => /轮内 sleep 240 s/.test(n.text)).length, 1, "只提醒一次");
		assert.match(h.audit(), /"kind":"wait-discipline","blocked":false/);

		await h.emit("tool_call", { toolCallId: "c2", toolName: "bash", input: { command: "sleep 300" } });
		assert.equal(h.notifies.filter((n) => /轮内 sleep/.test(n.text)).length, 1, "同一会话不重复刷同一条");
	} finally {
		h.cleanup();
	}
});

test("已有等待件（auto_bg / auto_timer）时拒掉轮内 sleep：白等不产生任何收益", async () => {
	const h = createHost();
	try {
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等 CI" });
		const res = await h.emit("tool_call", { toolCallId: "c1", toolName: "bash", input: { command: "sleep 240; tail -4 /tmp/ci-verify.log" } });
		assert.equal(res[0]?.block, true, "已有计时器在等 ⇒ 必须拒");
		assert.match(String(res[0]?.reason), /拒绝这次轮内 sleep 240 s/);
		assert.match(String(res[0]?.reason), /auto_timer/);
		assert.match(h.audit(), /"kind":"wait-discipline","blocked":true/);
		assert.equal(h.notifies.filter((n) => /轮内 sleep/.test(n.text)).length, 0, "拦下来就够了，不再另外刷提醒");
	} finally {
		h.cleanup();
	}
});

test("其它工具与短 sleep 一律放行（探针不误伤）", async () => {
	const h = createHost();
	try {
		await h.boot({ reason: "startup" });
		await h.callTool("auto_timer", { action: "set", after: "2h", note: "等 CI" });
		const other = await h.emit("tool_call", { toolCallId: "c1", toolName: "read", input: { path: "sleep 240" } });
		assert.equal(other[0], undefined);
		const short = await h.emit("tool_call", { toolCallId: "c2", toolName: "bash", input: { command: "sleep 3; cat x" } });
		assert.equal(short[0], undefined, "<60 s 的轮询不拦");
	} finally {
		h.cleanup();
	}
});

test("早收工提示：裸 off 且上下文远低于交接线时说一句；到线/带 next 时不说", async () => {
	const h = createHost();
	try {
		await h.boot({ reason: "startup" });
		h.setPercent(10);
		const early = await h.callTool("auto_switch", { action: "off" });
		assert.match(early.content[0].text, /上下文实测只 10\.0%（交接线 35%）/);

		h.setPercent(36);
		const atLine = await h.callTool("auto_switch", { action: "off" });
		assert.doesNotMatch(atLine.content[0].text, /上下文实测只/, "到线才交接，不该再劝继续做");

		h.setPercent(10);
		const withNext = await h.callTool("auto_switch", { action: "off", next: "下一批：跑 CI", todo: "REPORT.md §3" });
		assert.doesNotMatch(withNext.content[0].text, /上下文实测只/, "off 带 next = 合法的提前收工");
	} finally {
		h.cleanup();
	}
});

test("交接提醒文案显式说明「自动注入、别自估」（机器读口径）", async () => {
	const { handoffNudgeText } = await import("../src/policy/handoff-policy.ts");
	const text = handoffNudgeText(40, 35, 1);
	assert.match(text, /自动注入/);
	assert.match(text, /自估百分比不作数/);
});
