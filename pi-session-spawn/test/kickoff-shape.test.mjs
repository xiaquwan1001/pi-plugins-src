// brief 形状（PLAN §2.4 / §7 A11）：v1 的 kickoff **就是调用方给的原文**，
// `【pi:handoff:kickoff】 # <goal>` 头由 hub 自己拼。本包不拼任何标签 —— 逐字断言 body.brief。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { kickoffText } from "../src/policy.mjs";
import { spawn } from "../src/spawn-api.mjs";
import { longBrief, makeIsolation, startFakeHub } from "./helpers.mjs";

function makeCwd(root) {
	const dir = path.join(root, "project");
	fs.mkdirSync(dir, { recursive: true });
	return fs.realpathSync(dir);
}

test("kickoffText 原样返回 brief（不拼标签、不拼工作域）", () => {
	const brief = "第一条：读 PLAN。\n第二条：写用例。";
	assert.equal(kickoffText({ source: "cli", goal: "把 B 包接好", kickoff: brief }), brief);
	assert.equal(kickoffText({ kickoff: "  leading spaces kept  " }), "  leading spaces kept  ");
	assert.equal(kickoffText({}), "");
});

test("A11 brief 原样进 body：没有本地标签，goal 只走 body.goal", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const brief = `${longBrief("the mailbox lane")}\n\n验收：npm test -w pi-mailbox`;
		const result = await spawn({ cwd, kickoff: brief, source: "cli", goal: "接好 B 包" }, { env });
		assert.equal(result.ok, true);

		const posted = hub.requests.find((request) => request.method === "POST");
		assert.equal(posted.body.brief, brief, "逐字原文");
		assert.equal(
			posted.body.brief.includes("【pi:session-spawn"),
			false,
			"v1 不再自带标签（头由 hub 拼）",
		);
		assert.equal(posted.body.goal, "接好 B 包");
		// 工作域由调用方自己写进 brief：没有 `[--- 工作域：…]` 尾注。
		assert.equal(posted.body.brief.includes("[--- 工作域"), false);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});
