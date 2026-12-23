// 开机简报的注入字符预算 + 来源标签门禁（原在 pi-auto/test/inject-budget.test.mjs 与
// pi-auto/test/pi-auto.test.mjs 的标签契约表里；boot-brief 拆出后随它迁到新包）。
//
// 预算取法：**只给纯函数的固定部分**；超了就红，要放宽必须改数字并在 CHANGELOG 写清为什么。
import assert from "node:assert/strict";

import test from "node:test";

import { assembleBootBrief } from "../src/policy/boot-brief.ts";

const BUDGETS = {
	"auto.boot-brief(含 INBOX)": 130,
	"auto.boot-brief(INBOX+指针)": 220,
};

const CASES = {
	"auto.boot-brief(含 INBOX)": () => assembleBootBrief({ inbox: "干活", pointers: [] }) ?? "",
	"auto.boot-brief(INBOX+指针)": () =>
		assembleBootBrief({
			inbox: "干活",
			pointers: [{ path: "docs/STATUS.md", lines: 20, text: "正文不内联".repeat(500) }],
		}) ?? "",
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

test("来源标签：开机简报以 【pi:auto:boot】 开头（与 pi-auto 家族同一来源标签口径）", () => {
	const text = assembleBootBrief({ inbox: "开机待办：跑门禁", pointers: [] }) ?? "";
	assert.match(text, /^【pi:auto:boot】/);
});
