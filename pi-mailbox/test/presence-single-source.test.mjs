// 单一真源：`presenceDir` 只由 pi-session-registry 定义，pi-mailbox 的 paths 只是再导出。
import assert from "node:assert/strict";
import test from "node:test";

import { presenceDir as registryPresenceDir, registryRoot } from "pi-session-registry/lib";
import { presenceDir } from "../src/paths.mjs";

test("presenceDir 单一真源：pi-mailbox 再导出 pi-session-registry 的同一实现", () => {
	assert.equal(presenceDir, registryPresenceDir, "必须是同一函数引用（不是第二份实现）");
	assert.equal(presenceDir("/tmp/mbx-root"), "/tmp/mbx-root/presence", "显式 root 口径一致");
	const prev = process.env.PI_MAILBOX_DIR;
	const dir = "/tmp/pi-mailbox-presence-dir-single-source";
	try {
		process.env.PI_MAILBOX_DIR = dir;
		assert.equal(presenceDir(), registryPresenceDir(registryRoot()), "默认根与 registryRoot 同口径");
		assert.equal(presenceDir(), `${dir}/presence`);
	} finally {
		if (prev === undefined) delete process.env.PI_MAILBOX_DIR;
		else process.env.PI_MAILBOX_DIR = prev;
	}
});
