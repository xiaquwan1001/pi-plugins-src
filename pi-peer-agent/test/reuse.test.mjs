// A7 复用（PLAN §3-4 / §7 A7）：`reuseLive:true` 且该 cwd 有活会话 ⇒ 不建会话，
// 把 brief **文件指针**经 `mailbox-send` 投给该会话（全文归档在 state/session-spawn/briefs；
// mailbox 根的唯一写者是 pi-mailbox），返回 reused:true, kickoff:"delivered"。
//
// 本文件用 stub `mailbox-send`（`PI_SESSION_SPAWN_MAILBOX_BIN`）断言 argv，不写真实 inbox。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { spawn } from "../src/spawn-api.mjs";
import { deliverViaMailboxSend, pickReusablePeer, reuseDeliveryId } from "../src/state.mjs";
import { longBrief, makeIsolation, readAudit, startFakeHub } from "./helpers.mjs";

/** 在隔离根里放一个 stub `mailbox-send`：把 argv 逐行写进 calls.txt，退出码由 STUB_RC 控制。 */
function stubMailboxSend(root) {
	const bin = path.join(root, "stub-mailbox-send");
	const calls = path.join(root, "mailbox-calls.txt");
	fs.writeFileSync(
		bin,
		`#!/usr/bin/env bash\nexit="\${STUB_RC:-0}"\nprintf '%s\\n' "$@" >> ${JSON.stringify(calls)}\nprintf '===\\n' >> ${JSON.stringify(calls)}\nexit "$exit"\n`,
		{ mode: 0o755 },
	);
	return { bin, calls };
}

function readCalls(file) {
	try {
		return fs
			.readFileSync(file, "utf8")
			.split("===\n")
			.map((chunk) => chunk.trim())
			.filter(Boolean)
			.map((chunk) => chunk.split("\n"));
	} catch {
		return [];
	}
}

test("A7 reuseLive：经 mailbox-send 投给活会话，不发建会话请求", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	const stub = stubMailboxSend(iso.root);
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SESSION_SPAWN_MAILBOX_BIN: stub.bin };
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const now = Date.parse("2026-12-13T10:00:00Z");
		const presence = [
			{
				pid: 987654,
				cwd,
				heartbeatAt: new Date(now).toISOString(),
				busy: false,
				sessionId: "live-peer-1",
			},
		];

		const brief = longBrief("take this over");
		const result = await spawn(
			{ cwd, kickoff: brief, source: "cli", goal: "reuse it", reuseLive: true },
			{ env, now, presence },
		);
		assert.equal(result.ok, true);
		assert.equal(result.reused, true);
		assert.equal(result.kickoff, "delivered");
		assert.equal(result.sessionId, "live-peer-1");
		assert.equal(result.pid, 987654);
		assert.equal(hub.requests.length, 0, "复用路径连探活都不该发");

		const calls = readCalls(stub.calls);
		assert.equal(calls.length, 1, "mailbox-send 只该被调一次");
		assert.deepEqual(calls[0].slice(0, 2), ["--session-id", "live-peer-1"], "有 sessionId 时钉实例");
		assert.ok(!calls[0].includes("--pid"), "--pid/--session-id 互斥，不许同时传");
		assert.ok(calls[0].includes("--from"));
		const idAt = calls[0].indexOf("--id");
		assert.ok(idAt > 0, "复用投递必须带幂等 id");
		assert.ok(calls[0].includes("--pin"), "复用投递保留实例指纹（--pin）");
		assert.equal(calls[0].includes("--queue-if-offline"), false, "复用投递绝不排队");
		// stub 按行落 argv：指针正文含换行，`--` 分隔符之后拼回完整正文。
		const sep = calls[0].lastIndexOf("--");
		assert.ok(sep > idAt, "正文必须在 `--` 之后");
		const deliveredText = calls[0].slice(sep + 1).join("\n");
		assert.match(deliveredText, /^【交接进度文件】/, "复用投递同样是文件指针，不是预注入全文");
		assert.equal(deliveredText.includes(brief), false);
		const pointer = deliveredText.match(/^  (.+)$/m)?.[1];
		assert.ok(pointer && fs.existsSync(pointer), "指针文件在盘上");
		assert.ok(fs.readFileSync(pointer, "utf8").includes(brief));
		assert.equal(calls[0][idAt + 1], reuseDeliveryId({ sessionId: "live-peer-1", pid: 987654, text: deliveredText }));
		assert.ok(calls[0][idAt + 1].startsWith("peer-agent:reuse:sid:live-peer-1:"));
		assert.equal(result.briefFile, pointer);
		assert.equal(readAudit(env)[0].reused, true);
		assert.equal(readAudit(env)[0].kickoffMode, "pointer");

		// busy 的会话不是复用目标：没有可复用的 ⇒ 走正常建会话路径。
		const busy = await spawn(
			{ cwd, kickoff: longBrief("another"), source: "cli", reuseLive: true },
			{ env, now, presence: [{ ...presence[0], busy: true }] },
		);
		assert.equal(busy.ok, true);
		assert.equal(busy.reused, false);
		assert.ok(hub.requests.length > 0);
		assert.equal(readCalls(stub.calls).length, 1, "建会话路径不该再调 mailbox-send");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A7 复用判据对齐 taskboard：busy===false 必中；busy=true/缺失/子代理/异 cwd/self 必不中", () => {
	const iso = makeIsolation();
	try {
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const alias = path.join(path.dirname(cwd), ".", path.basename(cwd));
		const base = { pid: 987654, cwd, sessionId: "peer-1", sessionFile: path.join(cwd, "session.jsonl") };
		const pick = (peer, opts = { cwd }) => pickReusablePeer([peer], opts);
		assert.equal(pick({ ...base, busy: false })?.sessionId, "peer-1", "busy===false 是唯一空闲判据");
		assert.equal(pick({ ...base, cwd: alias, busy: false })?.sessionId, "peer-1", "同 cwd 按 realpath 比较");
		assert.equal(pick({ ...base, busy: true }), null, "busy:true 不算空闲");
		assert.equal(pick({ ...base, busy: undefined }), null, "busy:undefined 不算空闲");
		assert.equal(pick({ ...base }), null, "busy 字段缺失不算空闲");
		assert.equal(
			pick({ ...base, busy: false, sessionFile: "/x/subagent-artifacts/run-1/run-0/session.jsonl" }),
			null,
			"子代理 run 归档不是平级会话",
		);
		assert.equal(pick({ ...base, busy: false, cwd: path.join(iso.root, "other") }), null, "异 cwd 不命中");
		assert.equal(pick({ ...base, busy: false, self: true }), null, "本会话自己不命中");
		assert.equal(pick({ ...base, busy: false, boot: true }), null, "boot 自动化会话不命中");
		assert.equal(pick({ ...base, busy: false, bootSession: "boot-1" }), null, "bootSession 非空不命中");
		assert.equal(pick({ ...base, busy: false, pid: 0 }), null, "缺有效 pid 不命中");
		assert.equal(
			pickReusablePeer([{ ...base, busy: false }], { cwd, excludeSessionIds: new Set(["peer-1"]) }),
			null,
			"已排除的 sessionId 不命中",
		);
	} finally {
		iso.cleanup();
	}
});

test("A7 spawn 复用：异名同 realpath 命中；busy 缺失与子代理不命中（走正常建会话）", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	const stub = stubMailboxSend(iso.root);
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SESSION_SPAWN_MAILBOX_BIN: stub.bin };
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const alias = path.join(path.dirname(cwd), ".", path.basename(cwd));
		const now = Date.parse("2026-12-13T10:00:00Z");
		const heartbeatAt = new Date(now).toISOString();
		const reused = await spawn(
			{ cwd, kickoff: longBrief("alias cwd reuse"), source: "cli", reuseLive: true },
			{ env, now, presence: [{ pid: 987657, cwd: alias, heartbeatAt, busy: false, sessionId: "peer-alias" }] },
		);
		assert.equal(reused.ok, true);
		assert.equal(reused.reused, true);
		assert.equal(reused.sessionId, "peer-alias");
		assert.equal(hub.requests.length, 0);
		const calls = readCalls(stub.calls);
		assert.deepEqual(calls[0].slice(0, 2), ["--session-id", "peer-alias"]);

		for (const [label, peer] of [
			["busy 缺失", { pid: 987658, cwd, heartbeatAt, sessionId: "peer-nobusy" }],
			[
				"子代理归档",
				{
					pid: 987659,
					cwd,
					heartbeatAt,
					busy: false,
					sessionId: "peer-sub",
					sessionFile: path.join(cwd, "subagent-artifacts", "run-1", "run-0", "session.jsonl"),
				},
			],
		]) {
			const before = hub.requests.length;
			const result = await spawn(
				{ cwd, kickoff: longBrief(`not reusable: ${label}`), source: "cli", reuseLive: true },
				{ env, now, presence: [peer] },
			);
			assert.equal(result.ok, true, label);
			assert.equal(result.reused, false, `${label} 不命中复用，走建会话`);
			assert.ok(hub.requests.length > before, `${label} 应发建会话请求`);
		}
		assert.equal(readCalls(stub.calls).length, 1, "只有命中 aliased cwd 的那次调了 mailbox-send");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A7 deliverViaMailboxSend：无 sessionId 回退 --pid；同目标同正文幂等 id 稳定", () => {
	const iso = makeIsolation();
	const stub = stubMailboxSend(iso.root);
	try {
		const env = { ...iso.env, PI_SESSION_SPAWN_MAILBOX_BIN: stub.bin };
		const text = "same brief body ".repeat(4);
		const first = deliverViaMailboxSend({ text, pid: 4242, env });
		const second = deliverViaMailboxSend({ text, pid: 4242, env });
		assert.deepEqual(first, { ok: true });
		assert.deepEqual(second, { ok: true });
		const calls = readCalls(stub.calls);
		assert.equal(calls.length, 2);
		assert.deepEqual(calls[0].slice(0, 2), ["--pid", "4242"]);
		assert.deepEqual(calls[1], calls[0], "同目标同正文重试必须复用同一个幂等 id");
		const idAt = calls[0].indexOf("--id");
		assert.ok(idAt > 0 && calls[0][idAt + 1] === reuseDeliveryId({ pid: 4242, text }));
		const other = deliverViaMailboxSend({ text: `${text}!`, pid: 4242, env });
		assert.equal(other.ok, true);
		const third = readCalls(stub.calls)[2];
		assert.notEqual(third[third.indexOf("--id") + 1], calls[1][calls[1].indexOf("--id") + 1], "正文变了换 id");
	} finally {
		iso.cleanup();
	}
});

test("A7 阴性控制：mailbox-send 缺失 ⇒ mailbox_missing，不建会话、不写 audit", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	try {
		const env = { ...iso.env, PI_HUB_URL: hub.url, PI_SESSION_SPAWN_MAILBOX_BIN: path.join(iso.root, "nope") };
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const now = Date.parse("2026-12-13T10:00:00Z");
		const presence = [{ pid: 987655, cwd, heartbeatAt: new Date(now).toISOString(), busy: false, sessionId: "peer-x" }];
		const result = await spawn(
			{ cwd, kickoff: longBrief("nobody to deliver"), source: "cli", reuseLive: true },
			{ env, now, presence },
		);
		assert.equal(result.ok, false);
		assert.equal(result.reason, "mailbox_missing");
		assert.equal(hub.requests.length, 0, "复用失败不许退化成新建会话");
		assert.deepEqual(readAudit(env), [], "失败路径零写盘（不含 audit）");
	} finally {
		await hub.close();
		iso.cleanup();
	}
});

test("A7 阴性控制：mailbox-send 非 0 ⇒ mailbox_failed，不建会话", async () => {
	const iso = makeIsolation();
	const hub = await startFakeHub();
	const stub = stubMailboxSend(iso.root);
	try {
		const env = {
			...iso.env,
			PI_HUB_URL: hub.url,
			PI_SESSION_SPAWN_MAILBOX_BIN: stub.bin,
			STUB_RC: "3",
		};
		const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.root, "proj-")));
		const now = Date.parse("2026-12-13T10:00:00Z");
		const presence = [{ pid: 987656, cwd, heartbeatAt: new Date(now).toISOString(), busy: false, sessionId: "peer-y" }];
		const result = await spawn(
			{ cwd, kickoff: longBrief("delivery refused"), source: "cli", reuseLive: true },
			{ env, now, presence },
		);
		assert.equal(result.ok, false);
		assert.equal(result.reason, "mailbox_failed");
		assert.equal(hub.requests.length, 0);
		assert.deepEqual(readAudit(env), []);
	} finally {
		await hub.close();
		iso.cleanup();
	}
});
