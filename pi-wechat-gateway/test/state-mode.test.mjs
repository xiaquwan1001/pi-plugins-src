// 权限门禁（审计 §2.7）：状态/队列 JSON 里有完整聊天正文，默认 0644 = 同机其它用户能读。
// 判据只有一条：stat 出来的低 9 位必须恰好是 0600（文件）/ 0700（目录）。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { gwPaths } from "../src/config.ts";
import { claimQueuedInbound, writeQueuedInbound } from "../src/deliver.ts";
import { saveState } from "../src/gateway.ts";
import { clearCredentials } from "../src/ops.ts";
import { STATE_DIR_MODE, STATE_FILE_MODE, writeStateJson } from "../src/state-file.ts";
import { ensureDirs, finish, writeOutbox } from "../src/queue.ts";

// umask 必须钉死：CI/本地若是 0077，裸写也会得到 0600，这里的 0600 断言就退化成假绿。
const savedUmask = process.umask(0o022);
after(() => process.umask(savedUmask));

const mode = (file) => statSync(file).mode & 0o777;
const tmp = (tag) => mkdtempSync(join(tmpdir(), `pi-wx-mode-${tag}-`));
const withRoot = (tag, fn) => {
	const root = tmp(tag);
	try {
		return fn(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
};

test("阴性对照：同一 umask 下裸 writeFileSync 是 0644 —— 断言确实能分出「有没有走 helper」", () => {
	withRoot("bare", (root) => {
		const bare = join(root, "bare.json");
		writeFileSync(bare, "{}\n");
		assert.equal(mode(bare), 0o644, "umask 022 下裸写应为 0644");
		assert.notEqual(mode(bare), 0o600, "若这里是 0600，说明 umask 没钉住，后续断言会假绿");
	});
});

test("outbox：ensureDirs 建 0700 目录，writeOutbox 落 0600 文件（含正文）", () => {
	withRoot("outbox", (root) => {
		const outbox = join(root, "state", "outbox");
		ensureDirs({ outbox });
		assert.equal(mode(outbox), 0o700);
		assert.equal(mode(join(root, "state")), 0o700, "递归建出来的 stateDir 也不能是 0755");

		const file = writeOutbox(outbox, { id: "1", slug: "a", text: "机密正文", createdAt: "2026-12-06T12:00:00.000Z" });
		assert.equal(mode(file), 0o600);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).text, "机密正文", "内容不变，只改权限");
	});
});

test("finish：sent/failed 里合并 extra 后仍是 0600", () => {
	withRoot("finish", (root) => {
		const stateDir = join(root, "state");
		const p = gwPaths(stateDir);
		ensureDirs({ working: p.working, sent: p.sent });
		const working = join(p.working, "x.json");
		writeFileSync(working, `${JSON.stringify({ slug: "a", text: "hi" })}\n`);
		finish(working, p.sent, { sentAt: "2026-12-06T12:00:00.000Z" });
		const file = join(p.sent, "x.json");
		assert.equal(mode(file), 0o600);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).sentAt, "2026-12-06T12:00:00.000Z");
	});
});

test("queue 投递：inbox-queue/<slug> 目录 0700、消息文件 0600；拉走后 read 目录同样 0700", () => {
	withRoot("queue", (root) => {
		const stateDir = join(root, "state");
		const queueDir = join(stateDir, "inbox-queue");
		const file = writeQueuedInbound(queueDir, { slug: "proj-a", text: "线上报错", sentAt: "2026-12-06T12:00:00.000Z", arrivedAt: "2026-12-06T12:00:00.000Z" });
		assert.equal(mode(join(queueDir, "proj-a")), 0o700);
		assert.equal(mode(file), 0o600);

		const readDir = join(stateDir, "inbox-queue-read");
		const claimed = claimQueuedInbound({ file, slug: "proj-a", item: JSON.parse(readFileSync(file, "utf8")) }, readDir);
		assert.equal(mode(join(readDir, "proj-a")), 0o700);
		assert.equal(mode(claimed), 0o600, "rename 不改 mode，但也不能因为落盘路径变化变成 0644");
	});
});

test("sync/context/pending-reply：saveState 落盘的三个 JSON 都是 0600", () => {
	withRoot("save", (root) => {
		const stateDir = join(root, "state");
		const p = gwPaths(stateDir);
		saveState(p, { syncBuf: "buf", contextTokens: { "u@im.wechat": "ctx" }, pending: { slug: "a", at: 1 } });
		for (const file of [p.sync, p.context, join(stateDir, "pending-reply.json")]) {
			assert.equal(mode(file), 0o600, `${file} 应是 0600`);
		}
		assert.deepEqual(JSON.parse(readFileSync(p.context, "utf8")), { "u@im.wechat": "ctx" });
	});
});

test("凭据墓碑：stateDir 0700、credentials.cleared 0600（原来是 0755/0644）", () => {
	withRoot("clear", (root) => {
		const stateDir = join(root, "state");
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const res = clearCredentials(stateDir);
		assert.equal(mode(stateDir), 0o700);
		assert.equal(mode(res.marker), 0o600);
	});
});

test("writeStateJson（委托 pi-plugin-kit）：目录 0700、文件 0600、并发写不留半截文件", async () => {
	const root = tmp("write-state-json");
	try {
		const dir = join(root, "state", "outbox");
		const file = join(dir, "a.json");
		writeStateJson(file, { text: "机密正文" });
		assert.equal(mode(join(root, "state")), STATE_DIR_MODE, "递归建出来的中间层也必须是 0700");
		assert.equal(mode(dir), 0o700);
		assert.equal(mode(file), 0o600);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).text, "机密正文");

		// 覆盖写：权限不变、不留中期件，且**换了 inode** —— 这是「tmp+rename」与「原地覆盖」的确定性差别
		// （原地覆盖时读者能读到半截；inode 不变就是那种形状），不靠并发赌时序。
		const inoBefore = statSync(file).ino;
		writeStateJson(file, { text: "第二次" });
		assert.equal(mode(file), STATE_FILE_MODE);
		assert.notEqual(statSync(file).ino, inoBefore, "必须是 tmp 写好再 rename 换 inode，不能原地覆盖");
		assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);

		// 并发冒烟：4 个进程各写 50 次同一个目标（每份 2 KiB，写与 rename 交错）。判据是「最终目标是一方完整
		// 的内容、且不留 .tmp」；「不留半截」的确定性依据是上面那条 inode 断言（这个小体积下裸写也可能侥幸不撕）。
		const source = new URL("../src/state-file.ts", import.meta.url).href;
		await Promise.all(
			Array.from({ length: 4 }, (_, who) => {
				const code = `import { writeStateJson } from ${JSON.stringify(source)};\nfor (let n = 0; n < 50; n++) writeStateJson(process.argv[1], { who: ${who}, n, pad: "x".repeat(2048) });`;
				return new Promise((resolve, reject) => {
					execFile(process.execPath, ["--input-type=module", "-e", code, file], (error, _stdout, stderr) =>
						error ? reject(new Error(`子进程 ${who} 写失败：${stderr || error.message}`)) : resolve(),
					);
				});
			}),
		);
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(parsed.pad.length, 2048, "并发后目标必须是某一方的完整内容，不能是两方交错的半截");
		assert.equal(Number.isInteger(parsed.n) && parsed.n >= 0 && parsed.n < 50, true, `n 应是 0..49，实际 ${parsed.n}`);
		assert.equal(mode(file), 0o600, "并发 rename 不改 mode");
		assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".tmp")), [], "并发结束后不留 .tmp");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
