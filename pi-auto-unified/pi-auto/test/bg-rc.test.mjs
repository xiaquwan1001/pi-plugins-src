// 退出码文件的读取口径（2026-12-14 公开镜像 CI flake 定位）。
//
// 现场：`pi-auto` 用例 ⑫ 在 GitHub runner 上偶发 `archived.rc` 期望 `'3'` 实得 `''`。
// 写方是 `/bin/bash -c '( cmd ) ; printf %s "$?" > rc'` —— shell **先截断后写**，读方（20 ms 轮询）
// 恰好落在两步之间就读到空串。空串不是合法退出码，只可能是这个窗口；把它当 rc 会让条目
// 「settledAt 已留档、rc 却空」，并且 `settledAt` 一写就不再重读 ⇒ 永远钉成空。
//
// 判据（阴性控制齐）：写完 → 原样返回；空文件 → `undefined`（回到「还没写，等下一轮」）；
// 只有空白同理；文件不存在 → `undefined`。这条不是「容忍坏数据」，是**不让一次读窗口把状态钉死**。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readJobRc } from "../src/units/bg/store.ts";

function withRcFile(content, fn) {
	const root = mkdtempSync(join(tmpdir(), "pi-auto-rc-"));
	const previous = process.env.PI_AUTO_AGENT_STATE;
	process.env.PI_AUTO_AGENT_STATE = root;
	const dir = join(root, "bg", "bg-test");
	const rcFile = join(dir, "rc");
	mkdirSync(dir, { recursive: true });
	if (content !== null) writeFileSync(rcFile, content);
	try {
		return fn({ id: "bg-test", log: join(dir, "out.log"), rcFile });
	} finally {
		if (previous === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = previous;
		rmSync(root, { recursive: true, force: true });
	}
}

test("readJobRc：空 rc 文件 = 「还没写」（不能当成 rc=\"\"），写完才认", () => {
	// 正路：真退出码原样返回（含换行/空白）。
	withRcFile("3", job => assert.equal(readJobRc(job), "3"));
	withRcFile("0\n", job => assert.equal(readJobRc(job), "0"));

	// 阴性控制 1：写方「先截断后写」的窗口 —— 空文件。
	withRcFile("", job => assert.equal(readJobRc(job), undefined));

	// 阴性控制 2：只有空白/换行同样算还没写。
	withRcFile("  \n", job => assert.equal(readJobRc(job), undefined));

	// 阴性控制 3：文件不存在（命令随宿主退出、rc 从未落盘）。
	withRcFile(null, job => assert.equal(readJobRc(job), undefined));
});
