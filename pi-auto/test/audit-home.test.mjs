// 审计字段里的绝对路径按 `$HOME` 前缀归约为 `~`（贴日志/公开面时不带本机家目录）；非 HOME 路径不动。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { audit } from "../src/contract.ts";

test("audit：$HOME 前缀归约为 ~（cwd/command/log 与嵌套字段都算），非 HOME 路径原样", () => {
	const saved = { home: process.env.HOME, state: process.env.PI_AUTO_AGENT_STATE };
	const root = mkdtempSync(join(tmpdir(), "pi-auto-audit-"));
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });
	process.env.HOME = home;
	process.env.PI_AUTO_AGENT_STATE = join(root, "state");
	try {
		audit({
			kind: "wake-delivered",
			cwd: join(home, "proj"),
			command: join(home, "bin", "run.sh"),
			log: join(home, "state", "auto", "audit.log"),
			outside: "/opt/elsewhere/proj",
			n: 2,
			nested: { dir: join(home, "a"), tags: [join(home, "b"), "/srv/c"] },
		});
		const line = JSON.parse(readFileSync(join(root, "state", "audit.log"), "utf8").trim());
		assert.equal(line.cwd, "~/proj");
		assert.equal(line.command, "~/bin/run.sh");
		assert.equal(line.log, "~/state/auto/audit.log");
		assert.equal(line.outside, "/opt/elsewhere/proj", "非 HOME 路径不动");
		assert.equal(line.n, 2, "非字符串字段不动");
		assert.deepEqual(line.nested, { dir: "~/a", tags: ["~/b", "/srv/c"] }, "嵌套对象/数组同样归约");
		assert.doesNotMatch(readFileSync(join(root, "state", "audit.log"), "utf8"), new RegExp(home));
	} finally {
		if (saved.home === undefined) delete process.env.HOME;
		else process.env.HOME = saved.home;
		if (saved.state === undefined) delete process.env.PI_AUTO_AGENT_STATE;
		else process.env.PI_AUTO_AGENT_STATE = saved.state;
		rmSync(root, { recursive: true, force: true });
	}
});
