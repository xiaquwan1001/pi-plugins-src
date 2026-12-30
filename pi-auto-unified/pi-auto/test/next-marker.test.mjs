// 「收工但留下下一批」的显式意图 marker（PLAN `handoff-watcher-20261210` §1.1 冻结契约）：
// 写/清/列三件事 + 形状逐字段 + 「裸 off 不写」「shutdown 不删」两条阴性对照。
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";

import { createHost } from "./helpers.mjs";
import { autoRoot, bootConsumedRoot, nextMarkerPath, nextMarkerRoot, procStartTime } from "pi-auto-core";
import { clearNextMarker, listNextMarkers, writeNextMarker } from "../src/units/session/marker.ts";

const CWD = "/tmp/proj-marker";

function markerFile(cwd = CWD) {
	return nextMarkerPath(cwd);
}

function readMarker(cwd = CWD) {
	return JSON.parse(readFileSync(markerFile(cwd), "utf8"));
}

test("off + next 写出 marker：形状逐字段符合 §1.1，且 session_shutdown 不删", async () => {
	const h = createHost({ cwd: CWD });
	try {
		await h.boot();
		const res = await h.callTool("auto_switch", {
			action: "off",
			next: "跑 §2 的回归并回填读数",
			todo: "src/a.ts:12 + CHANGELOG",
			human: "等审批（不要在会话里重试）",
			note: "这批完，下一批在盘上",
		});
		assert.equal(res.details.marker?.next, "跑 §2 的回归并回填读数");

		const file = markerFile();
		assert.equal(file, join(autoRoot(), "next", `${createHash("sha256").update(CWD).digest("hex").slice(0, 8)}.json`));
		assert.ok(existsSync(file), "marker 落在 <state>/next/<cwd 短哈希>.json");

		const m = readMarker();
		assert.equal(m.version, 1);
		assert.match(m.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, "at 是 ISO 时刻（TTL 由 watcher 按它判）");
		assert.equal(m.pid, process.pid);
		assert.equal(m.procStart, procStartTime(), "procStart 与状态文件同口径（pid 复用不认错人）");
		assert.equal(m.sessionId, "sess-1");
		assert.equal(m.cwd, CWD);
		assert.equal(m.next, "跑 §2 的回归并回填读数");
		assert.equal(m.todo, "src/a.ts:12 + CHANGELOG");
		assert.equal(m.human, "等审批（不要在会话里重试）");
		assert.deepEqual(Object.keys(m).sort(), ["at", "cwd", "human", "next", "pid", "procStart", "sessionId", "todo", "version"]);

		// 收工退出：状态文件按老口径删掉，marker 必须留（它就是为了活过进程退出）
		await h.shutdown("quit");
		assert.equal(h.stateExists(), false);
		assert.ok(existsSync(file), "session_shutdown 不删 marker");
		assert.match(h.audit(), /"kind":"next-marker-write"/);
	} finally {
		h.cleanup();
	}
});

test("裸 off 不写 marker（阴性对照：真做完了就没有接手意图）", async () => {
	const h = createHost({ cwd: CWD });
	try {
		await h.boot();
		const res = await h.callTool("auto_switch", { action: "off", note: "真做完了" });
		assert.equal(res.details.marker, null);
		assert.equal(existsSync(markerFile()), false);
		assert.equal(listNextMarkers().length, 0);
	} finally {
		h.cleanup();
	}
});

test("同 cwd 的 on 成功 ⇒ 销掉 marker（不许给同一目录再开一个会话）", async () => {
	const h = createHost({ cwd: CWD });
	try {
		await h.boot();
		await h.callTool("auto_switch", { action: "off", next: "下一批" });
		assert.ok(existsSync(markerFile()));

		await h.callTool("auto_switch", { action: "on" });
		assert.equal(existsSync(markerFile()), false, "auto_switch on 清 marker");
		assert.match(h.audit(), /"kind":"next-marker-clear"/);

		// `/auto on` 是同一件事的另一条入口，也必须清（否则人手敲 on 之后 watcher 仍会双开）
		await h.callTool("auto_switch", { action: "off", next: "再下一批" });
		assert.ok(existsSync(markerFile()));
		await h.commands.auto.handler("on", h.ctx);
		assert.equal(existsSync(markerFile()), false, "/auto on 也清 marker");
	} finally {
		h.cleanup();
	}
});

test("handoff 成功 ⇒ 销掉 marker（这次交棒就是它的接手）", async () => {
	const h = createHost({ cwd: CWD, provider: {} });
	try {
		await h.boot();
		await h.callTool("auto_switch", { action: "off", next: "下一批" });
		assert.ok(existsSync(markerFile()));

		const r = await h.callTool("auto_switch", { action: "handoff", done: "做完 A", todo: "做 B" });
		assert.equal(r.details.markerCleared, true);
		assert.equal(existsSync(markerFile()), false, "交棒成功清 marker");
		// N5：交接路径只销不写 —— 写口仍然只有 `off+next`（这一次写入），不存在两份 marker
		const audit = h.audit();
		assert.equal((audit.match(/"kind":"next-marker-write"/g) ?? []).length, 1, "交接不写 marker");
		assert.equal(listNextMarkers().length, 0);
	} finally {
		h.cleanup();
	}
});

test("交棒被拒 ⇒ marker 留着继续等接手（没接手就不该销）", async () => {
	const h = createHost({ cwd: CWD, provider: { submit: () => ({ ok: false, reason: "old_busy" }) } });
	try {
		await h.boot();
		await h.callTool("auto_switch", { action: "off", next: "下一批" });
		const r = await h.callTool("auto_switch", { action: "handoff", done: "做完 A" });
		assert.equal(r.isError, true);
		assert.equal(r.details.markerCleared, undefined);
		assert.ok(existsSync(markerFile()), "交棒被拒 ⇒ marker 留着");
	} finally {
		h.cleanup();
	}
});

test("marker 模块：空白 next 不写、list 原样返回、无 marker 时 clear 是 no-op", () => {
	const h = createHost({ cwd: CWD });
	try {
		assert.equal(writeNextMarker({ cwd: CWD, next: "   " }), null, "空串/空白 = 没有下一批，不写盘");
		assert.equal(writeNextMarker({ cwd: CWD, next: "  收紧 §3 的 gate  " })?.next, "收紧 §3 的 gate", "next 去首尾空白后入库");
		assert.equal(existsSync(markerFile()), true);

		// 外部字段原样透出（消费方自己关心什么拿什么，本包不裁剪）
		writeFileSync(
			join(nextMarkerRoot(), "extra.json"),
			`${JSON.stringify({ version: 1, cwd: "/tmp/other", next: "x", owner: "lane-c" })}\n`,
		);
		const listed = listNextMarkers();
		assert.equal(listed.length, 2);
		assert.deepEqual(
			listed.find((m) => m.cwd === "/tmp/other"),
			{ version: 1, cwd: "/tmp/other", next: "x", owner: "lane-c" },
			"list 返回记录原样（TTL/消费判定归 watcher）",
		);

		assert.equal(clearNextMarker("/tmp/no-such-cwd"), false, "没有 marker 时 clear 不动盘、不写噪声审计");
		assert.equal(clearNextMarker(CWD), true);
		assert.equal(existsSync(markerFile()), false);
	} finally {
		h.cleanup();
	}
});

// ---------------------------------------------------------------- L2 P2：session_start 兑现 marker
// 交棒成功后不再由 switch 分支销 marker（入口唯一化后那条路径不是唯一入口）：同 cwd 换上新会话
// （`new` / `fork`）且开关还开着 = 盘上那份接手意图已经由这个会话兑现 ⇒ 入口销掉。`switch.ts` 的旧清理保留（幂等）。

test("session_start(new/fork) 且开关开着 ⇒ 销掉本 cwd 的 marker，落一条 next-marker-clear", async () => {
	const h = createHost({ cwd: CWD });
	try {
		await h.boot();
		writeNextMarker({ cwd: CWD, next: "下一批：跑回归" });
		await h.boot({ reason: "new" });
		assert.equal(existsSync(markerFile()), false, "new 换上了新会话 ⇒ 接手意图已兑现");
		assert.match(h.audit(), /"kind":"next-marker-clear"/);

		// fork 是同一件事（交棒出来的新会话两种 reason 都见得到）
		writeNextMarker({ cwd: CWD, next: "下一批：fork 那条线" });
		await h.boot({ reason: "fork" });
		assert.equal(existsSync(markerFile()), false);
	} finally {
		h.cleanup();
	}
});

test("无 marker 时 session_start(new) 静默（不写 next-marker-clear 噪声）", async () => {
	const h = createHost({ cwd: CWD });
	try {
		await h.boot();
		await h.boot({ reason: "new" });
		assert.equal(existsSync(markerFile()), false);
		assert.doesNotMatch(h.audit(), /"kind":"next-marker-clear"/);
	} finally {
		h.cleanup();
	}
});

test("阴性控制 N7：startup/reload 不动 marker；开关关着（keepAlive=false）也不动", async () => {
	const h = createHost({ cwd: CWD });
	try {
		await h.boot();
		for (const reason of ["startup", "reload", "resume"]) {
			writeNextMarker({ cwd: CWD, next: `下一批（${reason}）` });
			await h.boot({ reason });
			assert.ok(existsSync(markerFile()), `${reason} 不是「换了新会话」⇒ marker 留着给 watcher/续跑`);
		}
	} finally {
		h.cleanup();
	}
	const off = createHost({ cwd: CWD, on: false });
	try {
		await off.boot();
		writeNextMarker({ cwd: CWD, next: "下一批：等 ack" });
		await off.boot({ reason: "new" });
		assert.ok(existsSync(markerFile()), "收工状态的会话不认领接手意图");
	} finally {
		off.cleanup();
	}
});

test("session_shutdown 时存在 next marker ⇒ touch <state>/takeover/trigger（目录不存在则建，失败静默）", async () => {
	const h = createHost({ cwd: CWD });
	const trigger = join(autoRoot(), "takeover", "trigger");
	try {
		await h.boot();
		await h.callTool("auto_switch", { action: "off", next: "下一批：交给 watcher" });
		assert.equal(existsSync(trigger), false, "写 marker 本身不 touch trigger");
		await h.shutdown("quit");
		assert.ok(existsSync(trigger), "shutdown 且存在 next marker ⇒ touch 事件触发文件");
		assert.match(readFileSync(trigger, "utf8"), /^\d{4}-\d\d-\d\dT/);
	} finally {
		h.cleanup();
	}
});

test("没有 next marker 时 session_shutdown 不 touch trigger（开着/收工阴性对照）", async () => {
	const off = createHost({ cwd: CWD, on: false });
	try {
		await off.boot();
		await off.shutdown("quit");
		assert.equal(existsSync(join(autoRoot(), "takeover", "trigger")), false, "收工（keepAlive=false）但没有 marker：不 touch");
	} finally {
		off.cleanup();
	}
	const on = createHost({ cwd: CWD });
	try {
		await on.boot();
		await on.shutdown("quit");
		assert.equal(existsSync(join(autoRoot(), "takeover", "trigger")), false, "开着且没有 marker：不 touch");
	} finally {
		on.cleanup();
	}
});

test("marker 模块：touchTakeoverTrigger 失败静默（返回 false 不抛）", async () => {
	const { touchTakeoverTrigger } = await import("../src/units/session/marker.ts");
	// 把状态根设成不可建目录的位置（父路径是文件），必须静默返回 false。
	const file = join(tmpdir(), `pi-auto-trigger-blocker-${process.pid}`);
	writeFileSync(file, "x");
	const saved = process.env.PI_AUTO_AGENT_STATE;
	try {
		process.env.PI_AUTO_AGENT_STATE = file;
		assert.equal(touchTakeoverTrigger(), false, "写失败不抛、返回 false");
	} finally {
		if (saved === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = saved;
		rmSync(file, { force: true });
	}
});

test("marker v2 增量字段：只在实际传入时写出；旧调用键集与旧形状逐键一致", async () => {
	const h = createHost({ cwd: CWD });
	try {
		await h.boot();
		// 旧调用：不传新字段 ⇒ 键集只有 v1 的 9 个键（阴性对照由第一条用例与这里共同钉住）。
		await h.callTool("auto_switch", { action: "off", next: "旧调用" });
		assert.deepEqual(Object.keys(readMarker()).sort(), ["at", "cwd", "human", "next", "pid", "procStart", "sessionId", "todo", "version"]);

		// 带 checkpoints 调用：只多出实际传入的键。
		const res = await h.callTool("auto_switch", {
			action: "off",
			next: "带检查点的下一批",
			taskId: "t-42",
			checkpoints: [
				{ id: "c1", title: "K0 移植", status: "done", evidence: "reports/k0.md", commit: "abc1234", verifiedBy: "sess-1", at: "2026-12-19T05:00:00.000Z" },
				{ id: "c2", title: "K1 回归", status: "unverified" },
			],
		});
		assert.equal(res.details.marker?.taskId, "t-42");
		const m = readMarker();
		assert.deepEqual(Object.keys(m).sort(), [
			"at",
			"checkpoints",
			"cwd",
			"human",
			"next",
			"pid",
			"procStart",
			"sessionId",
			"taskId",
			"todo",
			"version",
		]);
		assert.equal(m.taskId, "t-42");
		assert.deepEqual(m.checkpoints, [
			{ id: "c1", title: "K0 移植", status: "done", evidence: "reports/k0.md", commit: "abc1234", verifiedBy: "sess-1", at: "2026-12-19T05:00:00.000Z" },
			{ id: "c2", title: "K1 回归", status: "unverified" },
		]);

		// 直接写口：attempt/stage/空 checkpoints 数组同样只在真的传入时出现。
		writeNextMarker({ cwd: CWD, next: "直接写口", taskId: "t-43", attempt: 2, stage: "verify", checkpoints: [] });
		const direct = readMarker();
		assert.equal(direct.attempt, 2);
		assert.equal(direct.stage, "verify");
		assert.equal(direct.taskId, "t-43");
		assert.deepEqual(direct.checkpoints, []);

		// 工具 schema 暴露 taskId / checkpoints（数组），description 不超长。
		const def = h.tools.auto_switch;
		assert.equal(def.parameters.properties.taskId.type, "string");
		assert.equal(def.parameters.properties.checkpoints.type, "array");
		const items = def.parameters.properties.checkpoints.items;
		assert.deepEqual(items.required, ["id", "title", "status"]);
		assert.deepEqual(items.properties.status.enum, ["pending", "doing", "done", "failed", "unverified"]);
		assert.deepEqual(Object.keys(items.properties), ["id", "title", "status", "evidence", "commit", "verifiedBy", "at"]);
		assert.equal(items.additionalProperties, false);
	} finally {
		h.cleanup();
	}
});

test("裸 off 清同 cwd 自己的旧 marker（落 next-marker-clear 审计）", async () => {
	const h = createHost({ cwd: CWD, sessionId: "sess-1" });
	try {
		await h.boot();
		await h.callTool("auto_switch", { action: "off", next: "上一轮留下的下一批" });
		assert.ok(existsSync(markerFile()));
		const res = await h.callTool("auto_switch", { action: "off", note: "真做完了" });
		assert.equal(res.details.marker, null);
		assert.equal(res.details.markerCleared, true);
		assert.equal(existsSync(markerFile()), false, "裸 off 清本会话自己的旧 marker");
		assert.match(h.audit(), /"kind":"next-marker-clear"/);
	} finally {
		h.cleanup();
	}
});

test("阴性对照：裸 off 不碰别的 sessionId 写的同 cwd marker", async () => {
	const h = createHost({ cwd: CWD, sessionId: "sess-1" });
	try {
		await h.boot();
		writeNextMarker({ cwd: CWD, next: "别的会话留下的下一批", sessionId: "sess-other" });
		assert.ok(existsSync(markerFile()));
		const res = await h.callTool("auto_switch", { action: "off", note: "我收工" });
		assert.equal(res.details.markerCleared, false);
		assert.ok(existsSync(markerFile()), "别人的 marker 不动");
		assert.equal(readMarker().sessionId, "sess-other");
		assert.doesNotMatch(h.audit(), /"kind":"next-marker-clear"/);
	} finally {
		h.cleanup();
	}
});

test("cwd 短哈希只有一个口径：marker 文件名与 boot-consumed 目录段同值", () => {
	const h = createHost({ cwd: CWD });
	try {
		const tag = createHash("sha256").update(CWD).digest("hex").slice(0, 8);
		assert.equal(nextMarkerPath(CWD), join(nextMarkerRoot(), `${tag}.json`));
		assert.equal(bootConsumedRoot(CWD), join(autoRoot(), "boot-consumed", `${CWD.replace(/^[/\\]+/, "").replace(/[^A-Za-z0-9._-]+/g, "_")}-${tag}`));
	} finally {
		h.cleanup();
	}
});
