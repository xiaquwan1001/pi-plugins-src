import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import * as presence from "pi-presence-contract";
import * as addressing from "../src/addressing.mjs";
import * as contract from "../src/contract.mjs";
import { mailboxRoot, presenceDir } from "../src/paths.mjs";

test("投递和名册只声明两个独立入口，writer 随包发布", () => {
	const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.deepEqual(manifest.pi.extensions, ["./index.ts", "./extensions/presence-writer.ts"]);
	assert.ok(manifest.files.includes("extensions"));
});

test("名册读写与路径直接复用 pi-presence-contract，不复制实现", () => {
	assert.equal(presenceDir, presence.presenceDir);
	for (const key of ["presenceDir", "pidAlive", "PRESENCE_REQUIRED", "readPresence"]) {
		assert.equal(addressing[key], presence[key], key);
		assert.equal(contract[key], presence[key], key);
	}
	assert.equal(addressing.listPresence, presence.listPresence);
	assert.equal(contract.writePresenceFile, presence.writePresenceFile);
	assert.equal(contract.MAILBOX_API_VERSION, presence.PRESENCE_CONTRACT_VERSION);
	assert.equal("writePresenceFile" in addressing, false);
});

test("mailboxRoot 与 writer 的 registryRoot 同口径，presenceDir 默认根跟随环境", () => {
	const home = "/tmp/mbx-home";
	for (const value of [undefined, " ", "~/custom", "/tmp/mbx-root"]) {
		const env = { HOME: home, PI_MAILBOX_DIR: value };
		assert.equal(mailboxRoot(env), presence.registryRoot(env));
	}
	assert.equal(presenceDir("/tmp/mbx-root"), "/tmp/mbx-root/presence");
	const prev = process.env.PI_MAILBOX_DIR;
	try {
		process.env.PI_MAILBOX_DIR = home;
		assert.equal(presenceDir(), presence.presenceDir(presence.registryRoot()));
		assert.equal(presenceDir(), home + "/presence");
	} finally {
		if (prev === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prev;
	}
});
