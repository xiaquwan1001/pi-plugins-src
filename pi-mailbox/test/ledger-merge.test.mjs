// 台账写路径的读改写互斥 + 合并（2026-12 修复）：
// 缺陷：同一个 root 的 `state/delivered-ids.json` 是全局台账，`drainInbox()` 每批开头读一次快照，
// `commitDelivered()` 拿内存快照 `atomicWriteJson` 整份覆盖 —— 两个 pid / 交错批次各读空，
// A 存 {a}、B 存 {b} 覆盖 a，pending 回读丢幂等键，重复件会再投一遍。
// 修复：写路径走短锁（`<delivered-ids.json>.lock`，O_EXCL 创建 + 超时重试 + 陈旧锁清理），
// 锁内重读磁盘现有集合，按 id 合并取最大时间戳，TTL 裁剪后原子写回。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { drainInbox } from "../src/delivery/drain.ts";
import {
	DELIVERED_ID_TTL_MS,
	DELIVERED_KEY_TTL_MS,
	loadDeliveredLedger,
	mergeDeliveredLedger,
	readDeliveredIds,
	rememberDelivered,
	saveDeliveredLedger,
} from "../src/delivery/ledger.ts";

const LEDGER_MODULE = fileURLToPath(new URL("../src/delivery/ledger.ts", import.meta.url));

function tempRoot() {
	return mkdtempSync(join(tmpdir(), "pi-mailbox-ledger-"));
}

function readLedgerFile(root) {
	return JSON.parse(readFileSync(join(root, "state", "delivered-ids.json"), "utf-8"));
}

function seedInbox(root, pid, name, payload) {
	const inboxDir = join(root, "inbox", String(pid));
	mkdirSync(inboxDir, { recursive: true });
	writeFileSync(join(inboxDir, name), JSON.stringify({ ts: new Date().toISOString(), ...payload }));
	return inboxDir;
}

test("两个独立 delivery 实例各读空快照后先后提交（交错批次）：两条 id 都在，不互相覆盖", () => {
	const root = tempRoot();
	try {
		const now = Date.now();
		// 复现缺陷的关键时序：A、B 都在任何写入之前读台账（快照都为空）。
		const ledgerA = loadDeliveredLedger(now, root);
		const ledgerB = loadDeliveredLedger(now, root);
		assert.equal(ledgerA.ids.size, 0);
		assert.equal(ledgerB.ids.size, 0);

		rememberDelivered(ledgerA, now, "id-a", "key-a");
		rememberDelivered(ledgerB, now, "id-b", "key-b");
		saveDeliveredLedger(ledgerA, now, root);
		saveDeliveredLedger(ledgerB, now, root); // 修复前：这里用 B 的内存快照覆盖，id-a 丢失

		const ids = readDeliveredIds(root, now);
		assert.ok(ids.has("id-a"), "A 的 id 不能被 B 的提交覆盖");
		assert.ok(ids.has("id-b"), "B 的 id 要落盘");
		const file = readLedgerFile(root);
		assert.equal(file.version, 1, "文件格式不变");
		assert.equal(typeof file.ids["id-a"], "number");
		assert.equal(typeof file.ids["id-b"], "number");
		assert.equal(typeof file.keys["key-a"], "number", "dedupeKey 同样合并保留");
		assert.equal(typeof file.keys["key-b"], "number");
		assert.equal(existsSync(join(root, "state", "delivered-ids.json.lock")), false, "提交后锁文件要释放");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("跨进程交错提交（子进程真实写盘 + 父进程持有陈旧快照）：两条 id 都在", () => {
	const root = tempRoot();
	try {
		const now = Date.now();
		const staleSnapshot = loadDeliveredLedger(now, root); // 父进程在子进程写盘之前读的快照（空）

		const script = `
			import { loadDeliveredLedger, rememberDelivered, saveDeliveredLedger } from ${JSON.stringify(`file://${LEDGER_MODULE}`)};
			const root = process.env.TEST_ROOT;
			const id = process.env.TEST_ID;
			const now = Date.now();
			const ledger = loadDeliveredLedger(now, root);
			rememberDelivered(ledger, now, id);
			saveDeliveredLedger(ledger, now, root);
		`;
		const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			env: { ...process.env, TEST_ROOT: root, TEST_ID: "id-child" },
			encoding: "utf8",
		});
		assert.equal(child.status, 0, `子进程提交失败：${child.stderr}`);
		assert.ok(readDeliveredIds(root, now).has("id-child"));

		// 父进程拿自己那份陈旧快照提交：必须合并磁盘上的 id-child，而不是覆盖。
		rememberDelivered(staleSnapshot, now, "id-parent");
		saveDeliveredLedger(staleSnapshot, now, root);

		const ids = readDeliveredIds(root, now);
		assert.ok(ids.has("id-child"), "子进程写下的 id 不能被父进程的陈旧快照覆盖");
		assert.ok(ids.has("id-parent"), "父进程的 id 也要落盘");
		assert.ok(staleSnapshot.ids.has("id-child"), "合并结果要同步回内存台账（同批后续判定看得见别家写入）");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("延迟 resolve 后提交不丢另一方的 id（drain 异步投递交错批次）", async () => {
	const root = tempRoot();
	try {
		const inboxA = seedInbox(root, 1111, "100-a.json", { text: "A 的消息", from: "mailbox-send", id: "id-async-a" });
		const inboxB = seedInbox(root, 2222, "100-b.json", { text: "B 的消息", from: "mailbox-send", id: "id-sync-b" });

		let settleA;
		const gate = new Promise((resolve) => {
			settleA = resolve;
		});
		const sentA = [];
		// 实例 A：send 返回 thenable（延迟 resolve），批次开头读到空台账。
		const deliveredA = drainInbox({
			inboxDir: inboxA,
			root,
			send: (text) => {
				sentA.push(text);
				return gate;
			},
		});
		assert.equal(deliveredA, 0, "thenable 未 resolve 前不计 delivered");

		// 实例 B：在 A 还在飞的时候同步投递并提交自己的 id。
		const sentB = [];
		const deliveredB = drainInbox({
			inboxDir: inboxB,
			root,
			send: (text) => {
				sentB.push(text);
			},
		});
		assert.equal(deliveredB, 1);
		assert.equal(sentB.length, 1);
		assert.deepEqual([...readDeliveredIds(root)].sort(), ["id-sync-b"], "B 先落盘");

		// A 的投递此刻才 resolve ⇒ commitDelivered 必须合并而不是覆盖 B 的 id。
		settleA();
		await new Promise((resolve) => setImmediate(resolve));

		assert.equal(sentA.length, 1);
		const ids = readDeliveredIds(root);
		assert.ok(ids.has("id-async-a"), "A 的 id 要在");
		assert.ok(ids.has("id-sync-b"), "B 的 id 不能被 A 的延迟提交抹掉");
		assert.equal(existsSync(join(inboxA, "100-a.json")), false, "A 的件在 resolve 后删除");
		assert.equal(existsSync(join(inboxB, "100-b.json")), false, "B 的件投完即删");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("合并后 TTL 裁剪仍生效：过期 id/dedupeKey 被剔除，未过期与本次新增保留", () => {
	const root = tempRoot();
	try {
		const now = Date.now();
		mkdirSync(join(root, "state"), { recursive: true });
		writeFileSync(
			join(root, "state", "delivered-ids.json"),
			JSON.stringify({
				version: 1,
				ids: { "old-id": now - DELIVERED_ID_TTL_MS - 1_000, "keep-id": now - 5_000 },
				keys: { "old-key": now - DELIVERED_KEY_TTL_MS - 1_000, "keep-key": now - 5_000 },
			}),
		);
		const ledger = loadDeliveredLedger(now, root);
		rememberDelivered(ledger, now, "new-id", "new-key");
		rememberDelivered(ledger, now, "stale-memory-id", undefined);
		ledger.ids.set("old-memory-id", now - DELIVERED_ID_TTL_MS - 60_000);

		assert.equal(mergeDeliveredLedger(ledger, now, root), true);
		const file = readLedgerFile(root);
		assert.equal(file.ids["old-id"], undefined, "磁盘上的过期 id 被裁掉");
		assert.equal(file.ids["old-memory-id"], undefined, "内存里的过期 id 被裁掉");
		assert.equal(file.keys["old-key"], undefined, "磁盘上的过期 dedupeKey 被裁掉");
		assert.equal(typeof file.ids["keep-id"], "number", "未过期 id 保留");
		assert.equal(typeof file.ids["new-id"], "number", "本次新增 id 保留");
		assert.equal(typeof file.keys["keep-key"], "number");
		assert.equal(typeof file.keys["new-key"], "number");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("陈旧锁（持有者被 kill -9 的残骸）会被回收，不永久阻塞台账写入", () => {
	const root = tempRoot();
	try {
		const now = Date.now();
		mkdirSync(join(root, "state"), { recursive: true });
		const lockPath = join(root, "state", "delivered-ids.json.lock");
		writeFileSync(lockPath, JSON.stringify({ token: "dead-holder", pid: 999999, at: now - 60_000 }));

		const ledger = loadDeliveredLedger(now, root);
		rememberDelivered(ledger, now, "id-after-stale-lock");
		saveDeliveredLedger(ledger, now, root);

		assert.ok(readDeliveredIds(root, now).has("id-after-stale-lock"), "回收陈旧锁后应正常写入");
		assert.equal(existsSync(lockPath), false, "锁释放后不留残骸");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
