/**
 * End-to-end behaviour of the guard through its real `tool_call` / `tool_result` handlers.
 * One scenario per test, each with its own temp workspace and a fresh session_start (which is
 * also what resets the cached config).
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, beforeEach, describe, it, mock } from "node:test";
import register from "../extensions/write-guard.ts";
import { ctxFor, mount } from "./harness.ts";

const LINES = Array.from({ length: 2500 }, (_, i) => `file line ${i + 1}`);
const ALL = `${LINES.join("\n")}\n`;
const HEAD2000 = `${LINES.slice(0, 2000).join("\n")}\n`;
const SMALL = "one\ntwo\nthree\n";

const { fire } = mount(register);
let dir = "";

const bootstrap = (cwd: string, branch: unknown[] = []) => fire("session_start", { reason: "startup" }, ctxFor(cwd, branch));
const call = (name: string, input: unknown, extra: Record<string, unknown> = {}) =>
	fire("tool_call", { toolName: name, input, ...extra }, ctxFor(dir));
const result = (name: string, input: unknown, extra: Record<string, unknown> = {}) =>
	fire("tool_result", { toolName: name, input, isError: false, details: undefined, ...extra }, ctxFor(dir));

/** `{ block: true, reason }` 是处理器唯一的拦截形状；其余返回 undefined（放行）。 */
function blocked(res: unknown): { block: true; reason: string } {
	assert.equal((res as { block?: unknown } | undefined)?.block, true, "应被拦下");
	return res as { block: true; reason: string };
}

/**
 * 工作区**必须落在任何「临时根」之外**：`bash_mutation` 的豁免认 `$TMPDIR` + `/tmp` + `/var/tmp`
 * （`src/bashgate.ts:defaultTmpDirs()`），落在其中会把「既有文件该被拦」的用例变成豁免（CI 上跑在
 * `/tmp/write-guard-*` 就会这样红）。所以放在包根下的 `.tmp-tests/`，退出时由 after() 清掉。
 */
const REPO_PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
function newWorkspace(): string {
	mkdirSync(join(REPO_PKG_ROOT, ".tmp-tests"), { recursive: true });
	dir = mkdtempSync(join(REPO_PKG_ROOT, ".tmp-tests", "write-guard-"));
	return dir;
}

after(() => {
	rmSync(join(REPO_PKG_ROOT, ".tmp-tests"), { recursive: true, force: true });
});

beforeEach(() => {
	newWorkspace();
});

// Must stay first in this file: the notice is once per process, and any earlier read result without
// `details.truncation` would consume it.
describe("diagnostics surface", () => {
	// Must run **before** the missing-details case: it is the only way to prove an image read does not
	// consume the once-per-process notice (2026-12-10: a PNG read was reported as a truncated read).
	it("stays silent for an image read, which has no truncation to report", async () => {
		const file = join(dir, "shot.png");
		writeFileSync(file, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]));
		const notes: string[] = [];
		await bootstrap(dir);
		await fire(
			"tool_result",
			{
				toolName: "read",
				input: { path: file },
				isError: false,
				content: [
					{ type: "text", text: "Read image file [image/png]" },
					{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
				],
				details: undefined,
			},
			ctxFor(dir, [], notes),
		);

		assert.equal(notes.length, 0, "图片读没有截断可报；不许占掉那条一次性提示");
	});

	it("reports the missing details.truncation through ui.notify, never raw stderr", async () => {
		const file = join(dir, "big.txt");
		writeFileSync(file, ALL);
		const notes: string[] = [];
		const stderr = mock.method(console, "error", () => {});
		try {
			await bootstrap(dir);
			await fire("tool_result", { toolName: "read", input: { path: file }, isError: false, details: undefined }, ctxFor(dir, [], notes));

			assert.match(notes.join("\n"), /截断/);
			assert.equal(stderr.mock.calls.length, 0);
		} finally {
			stderr.mock.restore();
		}
	});
});

// 2026-12-07 审计 §3.4：legacy 键（`mode`/`requireRead`/`checkStaleness`）仍生效，但读到就提示一次。
// 必须排在「respects exempt globs, warn mode...」之前：那个用例的配置也写了 `mode`，进程内的
// 「只提示一次」会被它先消耗掉。
describe("legacy config keys", () => {
	it("announces a deprecated key once, with its replacement, and keeps the behaviour", async () => {
		const file = join(dir, "legacy.txt");
		writeFileSync(file, "alpha\nbeta\n");
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "write-guard.json"), JSON.stringify({ requireRead: false, mode: "warn" }));
		const notes: string[] = [];
		await fire("session_start", { reason: "startup" }, ctxFor(dir, [], notes));

		const notice = notes.find((note) => note.includes("deprecated"));
		assert.ok(notice, `应有一次性提示，实际：${JSON.stringify(notes)}`);
		assert.match(notice, /`requireRead` → `codes\.not_read`/);
		assert.match(notice, /`mode` → `codes/);

		// 第二次 session_start 不再重复提示。
		const again: string[] = [];
		await fire("session_start", { reason: "startup" }, ctxFor(dir, [], again));
		assert.equal(again.filter((note) => note.includes("deprecated")).length, 0);

		// 行为不变：mode=warn 仍然降级成通知而不是拦截。
		assert.equal(await call("write", { path: file, content: "totally\ndifferent\n" }), undefined);
	});
});

describe("truncation write-back", () => {
	it("blocks a truncated read written back, blocks a blind retry, releases the third attempt", async () => {
		const file = join(dir, "big.txt");
		writeFileSync(file, ALL);
		await bootstrap(dir);
		await result("read", { path: file });

		const first = blocked(await call("write", { path: file, content: HEAD2000 }));
		assert.match(first.reason, /truncated_write/);
		assert.equal(readFileSync(file, "utf8"), ALL);

		blocked(await call("write", { path: file, content: HEAD2000 }));
		assert.equal(await call("write", { path: file, content: HEAD2000 }), undefined);
	});

	it("releases the first attempt when the model already read the part it is dropping", async () => {
		const file = join(dir, "big.txt");
		writeFileSync(file, ALL);
		await bootstrap(dir);
		await result("read", { path: file });
		await result("read", { path: file, offset: 2001 });

		assert.equal(await call("write", { path: file, content: HEAD2000 }), undefined);
	});

	it("informed + warn_after_block does not silently release: first blocks, next warns", async () => {
		const file = join(dir, "big-warn-after-block.txt");
		writeFileSync(file, ALL);
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(
			join(dir, ".pi", "write-guard.json"),
			JSON.stringify({ codes: { truncated_write: "warn_after_block" } }),
		);
		await bootstrap(dir);
		await result("read", { path: file });
		await result("read", { path: file, offset: 2001 });

		const first = blocked(await call("write", { path: file, content: HEAD2000 }, { toolCallId: "tw1" }));
		assert.match(first.reason, /truncated_write/);

		assert.equal(await call("write", { path: file, content: HEAD2000 }, { toolCallId: "tw2" }), undefined);
		const res = (await result(
			"write",
			{ path: file, content: HEAD2000 },
			{ toolCallId: "tw2", content: [{ type: "text", text: "wrote" }] },
		)) as { content?: Array<{ type: string; text?: string }> } | undefined;
		const text = (res?.content ?? []).map((b) => b.text ?? "").join("\n");
		assert.match(text, /\[write-guard warn: truncated_write\]/);
	});

	it("does not flag a genuine rewrite after a truncated read", async () => {
		const file = join(dir, "big.txt");
		writeFileSync(file, ALL);
		await bootstrap(dir);
		await result("read", { path: file });
		const rewritten = `${Array.from({ length: 300 }, (_, i) => `rewritten ${i + 1}`).join("\n")}\n`;

		assert.equal(await call("write", { path: file, content: rewritten }), undefined);
	});
});

describe("read-before-write", () => {
	it("blocks an overwrite of a file that was never read, then allows it after a read", async () => {
		const file = join(dir, "cfg.txt");
		writeFileSync(file, SMALL);
		await bootstrap(dir);

		// Keeps only one of the three existing lines, so it is a blind clobber, not a small change.
		const first = blocked(await call("write", { path: file, content: "ONE\ntwo-and-a-half\nother\n" }));
		assert.match(first.reason, /not_read/);

		await result("read", { path: file });
		assert.equal(await call("write", { path: file, content: "ONE\ntwo-and-a-half\nother\n" }), undefined);
	});

	it("does not gate edit: pi's edit already re-reads the file and requires a unique oldText match", async () => {
		const file = join(dir, "code.ts");
		writeFileSync(file, "const a = 1;\n");
		await bootstrap(dir);

		assert.equal(await call("edit", { path: file, edits: [{ oldText: "1", newText: "2" }] }), undefined);
	});

	it("does not gate edit even when the file moved on after it was read", async () => {
		const file = join(dir, "stale.ts");
		writeFileSync(file, "const a = 1;\n");
		await bootstrap(dir);
		await result("read", { path: file });
		writeFileSync(file, "const a = 1; // touched\n");
		const later = new Date(Date.now() + 5000);
		utimesSync(file, later, later);

		assert.equal(await call("edit", { path: file, edits: [{ oldText: "1", newText: "2" }] }), undefined);
	});

	it("arms not_read for edit once readGateTools lists it (the README's strict mode)", async () => {
		// 默认 `readGateTools: ["write"]` 时 edit 不受读闸约束（pi 的 edit 自己会重读并校验 oldText）；
		// 显式 opt-in 之后两道读闸都要生效，否则「strict」只严了一半。
		const file = join(dir, "strict.ts");
		writeFileSync(file, "const a = 1;\nconst b = 2;\n");
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "write-guard.json"), JSON.stringify({ readGateTools: ["write", "edit"] }));
		await bootstrap(dir);

		// 一次 edit 覆盖整份文件（oldText 是全文）＝ 全量覆盖，而本会话从没读过它。
		const res = blocked(
			await call("edit", {
				path: file,
				edits: [{ oldText: "const a = 1;\nconst b = 2;\n", newText: "totally\ndifferent\n" }],
			}),
		);
		assert.match(res.reason, /not_read/);

		// 读过之后同一个 edit 放行。
		await result("read", { path: file });
		assert.equal(await call("edit", { path: file, edits: [{ oldText: "const a = 1;", newText: "const a = 9;" }] }), undefined);
	});

	it("allows a small change written through write when it keeps the file's content", async () => {
		const file = join(dir, "small-change.ts");
		writeFileSync(file, SMALL);
		await bootstrap(dir);

		// Never read in this session, but the new content reproduces what is there: self-evidencing.
		assert.equal(await call("write", { path: file, content: "one\ntwo!\nthree\n" }), undefined);
	});

	it("still blocks a blind clobber that keeps nothing", async () => {
		const file = join(dir, "victim.sh");
		writeFileSync(file, "#!/bin/sh\necho one\necho two\necho three\n");
		await bootstrap(dir);

		const res = blocked(await call("write", { path: file, content: "totally\ndifferent\n" }));
		assert.match(res.reason, /not_read/);
	});
});

describe("staleness", () => {
	it("blocks a write based on a stale read, allows it after re-reading", async () => {
		const file = join(dir, "doc.md");
		writeFileSync(file, SMALL);
		await bootstrap(dir);
		await result("read", { path: file });

		writeFileSync(file, `${SMALL}external\n`);
		const bumped = new Date(Date.now() + 5000);
		utimesSync(file, bumped, bumped);

		const res = blocked(await call("write", { path: file, content: SMALL }));
		assert.match(res.reason, /modified_since_read/);

		await result("read", { path: file });
		assert.equal(await call("write", { path: file, content: SMALL }), undefined);
	});

	it("blocks a same-millisecond rewrite of a small file whose read hash is known", async () => {
		const file = join(dir, "same-ms.txt");
		writeFileSync(file, SMALL);
		const stamp = new Date(Date.now() - 30_000);
		utimesSync(file, stamp, stamp);
		await bootstrap(dir);
		await result("read", { path: file }, { details: { truncation: { truncated: false } } });

		// Rewrite the bytes in the same millisecond (same floored mtime): only the content hash can tell.
		writeFileSync(file, "one\ntwo\nTHREE\n");
		utimesSync(file, stamp, stamp);

		const res = blocked(await call("write", { path: file, content: SMALL }));
		assert.match(res.reason, /modified_since_read/);
	});

	it("blocks a rewrite that preserves an older timestamp when the read hash is known", async () => {
		const file = join(dir, "preserved-mtime.txt");
		writeFileSync(file, SMALL);
		await bootstrap(dir);
		await result("read", { path: file }, { details: { truncation: { truncated: false } } });

		writeFileSync(file, "one\ntwo\nTHREE\n");
		const older = new Date(Date.now() - 60_000);
		utimesSync(file, older, older);

		const res = blocked(await call("write", { path: file, content: SMALL }));
		assert.match(res.reason, /modified_since_read/);
	});

	it("allows a pure touch (mtime moved, content identical)", async () => {
		const file = join(dir, "touched.txt");
		writeFileSync(file, SMALL);
		await bootstrap(dir);
		// Only a read the host *reported* as untruncated may claim a full view (and record a content hash).
		await result("read", { path: file }, { details: { truncation: { truncated: false } } });

		const later = new Date(Date.now() + 5000);
		utimesSync(file, later, later);
		assert.equal(await call("write", { path: file, content: "one\ntwo!\nthree\n" }), undefined);
	});

	it("fails closed when the read result carries no truncation details", async () => {
		const file = join(dir, "unproven.txt");
		writeFileSync(file, SMALL);
		await bootstrap(dir);
		// Synthesised read result without `details`: the contract does not promise the field, so the guard
		// must not treat it as "the model saw the whole file".
		await result("read", { path: file });

		const later = new Date(Date.now() + 5000);
		utimesSync(file, later, later);
		const res = blocked(await call("write", { path: file, content: "one\ntwo!\nthree\n" }));
		assert.match(res.reason, /modified_since_read/);
	});

	it("still blocks not_read for a file that only has an unread-path history", async () => {
		const read = join(dir, "read.txt");
		const write = join(dir, "never-read.txt");
		writeFileSync(read, SMALL);
		writeFileSync(write, SMALL);
		await bootstrap(dir);
		await result("read", { path: read });

		const res = blocked(await call("write", { path: write, content: "ONE\ntwo-and-a-half\nother\n" }));
		assert.match(res.reason, /not_read/);
	});
});

describe("scope and escapes", () => {
	it("allows new files and skips binaries", async () => {
		await bootstrap(dir);
		assert.equal(await call("write", { path: join(dir, "fresh.txt"), content: "new\n" }), undefined);

		const binary = join(dir, "blob.bin");
		writeFileSync(binary, Buffer.from([0x00, 0x01, 0x02]));
		assert.equal(await call("write", { path: binary, content: "x" }), undefined);
	});

	it("counts the guard's own writes as reads, so a second write is not blocked", async () => {
		const file = join(dir, "own.txt");
		writeFileSync(file, "start\n");
		await bootstrap(dir);
		await result("read", { path: file });
		assert.equal(await call("write", { path: file, content: "rewritten\n" }), undefined);
		// The host actually writes the file before the tool_result; mirror that so the recorded hash
		// matches what is on disk.
		writeFileSync(file, "rewritten\n");
		await result("write", { path: file, content: "rewritten\n" });
		assert.equal(await call("write", { path: file, content: "rewritten twice\n" }), undefined);
	});

	it("replays branch read state on session_start (no not_read after resume)", async () => {
		const file = join(dir, "resumed.txt");
		writeFileSync(file, "hello\n");
		// A resumed session reads a file that has not changed since: mtime predates the read entry.
		const old = new Date(Date.now() - 120_000);
		utimesSync(file, old, old);
		const readAt = new Date(Date.now() - 60_000).toISOString();
		const branch = [
			{ type: "message", timestamp: readAt, message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "resumed.txt" } }] } },
			{ type: "message", timestamp: readAt, message: { role: "toolResult", toolCallId: "c1", toolName: "read" } },
		];
		await bootstrap(dir, branch);
		assert.equal(await call("write", { path: file, content: "hello!\n" }), undefined);
	});

	it("respects exempt globs, warn mode and enabled:false", async () => {
		const generated = join(dir, ".cache", "generated");
		mkdirSync(generated, { recursive: true });
		const generatedFile = join(generated, "a.ts");
		writeFileSync(generatedFile, "generated\n");
		mkdirSync(join(dir, ".pi"), { recursive: true });
		const configPath = join(dir, ".pi", "write-guard.json");

		writeFileSync(configPath, JSON.stringify({ exempt: ["**/generated/**"] }));
		await bootstrap(dir);
		assert.equal(await call("write", { path: generatedFile, content: "x\n" }), undefined);

		const other = join(dir, "warned.txt");
		writeFileSync(other, "a\n");
		writeFileSync(configPath, JSON.stringify({ mode: "warn" }));
		await bootstrap(dir);
		assert.equal(await call("write", { path: other, content: "b\n" }), undefined);

		writeFileSync(configPath, JSON.stringify({ enabled: false }));
		await bootstrap(dir);
		assert.equal(await call("write", { path: other, content: "c\n" }), undefined);
	});

	it("honours per-gate severity: not_read off leaves staleness armed", async () => {
		const file = join(dir, "per-code.txt");
		writeFileSync(file, SMALL);
		mkdirSync(join(dir, ".pi"), { recursive: true });
		const configPath = join(dir, ".pi", "write-guard.json");
		writeFileSync(configPath, JSON.stringify({ codes: { not_read: "off" } }));
		await bootstrap(dir);

		// not_read is off, so an unread blind clobber passes...
		assert.equal(await call("write", { path: file, content: "totally\ndifferent\n" }), undefined);

		// ...but staleness still fires for a file read before an external change.
		writeFileSync(file, SMALL);
		await result("read", { path: file });
		writeFileSync(file, `${SMALL}external\n`);
		const bumped = new Date(Date.now() + 5000);
		utimesSync(file, bumped, bumped);
		const res = blocked(await call("write", { path: file, content: SMALL }));
		assert.match(res.reason, /modified_since_read/);
	});

	it("honours codes.not_read: warn (notifies, still writes)", async () => {
		const file = join(dir, "warned-code.txt");
		writeFileSync(file, "alpha\nbeta\n");
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "write-guard.json"), JSON.stringify({ codes: { not_read: "warn" } }));
		await bootstrap(dir);

		assert.equal(await call("write", { path: file, content: "gamma\ndelta\n" }), undefined);
	});

	it("blocks bash file mutations by default (0.4.0 起), and can be relaxed to warn per config", async () => {
		// 工作区本身在 os.tmpdir() 下，而 §2.6 放行临时目录里的重定向；把 os.tmpdir() 指到一个子目录，
		// 这个目标才是「非临时目录里已存在的文件」。
		const previousTmpdir = process.env.TMPDIR;
		const fakeTmp = join(dir, "scratch");
		process.env.TMPDIR = fakeTmp;
		mkdirSync(fakeTmp, { recursive: true });
		try {
			const file = join(dir, "out.txt");
			writeFileSync(file, "keep\n");
			await bootstrap(dir);

			// 0.4.0 起默认 block：同一条命令必须被挡住（临时目录豁免已修，见 bashgate 的 defaultTmpDirs）。
			const res = blocked(await call("bash", { command: `echo x > ${file}` }));
			assert.match(res.reason, /bash_mutation/);
			assert.equal(readFileSync(file, "utf8"), "keep\n");

			// 显式 warn 仍能退回「只提示、照跑」（留一条降级通道：老用户/特殊仓可以用）。
			mkdirSync(join(dir, ".pi"), { recursive: true });
			const configPath = join(dir, ".pi", "write-guard.json");
			writeFileSync(configPath, JSON.stringify({ codes: { bash_mutation: "warn" } }));
			await bootstrap(dir);
			// warn：不拦（这一步只断言「不返回 blocked」，命令真跑不跑归宿主）
			assert.equal(await call("bash", { command: `echo y > ${file}` }), undefined);
		} finally {
			if (previousTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previousTmpdir;
		}
	});

	it("never touches files itself and passes other tools through", async () => {
		const file = join(dir, "untouched.txt");
		writeFileSync(file, "keep\n");
		await bootstrap(dir);
		assert.equal(await call("read", { path: file }), undefined);
		assert.equal(await call("bash", { command: "true" }), undefined);
		assert.equal(readFileSync(file, "utf8"), "keep\n");
	});
});

// 2026-12-06 审计 §2.4–2.6：三条边界的行为面（单元层在 config/readstate/bashgate 的用例里）。
// 2026-12-18 档位 B：warn 必须模型可见（tool_result.content 追加 `[write-guard warn: <code>] ...`），
// 且 `warn_after_block` = 同一命令/内容第一次硬拦、之后只警告。
describe("model-visible warnings", () => {
	it("blocks the first bash mutation, then appends a warn note while keeping details/structuredContent", async () => {
		const previousTmpdir = process.env.TMPDIR;
		const fakeTmp = join(dir, "scratch");
		process.env.TMPDIR = fakeTmp;
		mkdirSync(fakeTmp, { recursive: true });
		try {
			const file = join(dir, "out.txt");
			writeFileSync(file, "keep\n");
			await bootstrap(dir);
			const command = `echo x > ${file}`;

			const first = blocked(await call("bash", { command }, { toolCallId: "b1" }));
			assert.match(first.reason, /bash_mutation/);
			// 默认 redirect 档是 warn_after_block：理由必须说明下次重发会带警告放行，而不是第三次放行。
			assert.match(first.reason, /next identical attempt is released with a warning/);
			assert.doesNotMatch(first.reason, /third identical attempt is released/);

			// 同一命令第二次：不拦，但在 tool_result 里给模型一行可执行提示。
			assert.equal(await call("bash", { command }, { toolCallId: "b2" }), undefined);
			const details = { exitCode: 0, stdout: "x\n" };
			const res = (await result("bash", { command }, {
				toolCallId: "b2",
				content: [{ type: "text", text: "x\n" }],
				details,
				structuredContent: { ok: true },
			})) as
				| { content?: Array<{ type: string; text?: string }>; details?: unknown; structuredContent?: unknown }
				| undefined;
			assert.ok(res, "tool_result 应返回注入 warn 的结果");
			const text = (res.content ?? []).map((b) => b.text ?? "").join("\n");
			assert.match(text, /^x\s*$/m, "原有工具输出不能被替换掉");
			assert.match(text, /\[write-guard warn: bash_mutation:redirect\]/);
			assert.doesNotMatch(text, /^write blocked by write-guard/);
			assert.doesNotMatch(text, /^write-guard: this bash command/);
			assert.deepEqual(res.details, details, "details 必须原样回传");
			assert.deepEqual(res.structuredContent, { ok: true }, "structuredContent 必须原样回传");
		} finally {
			if (previousTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previousTmpdir;
		}
	});

	it("plain warn mode appends the note on the first call without blocking", async () => {
		const file = join(dir, "warned.txt");
		writeFileSync(file, "alpha\nbeta\n");
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "write-guard.json"), JSON.stringify({ codes: { not_read: "warn" } }));
		await bootstrap(dir);

		assert.equal(await call("write", { path: file, content: "gamma\ndelta\n" }, { toolCallId: "w1" }), undefined);
		const res = (await result(
			"write",
			{ path: file, content: "gamma\ndelta\n" },
			{ toolCallId: "w1", content: [{ type: "text", text: "wrote" }] },
		)) as { content?: Array<{ type: string; text?: string }> } | undefined;
		const text = (res?.content ?? []).map((b) => b.text ?? "").join("\n");
		assert.match(text, /wrote/);
		assert.match(text, /\[write-guard warn: not_read\]/);
	});

	it("still injects the note when the tool result is an error", async () => {
		const file = join(dir, "errored.txt");
		writeFileSync(file, "alpha\nbeta\n");
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "write-guard.json"), JSON.stringify({ codes: { not_read: "warn" } }));
		await bootstrap(dir);

		await call("write", { path: file, content: "gamma\ndelta\n" }, { toolCallId: "e1" });
		const res = (await fire(
			"tool_result",
			{
				toolName: "write",
				input: { path: file, content: "gamma\ndelta\n" },
				toolCallId: "e1",
				isError: true,
				content: [{ type: "text", text: "EACCES: permission denied" }],
				details: { note: "kept" },
			},
			ctxFor(dir),
		)) as { content?: Array<{ type: string; text?: string }>; details?: unknown } | undefined;
		const text = (res?.content ?? []).map((b) => b.text ?? "").join("\n");
		assert.match(text, /\[write-guard warn: not_read\]/);
		assert.match(text, /EACCES/);
		assert.deepEqual(res?.details, { note: "kept" });
	});

	it("rebuild clears attempts and pending warnings, so a new session blocks the same bash command again", async () => {
		const previousTmpdir = process.env.TMPDIR;
		const fakeTmp = join(dir, "scratch");
		process.env.TMPDIR = fakeTmp;
		mkdirSync(fakeTmp, { recursive: true });
		try {
			const file = join(dir, "again.txt");
			writeFileSync(file, "keep\n");
			await bootstrap(dir);
			const command = `echo x > ${file}`;

			blocked(await call("bash", { command }, { toolCallId: "a1" }));
			assert.equal(await call("bash", { command }, { toolCallId: "a2" }), undefined, "同一命令第二次只警告");

			// 新会话（session_start）重建：attempts 与待送达的警告都必须清掉。
			await bootstrap(dir);
			const stale = await result("bash", { command }, { toolCallId: "a2", content: [{ type: "text", text: "old" }] });
			assert.equal(stale, undefined, "上一会话登记的 pending 警告不得跨会话注入");
			blocked(await call("bash", { command }, { toolCallId: "a3" }));
		} finally {
			if (previousTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previousTmpdir;
		}
	});
});

describe("edges", () => {
	it("hot-reloads the project config on mtime change, at most once per second", async () => {
		const file = join(dir, "hot.txt");
		writeFileSync(file, SMALL);
		mkdirSync(join(dir, ".pi"), { recursive: true });
		const configPath = join(dir, ".pi", "write-guard.json");
		writeFileSync(configPath, JSON.stringify({ codes: { not_read: "block" } }));
		await bootstrap(dir);
		// 内容每次都不同，避开「第三次相同尝试放行」的退路。
		blocked(await call("write", { path: file, content: "x1\ny1\n" }));

		// 改配置不必 /reload：mtime 变了且过了限频窗口就重新解析。
		const realNow = Date.now();
		mock.timers.enable({ apis: ["Date"], now: realNow });
		try {
			writeFileSync(configPath, JSON.stringify({ codes: { not_read: "off" } }));
			// mtime 必须真的变（两次写入可能落在同一毫秒），否则测不到 mtime 判据。
			utimesSync(configPath, new Date(realNow + 5000), new Date(realNow + 5000));
			mock.timers.setTime(realNow + 500);
			// 阴性对照：限频窗口（1s）内不重载，仍然是旧配置。
			blocked(await call("write", { path: file, content: "x2\ny2\n" }));
			mock.timers.setTime(realNow + 2000);
			assert.equal(await call("write", { path: file, content: "x3\ny3\n" }), undefined);
		} finally {
			mock.timers.reset();
		}
	});

	it("does not treat a path alias as an unread file", async () => {
		const real = join(dir, "aliased.ts");
		writeFileSync(real, "alpha\nbeta\ngamma\ndelta\n");
		const link = join(dir, "alias-link.ts");
		symlinkSync(real, link);
		await bootstrap(dir);
		// 通过软链读、通过真实路径写：同一个文件，必须是同一个键。
		await result("read", { path: link });
		assert.equal(await call("write", { path: real, content: "totally\ndifferent\n" }), undefined);

		// 阴性对照：真正没读过的另一个文件照旧被 not_read 拦住。
		const other = join(dir, "unread.ts");
		writeFileSync(other, "alpha\nbeta\ngamma\ndelta\n");
		blocked(await call("write", { path: other, content: "totally\ndifferent\n" }));
	});

	it("isolates read state between two mounted host instances", async () => {
		const file = join(dir, "isolated.txt");
		writeFileSync(file, SMALL);
		const first = mount(register);
		const second = mount(register);
		await first.fire("session_start", { reason: "startup" }, ctxFor(dir));
		await second.fire("session_start", { reason: "startup" }, ctxFor(dir));

		await first.fire(
			"tool_result",
			{ toolName: "read", input: { path: file }, isError: false, details: { truncation: { truncated: false } } },
			ctxFor(dir),
		);
		// Host 1 saw the file, so its write passes; host 2 never read it and must still block.
		assert.equal(
			await first.fire("tool_call", { toolName: "write", input: { path: file, content: "totally\ndifferent\n" } }, ctxFor(dir)),
			undefined,
		);
		const res = blocked(
			await second.fire("tool_call", { toolName: "write", input: { path: file, content: "totally\ndifferent\n" } }, ctxFor(dir)),
		);
		assert.match(res.reason, /not_read/);
	});

	it("lets a bash redirect to a new or temp file through, still flags a real file", async () => {
		const previousTmpdir = process.env.TMPDIR;
		const fakeTmp = join(dir, "scratch");
		process.env.TMPDIR = fakeTmp;
		mkdirSync(fakeTmp, { recursive: true });
		try {
			mkdirSync(join(dir, ".pi"), { recursive: true });
			writeFileSync(join(dir, ".pi", "write-guard.json"), JSON.stringify({ codes: { bash_mutation: "block" } }));
			await bootstrap(dir);

			const tracked = join(dir, "app.js");
			writeFileSync(tracked, "keep\n");
			// 临时目录里的日志 / 新建文件：不是绕门禁改文件。
			assert.equal(await call("bash", { command: `node bench.mjs > ${join(fakeTmp, "bench.log")}` }), undefined);
			assert.equal(await call("bash", { command: `node bench.mjs > ${join(dir, "fresh.log")}` }), undefined);
			// 阴性对照：非临时目录里已存在的文件仍然被拦。
			blocked(await call("bash", { command: `echo x > ${tracked}` }));
		} finally {
			if (previousTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previousTmpdir;
		}
	});
});
