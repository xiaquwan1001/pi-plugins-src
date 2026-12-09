// `src/last-handoff.ts` 的离线用例：落盘口径（原子写，撕不开的记录）、cwd 判据、回滚快照。
//
// 为什么单独一个文件：去抖与同会话窗口原来只有「整扩展 + 假宿主」才能测，两个判据共用同一份记录，
// 其中最容易坏却最看不见的一条是**写盘方式**：`fs.writeFileSync` 原地截断，进程在写到一半时被换会话
// 杀掉，磁盘上就留半截 JSON ⇒ 下次读回「没有记录」 ⇒ 15 s 去抖与 30 min 同会话窗同时失效，
// 而那正是它们唯一要拦的 ping-pong 场景。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEBOUNCE_MS, createLastHandoffStore } from "../src/last-handoff.ts";

const SESSION = "01234567-89ab-cdef-0123-456789abcdef";
const CWD = "/tmp/work-a";

function makeState() {
	const dir = mkdtempSync(join(tmpdir(), "pi-handoff-state-"));
	const file = join(dir, "last-handoff.json");
	return {
		dir,
		file,
		store: () => createLastHandoffStore(file),
		write(record) {
			writeFileSync(file, JSON.stringify(record));
		},
		read: () => JSON.parse(readFileSync(file, "utf8")),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test("15 s 去抖的常量还是 15 s（tool 与命令的拒绝文案都从它推）", () => {
	assert.equal(DEBOUNCE_MS, 15_000);
});

test("stamp 落盘形状与拆分前一致：{at,fromPid,sessionId,cwd}，ISO 时刻 + 结尾换行", () => {
	const state = makeState();
	try {
		const now = Date.now();
		state.store().stamp(now, SESSION, CWD);
		const raw = readFileSync(state.file, "utf8");
		assert.ok(raw.endsWith("\n"), "JSON 文件保留结尾换行（历史格式）");
		const record = JSON.parse(raw);
		assert.equal(record.at, new Date(now).toISOString());
		assert.equal(record.fromPid, process.pid);
		assert.equal(record.sessionId, SESSION);
		assert.equal(record.cwd, CWD);
	} finally {
		state.cleanup();
	}
});

// 原子写 = 临时文件 + rename：目标文件的 inode 会变（换了一个文件），`writeFileSync` 是原地截断写（inode 不变）。
// 阴性控制：把 `writeJsonAtomic` 换回 `fs.writeFileSync(file, ...)`，这条会红 —— 那正是「半截写」的形状。
test("stamp 是原子写：目标文件被整体替换（inode 变）且不留下 .tmp", () => {
	const state = makeState();
	try {
		state.write({ at: new Date(Date.now() - 60_000).toISOString(), fromPid: 1, sessionId: "old", cwd: CWD });
		const inodeBefore = statSync(state.file).ino;
		state.store().stamp(Date.now(), SESSION, CWD);
		assert.notEqual(statSync(state.file).ino, inodeBefore, "原地改写会保留 inode ⇒ 那是半截写的形状");
		assert.equal(existsSync(`${state.file}.tmp`), false, "成功后不留临时文件");
		assert.equal(state.read().sessionId, SESSION);
	} finally {
		state.cleanup();
	}
});

test("写不进去时既不抛、也不毁掉已有记录（临时文件 + rename 的第二半）", () => {
	const state = makeState();
	try {
		const before = Date.now() - 45_000;
		state.write({ at: new Date(before).toISOString(), fromPid: 1, sessionId: "old", cwd: CWD });
		// 让临时文件路径写不进去：占成目录 ⇒ `writeFileSync` 失败 ⇒ 只有 rename 成功才会碰目标文件。
		// tmp 名带 pid（`pi-plugin-kit.writeJsonAtomic`：`<file>.<pid>.tmp`），别再用裸 `.tmp` —— 那个路径
		// 已经不会被写了，占它等于没占（2026-12-08 kit 迁移后的测试漂移）。
		const tmpBlocker = `${state.file}.${process.pid}.tmp`;
		mkdirSync(tmpBlocker);
		assert.doesNotThrow(() => state.store().stamp(Date.now(), SESSION, CWD));
		assert.equal(state.read().sessionId, "old", "已有的记录必须完好（不是被截断成半截 JSON）");
		assert.equal(state.store().at(CWD), before, "磁盘这一刻没变，去抖基线还是旧的");
		rmSync(tmpBlocker, { recursive: true, force: true });
		state.store().stamp(Date.now(), SESSION, CWD);
		assert.equal(state.read().sessionId, SESSION, "障碍移开后正常写进去");
	} finally {
		state.cleanup();
	}
});

test("cwd 判据：别的项目的记录既不挡本项目，也不会被本项目删掉", () => {
	const state = makeState();
	try {
		const other = "/tmp/work-b";
		state.write({ at: new Date().toISOString(), fromPid: 1, sessionId: SESSION, cwd: other });
		assert.equal(state.store().at(CWD), 0, "别的项目的记录不算本项目的去抖基线");
		assert.equal(state.store().sameSessionAt(CWD, SESSION), undefined, "也不参与本项目的同会话判据");
		state.store().stamp(0, undefined, CWD);
		assert.equal(state.read().cwd, other, "本项目回滚到无记录时不能删别人的记录");
		assert.equal(state.store().at(other) > 0, true, "那个项目下次启动还要用它去抖自己");
	} finally {
		state.cleanup();
	}
});

test("cwd 判据：没有 cwd 的旧记录仍算全局约束，本项目回滚时会被删掉", () => {
	const state = makeState();
	try {
		state.write({ at: new Date().toISOString(), fromPid: 1, sessionId: "old" });
		assert.equal(state.store().at(CWD) > 0, true, "旧格式（无 cwd）是全局约束");
		state.store().stamp(0, undefined, CWD);
		assert.equal(existsSync(state.file), false);
	} finally {
		state.cleanup();
	}
});

// 回滚语义（`Pending.debounceBefore`）：交接被取消/失败时必须把 `at` 与 `sessionId` **一起**还原，
// 否则只还原 `at` 会把本会话写成「刚交接过」，撞上 30 min 同会话窗，承诺的「立刻可重试」就是假的。
test("回滚快照把 at 与 sessionId 一起还原：同一会话窗不拦重试，去抖也不拦", () => {
	const state = makeState();
	try {
		// 交接前的记录：20 分钟前**另一个会话**（同一会话交接过就不会走到这次交接）
		const before = Date.now() - 20 * 60_000;
		state.write({ at: new Date(before).toISOString(), fromPid: 1, sessionId: "previous-session", cwd: CWD });
		const store = state.store();
		const snapshot = store.snapshot(CWD);
		assert.deepEqual(snapshot, { at: before, sessionId: "previous-session" });

		store.stamp(Date.now(), SESSION, CWD); // 本次交接：盖去抖章
		assert.notEqual(store.sameSessionAt(CWD, SESSION), undefined, "刚盖过章 ⇒ 同会话窗挡住重复派发");

		store.stamp(snapshot.at, snapshot.sessionId, CWD); // 失败回滚
		assert.equal(store.sameSessionAt(CWD, SESSION), undefined, "回滚后同一会话窗不该再拦：本会话不该被写成「刚交接过」");
		assert.equal(store.at(CWD), before, "去抖基线回到交接前的时刻");
		assert.equal(state.read().sessionId, "previous-session", "sessionId 也回到盘上那条");
	} finally {
		state.cleanup();
	}
});

test("回滚快照只还原本实例内存里的 at：盘上没有这条记录 ⇒ sessionId 缺省，写回 null", () => {
	const state = makeState();
	try {
		const store = state.store();
		store.stamp(Date.now(), "another-session", CWD);
		rmSync(state.file, { force: true }); // 模拟盘上那条已经不在（sessionId 无从还原）
		assert.deepEqual(store.snapshot(CWD), { at: store.clock(CWD), sessionId: undefined });
		const at = store.clock(CWD);
		store.stamp(at, undefined, CWD);
		assert.equal(state.read().sessionId, null, "缺省 sessionId 写 null：这条记录不参与同会话判据");
	} finally {
		state.cleanup();
	}
});

test("同会话窗口默认 30 分钟，PI_AGENT_HANDOFF_SAME_SESSION_MS 可覆盖", () => {
	const state = makeState();
	try {
		const store = state.store();
		state.write({ at: new Date(Date.now() - 60_000).toISOString(), fromPid: 1, sessionId: SESSION, cwd: CWD });
		assert.notEqual(store.sameSessionAt(CWD, SESSION), undefined, "1 分钟前还在 30 分钟窗内");
		process.env.PI_AGENT_HANDOFF_SAME_SESSION_MS = "60000";
		try {
			assert.equal(store.sameSessionAt(CWD, SESSION), undefined, "窗口改成 60 s 后过期");
		} finally {
			delete process.env.PI_AGENT_HANDOFF_SAME_SESSION_MS;
		}
		state.write({ at: new Date(Date.now() - 31 * 60_000).toISOString(), fromPid: 1, sessionId: SESSION, cwd: CWD });
		assert.equal(store.sameSessionAt(CWD, SESSION), undefined, "默认 30 分钟窗：31 分钟前过期");
	} finally {
		state.cleanup();
	}
});

test("坏记录 / 缺文件 ⇒ 都当「没有记录」，不抛", () => {
	const state = makeState();
	try {
		const store = state.store();
		assert.equal(store.at(CWD), 0, "文件不存在");
		writeFileSync(state.file, "{ not json");
		assert.equal(store.at(CWD), 0, "坏 JSON");
		assert.equal(store.clock(CWD), 0);
		assert.deepEqual(store.snapshot(CWD), { at: 0 });
		assert.doesNotThrow(() => store.stamp(Date.now(), SESSION, CWD));
		assert.equal(state.read().sessionId, SESSION, "坏文件不妨碍下一次写入");
	} finally {
		state.cleanup();
	}
});
