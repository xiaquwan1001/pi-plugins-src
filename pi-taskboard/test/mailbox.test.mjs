// reusableSessionFor 的 cwd 归一化口径（2026-12-18 mailbox API 收敛评估）：
// `~` 展开必须认调用方传入的 env（与 pump 的 env 同源），不能写死 process.env。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { reusableSessionFor } from "../src/mailbox.mjs";

test("reusableSessionFor：cwd 的 ~ 展开认传入 env", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "taskboard-mailbox-"));
	try {
		const home = path.join(root, "home");
		const proj = path.join(home, "proj");
		fs.mkdirSync(proj, { recursive: true });
		const real = fs.realpathSync(proj);
		const peer = { pid: 123, sessionId: "s1", busy: false, cwd: real };
		const got = reusableSessionFor([peer], "~/proj", new Set(), { HOME: home });
		assert.equal(got?.sessionId, "s1");
		assert.equal(reusableSessionFor([peer], "~/proj", new Set(), { HOME: path.join(root, "other") }), null);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
