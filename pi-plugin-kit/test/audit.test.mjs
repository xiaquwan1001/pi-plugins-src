// 审计旁路原语：根解析 / JSONL 落盘 / 家目录脱敏 / 失败不抛。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { audit, auditPath, auditRoot } from "../index.mjs";

let dir;
before(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-plugin-kit-audit-"));
});
after(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("auditRoot/auditPath：PI_AUTO_AGENT_STATE 优先，否则 <agentDir>/state/auto", () => {
	const state = join(dir, "state-override");
	const agent = join(dir, "agent");
	assert.equal(auditRoot({ env: { PI_AUTO_AGENT_STATE: ` ${state} ` } }), state, "env 去空白后优先");
	assert.equal(auditRoot({ env: { PI_CODING_AGENT_DIR: agent } }), join(agent, "state", "auto"));
	assert.equal(auditRoot({ env: { PI_CODING_AGENT_DIR: agent }, agentDir: join(dir, "explicit") }), join(dir, "explicit", "state", "auto"));
	assert.equal(auditPath({ env: { PI_AUTO_AGENT_STATE: state } }), join(state, "audit.log"));
});

test("audit：落 <autoRoot>/audit.log，JSONL 一行一条，ts 在最前，家目录前缀压成 ~", () => {
	const home = join(dir, "home-audit");
	const state = join(dir, "state-write");
	const file = join(state, "audit.log");
	audit(
		{ kind: "probe", file: join(home, "state", "auto", "audit.log"), nested: { cwd: home } },
		{ env: { HOME: home, PI_AUTO_AGENT_STATE: state } },
	);
	audit({ kind: "second" }, { env: { HOME: home, PI_AUTO_AGENT_STATE: state } });
	const lines = readFileSync(file, "utf8").trim().split("\n");
	assert.equal(lines.length, 2, "两次调用追加两行");
	const first = JSON.parse(lines[0]);
	assert.deepEqual(Object.keys(first), ["ts", "kind", "file", "nested"], "ts 在最前，字段保持原序");
	assert.equal(first.file, "~/state/auto/audit.log", "家目录前缀脱敏成 ~");
	assert.equal(first.nested.cwd, "~");
	assert.equal(JSON.parse(lines[1]).kind, "second");
});

test("audit：写失败吞掉不抛（根路径被普通文件占住）", () => {
	const blocker = join(dir, "blocked-root");
	writeFileSync(blocker, "x");
	assert.doesNotThrow(() => audit({ kind: "nope" }, { env: { PI_AUTO_AGENT_STATE: blocker } }));
	assert.equal(existsSync(join(blocker, "audit.log")), false);
});
