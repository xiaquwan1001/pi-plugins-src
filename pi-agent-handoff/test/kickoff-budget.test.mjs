// 交接 kickoff 的**固定开销**预算：新会话第一条消息 = 来源标签 + goal + brief + 尾巴。
//
// brief 是任务本体（自包含，本来就长），但标签与尾巴是每条交接都一样的固定开销。
// 2026-12-12 之前尾巴是一段 500 字符的英文说明（哪些东西跟着换了会话）—— 现在压到 ~90 字符，
// 且只用中文讲这个新会话**新遇到的事实**；brief 怎么写、收工口径归 AGENTS.md 与技能。
import assert from "node:assert/strict";
import test from "node:test";

const { buildKickoff } = await import("../src/brief.ts");

/** 空 brief、无 goal ⇒ 剩下的就是纯固定开销。 */
const TAIL_BUDGET = 110;

test(`kickoff 固定开销（标签+尾巴）≤ ${TAIL_BUDGET} 字符`, () => {
	const bare = buildKickoff("", undefined);
	assert.ok(bare.length <= TAIL_BUDGET, `现 ${bare.length} 字符 > 预算 ${TAIL_BUDGET}`);
	assert.match(bare, /^【pi:handoff:kickoff】/);
	assert.match(bare, /后台计时器\/后台命令随本进程存活/, "跨会话存活口径这条事实必须留着");
});

test("kickoff 尾巴不再写 brief 口径/英文说明（阴性对照：旧版必超预算）", () => {
	const legacyTail =
		"\n\n---\n(This session was created by a handoff from the previous session; the brief above is the task. " +
		"If you need more autonomous rounds, keep the auto switch on yourself (`auto_switch`). Disk-backed timers " +
		"and background commands (pi-auto `auto_timer` / `auto_bg`) live in the process under the same pid, so they " +
		"survive the swap and can still wake you; foreground commands and subagent bindings ended with the previous " +
		"session.)";
	assert.ok(legacyTail.length > TAIL_BUDGET);
	const bare = buildKickoff("", undefined);
	assert.doesNotMatch(bare, /This session was created by a handoff/);
	assert.doesNotMatch(bare, /brief is too short/i);
});
