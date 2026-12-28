import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { prepareKickoff } from "pi-plugin-kit";
import { formatPeers } from "../src/peer-preview.mjs";
import { briefsDir, peerSessionsInCwd } from "../src/state.mjs";
import { composeHubKickoff } from "../src/transports/hub.mjs";
import { makeIsolation } from "./helpers.mjs";

function fixture(t) {
	const { root: cwd, env, cleanup } = makeIsolation();
	t.after(cleanup);
	const sessionFile = path.join(cwd, "peer.jsonl");
	const peer = { pid: 2100000001, sessionId: "peer", sessionFile, cwd, busy: true };
	const header = { type: "session", id: "peer", cwd };
	const query = (record) => peerSessionsInCwd({
		cwd, env, presence: [peer], ledger: record ? [{ sessionId: "peer", ...record }] : [],
	})[0];
	const write = (...entries) => fs.writeFileSync(sessionFile, [header, ...entries].map((e) => JSON.stringify(e)).join("\n"));
	return { peer, cwd, env, sessionFile, header, query, write };
}

function message(id, parentId, content, role = "user") {
	return { type: "message", id, parentId, message: { role, content } };
}

test("任务短预览：限 64 码点，取活跃分支最近的用户正文，不带其他块、废弃分支、通知或尾半行", (t) => {
	const { query, write, sessionFile } = fixture(t);
	write(
		message("a", null, "旧输入"),
		message("b", "a", [
			{ type: "image", data: "忽略图片" }, { type: "thinking", text: "忽略思考" },
			{ type: "text", text: "\x1b[32m新任务\x1b[0m\n\t" }, { type: "text", text: "🦊".repeat(60) + "不可泄露" },
		]),
		message("c", "b", "废弃分支"),
		message("d", "b", "不显示汇报", "assistant"),
		message("e", "d", "忽略工具结果", "toolResult"),
		message("f", "e", "【pi:auto:timer】 不是任务"),
		message("g", "f", "<project_instructions>不要显示</project_instructions>"),
		{ type: "custom_message", id: "h", parentId: "g", content: "忽略自定义消息" },
	);
	fs.appendFileSync(sessionFile, '\n{"type":');
	const row = query({ goal: "最初目标" });
	assert.equal(row.taskSource, "user");
	assert.equal(row.taskPreview, `新任务 ${"🦊".repeat(59)}…`);
	assert.equal(Array.from(row.taskPreview).length, 64);
	assert.doesNotMatch(JSON.stringify(row), /忽略|泄露|废弃|汇报|不是任务/);
});

test("交接标题和归档：不展示指针路径或元数据，无 goal 才取 brief，后续输入优先", (t) => {
	const { query, write, env, cwd } = fixture(t);
	const brief = "从这里开始检查独立启动器。\n完成后跑回归。";
	const { briefFile, body, briefBytes } = prepareKickoff({ brief, briefDir: briefsDir(env) });
	const record = { briefFile, briefBytes };
	const kickoff = (goal) => message("a", null, composeHubKickoff({ cwd, goal, brief: body }));
	write(kickoff("做目标"));
	assert.equal(query().taskPreview, "做目标");
	write(kickoff());
	assert.equal(query().taskPreview, null, "绝不从消息本身解引用路径");
	assert.equal(query(record).taskSource, "brief");
	assert.equal(query(record).taskPreview, "从这里开始检查独立启动器。 完成后跑回归。");
	assert.equal(query({ ...record, goal: "账本目标" }).taskPreview, "账本目标");
	write(message("a", null, `【pi:mailbox】 ${body.replace(briefFile, "another.md")}`));
	assert.equal(query({ ...record, goal: "过时的目标" }).taskPreview, null);
	write(kickoff("做目标"), message("b", "a", "【pi:mailbox】 新任务"));
	assert.equal(query(record).taskPreview, "新任务");
	write(message("a", null, composeHubKickoff({ cwd, brief })));
	assert.equal(query().taskPreview, "从这里开始检查独立启动器。 完成后跑回归。");
});

test("没有可靠任务时留空：缺文件、头不符、fork 继承、无 sessionId、归档越界；不猜另一个会话", (t) => {
	const { peer, query, write, header, sessionFile, cwd } = fixture(t);
	assert.equal(query().taskPreview, null);
	header.id = "wrong";
	write(message("a", null, "他人任务"));
	assert.equal(query().taskPreview, null);
	Object.assign(header, { id: "peer", parentSession: "parent", timestamp: "2026-05-01T12:00:00Z" });
	write({ ...message("a", null, "继承的任务"), timestamp: "2026-04-01T12:00:00Z" });
	assert.equal(query().taskPreview, null);
	const file = path.join(cwd, "outside.md");
	fs.writeFileSync(file, "outside\n");
	assert.equal(query({ briefFile: file, briefBytes: 7 }).taskPreview, null);
	delete peer.sessionId;
	fs.writeFileSync(sessionFile, "not json");
	const row = query();
	assert.equal(row.taskSource, null);
	assert.doesNotMatch(formatPeers(cwd, [row]), /last_report/);
});

test("同目录也排除自己的另一进程、子代理归档、异目录；支持 gzip 和大文件尾窗", (t) => {
	const { cwd, env, peer, write, sessionFile, query } = fixture(t);
	write(message("a", null, "可读"));
	peer.sessionFile = `${sessionFile}.gz`;
	fs.writeFileSync(peer.sessionFile, gzipSync(fs.readFileSync(sessionFile)));
	const rows = peerSessionsInCwd({
		cwd, env, selfSessionId: "self", presence: [
			peer, { ...peer, pid: peer.pid + 1, sessionId: "self" },
			{ ...peer, pid: peer.pid + 2, sessionFile: path.join(cwd, "run-0", "session.jsonl") },
			{ ...peer, pid: peer.pid + 3, cwd: path.join(cwd, "nested") },
		],
	});
	assert.equal(rows.length, 1);
	assert.equal(rows[0].taskPreview, "可读");
	peer.sessionFile = sessionFile;
	fs.truncateSync(sessionFile, 9 * 1024 * 1024);
	fs.appendFileSync(sessionFile, `\n${JSON.stringify(message("b", "a", "窗口内的任务"))}\n`);
	assert.equal(query().taskPreview, "窗口内的任务");
});
