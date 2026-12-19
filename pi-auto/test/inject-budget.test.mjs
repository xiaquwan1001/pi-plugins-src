// 注入正文的**字符预算**门禁：每条唤醒消息只写「标签 + 事实 + 一个下一步」。
//
// 为什么要有这条：注入是每轮都进上下文的高频文本，常驻规矩（不轮内 sleep / 不问不确认 / 收工 off /
// 交接线判据 / brief 怎么写）已经写在 AGENTS.md 与技能里，注入里再抄一遍等于每轮白烧 token。
// 2026-12-12 精简前 idle 轻推 180 字符、网关断流 188、交接提醒 237、交接 kickoff 尾巴 500+。
//
// 预算的取法：**只给纯函数的固定部分**（动态位如 errorText / note / 日志路径不计）；超了就红，
// 要放宽必须改这里的数字并在 CHANGELOG 写清为什么。判据自证：随便把一段文案改回旧版就必红。
import assert from "node:assert/strict";
import test from "node:test";

const { idleNudgeText, errorNudgeText } = await import("../src/units/session/idle.ts");
const { IDLE_RESUME_TEXT } = await import("../src/units/session/switch.ts");
const { nightText } = await import("../src/policy/reminder.ts");
const { handoffNudgeText, handoffUnavailableText, handoffNotifyText } = await import("../src/policy/handoff-policy.ts");
const { assembleBootBrief } = await import("../src/policy/boot-brief.ts");
const { loopText } = await import("../src/policy/loop.ts");

/** 固定部分（不传动态大字段）的字符上限。 */
const BUDGETS = {
	"auto.idle": 80,
	"auto.nudge.gateway": 95,
	"auto.nudge.generic": 90,
	"auto.resume": 65,
	"auto.nightly": 115,
	"auto.handoff": 160,
	// auto.handoff-escalate 的预算条目已删：stage 2 保留仅为契约兼容，evaluateHandoff 不再产出。
	"auto.handoff-unavailable": 135,
	"auto.handoff-notify(UI 一行)": 110,
	"auto.boot-brief(含 INBOX)": 130,
	"auto.boot-brief(INBOX+指针)": 220,
	"auto.loop": 110,
};

const CASES = {
	"auto.idle": () => idleNudgeText(1, 3, 5),
	"auto.nudge.gateway": () => errorNudgeText("x", 1, "gateway", "ECONNRESET"),
	"auto.nudge.generic": () => errorNudgeText("error", 1, "generic"),
	"auto.resume": () => IDLE_RESUME_TEXT,
	"auto.nightly": () => nightText(new Date(2026, 11, 12, 23, 30)),
	"auto.handoff": () => handoffNudgeText(52.3, 40, 1),
	// stage 2 不可达（evaluateHandoff 不再产出），不占注入预算条目。
	"auto.handoff-unavailable": () => handoffUnavailableText({ mode: "rpc", reason: "not-tui" }),
	"auto.handoff-notify(UI 一行)": () => handoffNotifyText(52.3, 40),
	"auto.boot-brief(含 INBOX)": () => assembleBootBrief({ inbox: "干活", pointers: [] }) ?? "",
	"auto.boot-brief(INBOX+指针)": () =>
		assembleBootBrief({
			inbox: "干活",
			pointers: [{ path: "docs/STATUS.md", lines: 20, text: "正文不内联".repeat(500) }],
		}) ?? "",
	"auto.loop": () => loopText(12),
};

for (const [name, make] of Object.entries(CASES)) {
	test(`注入预算：${name} ≤ ${BUDGETS[name]} 字符`, () => {
		const text = make();
		assert.ok(text.length > 0, "不许是空串（空注入是另一种 bug）");
		assert.ok(
			text.length <= BUDGETS[name],
			`${name} 现 ${text.length} 字符 > 预算 ${BUDGETS[name]}：注入只写「标签+事实+一个下一步」，常驻规矩归 AGENTS.md`,
		);
	});
}

test("注入预算：每条都带来源标签（人说的话与插件注入必须机械可分）", () => {
	for (const [name, make] of Object.entries(CASES)) {
		if (name.startsWith("auto.handoff-notify")) continue; // UI 一行，不进模型上下文
		if (name === "auto.loop") continue; // custom_message 续轮草稿按产品口径不带来源标签（非 nudge/wake）
		assert.match(make(), /^【pi:auto:[a-z-]+】/, `${name} 必须带来源标签`);
	}
});

test("注入预算：不开玩笑地兜底 —— 把 idle 文案改回旧版必红（阴性对照）", () => {
	const legacy =
		"【pi:auto:idle】 idle 轻推 1/3：本会话已经 idle 5 分钟，开关仍开。" +
		"还有自己能推进的活就接着做（不问、不等确认）；要等批次/CI 用 `auto_timer` / `auto_bg`，不要轮内 `sleep`；" +
		'确实做完或只剩人工/审批/环境门就 `auto_switch({action:"off", note:"…"})` 收工。';
	assert.ok(legacy.length > BUDGETS["auto.idle"], "旧版文案本来就该超预算（否则这条门禁没有判别力）");
});
