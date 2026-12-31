// brief 形状（PLAN §2.4 / §7 A11 的统一文件指针口径）：
// 调用方给的 brief 全文归档成文件，body.brief 收到的是文件指针；`【pi:handoff:kickoff】 # <goal>`
// 头仍由 hub 自己拼（本包不拼标签）。与 pi-agent-handoff 共用 pi-plugin-kit 的 prepareKickoff。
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

test("A11 首轮 body 是文件指针：brief 全文落盘、正文不进 body，goal 只走 body.goal", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url };
		const cwd = makeCwd(iso.root);
		const brief = `${longBrief("the mailbox lane")}\n\n验收：npm test -w pi-mailbox`;
		const result = await spawn({ cwd, kickoff: brief, source: "cli", goal: "接好 B 包" }, { env });
		assert.equal(result.ok, true);

		const posted = hub.requests.find((request) => request.path.endsWith("/prompt"));
		assert.match(posted.body.text, /^【交接进度文件】/m);
		assert.equal(posted.body.text.includes(brief), false, "brief 正文不预注入首轮 token");
		assert.equal(posted.body.text.includes("npm test -w pi-mailbox"), false, "验收/待办也不抄进指针");
		const pointer = posted.body.text.match(/^  (.+)$/m)?.[1];
		assert.ok(pointer && fs.existsSync(pointer), "指针必须指向真的文件");
		assert.ok(fs.readFileSync(pointer, "utf8").includes(brief), "全文一个字不少地落在盘上");
		assert.equal(result.briefFile, pointer);
		assert.equal(result.kickoffMode, "pointer");
		assert.equal(
			posted.body.text.includes("【pi:session-spawn"),
			false,
			"v1 不再自带标签（头由 hub 拼）",
		);
		assert.match(posted.body.text, /目标：接好 B 包/);
		// 工作域由调用方自己写进 brief：没有 `[--- 工作域：…]` 尾注。
		assert.equal(posted.body.text.includes("[--- 工作域"), false);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("远端 hub 退回全文（本地文件路径对面读不到），与 handoff 退化口径一致", async () => {
	const iso = makeIsolation();
	try {
		const endpoint = { url: "http://hub.example.test:6768", token: "t", tokenSource: "PI_HUB_TOKEN" };
		const brief = longBrief("remote hub");
		const seen = [];
		const baseFetch = async (url, init) => {
			seen.push({ url, init });
			if (String(url).endsWith("/v1/sessions")) {
				return { ok: true, status: 201, text: async () => JSON.stringify({ session: { id: "sess-r" } }) };
			}
			if (String(url).endsWith("/v1/sessions/sess-r/prompt")) {
				return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
			}
			return { ok: true, status: 200, text: async () => JSON.stringify({ sessions: [] }) };
		};
		const env = { ...iso.env, PI_HUB_URL: endpoint.url, PI_HUB_TOKEN: "t" };
		const result = await spawn({ cwd: makeCwd(iso.root), kickoff: brief, source: "cli" }, { env, fetchImpl: baseFetch });
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.equal(result.kickoffMode, "full");
		const prompt = seen.find((r) => String(r.url).includes("/prompt"));
		assert.ok(prompt, "必须投 prompt");
		const body = JSON.parse(String(prompt.init.body));
		assert.ok(body.text.includes(brief), "远端 hub 发全文，指针路径对面读不到");
		assert.ok(result.briefFile, "full 模式也归档审计");
	} finally {
		iso.cleanup();
	}
});


test("A1 归档隔离：同 brief 在不同 canonical cwd 不覆盖，指针各自指向本目录归档", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub({ generic: true });
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_HUB_TOKEN: "narrow-token" };
		const dirA = path.join(iso.root, "proj-a");
		const dirB = path.join(iso.root, "proj-b");
		fs.mkdirSync(dirA, { recursive: true });
		fs.mkdirSync(dirB, { recursive: true });
		const brief = longBrief("same text different dirs");
		const first = await spawn({ cwd: dirA, kickoff: brief, source: "cli", goal: "g" }, { env });
		const second = await spawn({ cwd: dirB, kickoff: brief, source: "cli", goal: "g" }, { env });
		assert.equal(first.ok, true, JSON.stringify(first));
		assert.equal(second.ok, true, JSON.stringify(second));
		assert.ok(first.briefFile && second.briefFile);
		assert.notEqual(first.briefFile, second.briefFile, "同文不同目录不得共用归档文件");
		assert.match(fs.readFileSync(first.briefFile, "utf8"), new RegExp(`cwd: ${fs.realpathSync(dirA)}`));
		assert.match(fs.readFileSync(second.briefFile, "utf8"), new RegExp(`cwd: ${fs.realpathSync(dirB)}`));
		const promptTexts = hub.requests.filter((r) => r.method === "POST" && r.path.endsWith("/prompt")).map((r) => r.body.text);
		assert.equal(promptTexts.length, 2);
		assert.equal(promptTexts[0].includes(first.briefFile), true);
		assert.equal(promptTexts[1].includes(second.briefFile), true);
		const keys = hub.requests.filter((r) => r.method === "POST" && r.path === "/v1/sessions").map((r) => r.body.clientRequestId);
		assert.notEqual(keys[0], keys[1], "不同 canonical cwd 必须得到不同操作键");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});
