#!/usr/bin/env node
// 名册清扫的阴性对照（判据自证）：同一份夹具里必须出现「死的被删 / 活的留 / 自己的留」三种结局，
// 否则说明清扫要么没生效、要么在乱删（两种都红）。纯 Node，无 pi 依赖。
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { collectPresenceGarbage, DEAD_PRESENCE_AGE_MS } = await import("../../../pi-mailbox/index.ts");

const dir = mkdtempSync(join(tmpdir(), "presence-gc-selftest-"));
try {
	const now = Date.now();
	const past = (now - DEAD_PRESENCE_AGE_MS - 60_000) / 1000;
	const write = (name, pid) => writeFileSync(join(dir, name), JSON.stringify({ pid, cwd: "/tmp/x", heartbeatAt: new Date(now).toISOString() }));
	write("424242.json", 424242); // 死 pid，过了宽限期 → 必须删
	write("434343.json", 434343); // 死 pid，但是新鲜文件 → 宽限期内不删
	write("444444.json", 444444); // 死 pid，但是「自己」→ 永不删
	write("454545.json", 454545); // pid 活着但心跳旧（休眠/长阻塞）→ 永不删
	fs.utimesSync(join(dir, "424242.json"), past, past);
	fs.utimesSync(join(dir, "444444.json"), past, past);
	fs.utimesSync(join(dir, "454545.json"), past, past);

	const r = collectPresenceGarbage(dir, now, (pid) => pid === 454545, 444444);
	assert.deepEqual(r.removed, [424242], `只该删 424242，实际 ${JSON.stringify(r.removed)}`);
	assert.equal(r.inspected, 4);
	assert.deepEqual(readdirSync(dir).sort(), ["434343.json", "444444.json", "454545.json"], "宽限期内/自己/活 pid 三类都必须留下");
	console.log("PASS presence-gc 阴性对照（死的删 / 宽限期留 / 自己留 / 活 pid 留）");
} finally {
	rmSync(dir, { recursive: true, force: true });
}
