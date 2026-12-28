import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

// Exercise the real installer + tmux with an isolated socket and a fake pi. No model or service calls.
function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "pi-boot-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const env = { HOME: home, XDG_CONFIG_HOME: join(home, "cfg"), TMUX_TMPDIR: home, PATH: home + ":/usr/bin:/bin" };
	const run = (file, ...args) => spawnSync(file, args, { cwd: import.meta.dirname, env, encoding: "utf8", timeout: 10000 });
	const install = () => assert.equal(run("sh", "install.sh").status, 0);
	const start = (...args) => run(process.execPath, join(home, ".local/lib/pi-auto-start/start.mjs"), ...args);
	const config = join(env.XDG_CONFIG_HOME, "pi-auto/workspaces");
	install();
	return { home, config, install, start, run };
}

test("empty by default; reinstall preserves list, canonical paths deduplicate and invalid entries are diagnosed", (t) => {
	const { home, config, install, start } = fixture(t);
	assert.equal(start().stdout, "");
	const dir = join(home, "a b");
	mkdirSync(dir);
	symlinkSync(dir, join(home, "alias"));
	writeFileSync(config, "# ignored\n\nrelative\n~/a b\n~/alias\n~/absent\n" + dir + "\n");
	install();
	const preview = start("--dry-run");
	assert.equal(preview.status, 1);
	assert.match(preview.stderr, /workspaces:3:/);
	assert.match(preview.stderr, /workspaces:6:/);
	assert.equal(preview.stdout.trim().split("\n").length, 1);
	assert.ok(preview.stdout.trim().endsWith(dir));
	assert.notEqual(start("--dry-rnu").status, 0);
	const invalid = start();
	assert.equal(invalid.status, 1);
	assert.equal(invalid.stdout, "");
	assert.doesNotMatch(invalid.stderr, /pi executable not found/);
});

test("private terminals: exact cwd and loop flags, re-running skips live sessions", async (t) => {
	const { home, config, start, run } = fixture(t);
	if (run("tmux", "-V").error?.code === "ENOENT") return t.skip("tmux not installed");
	const dirs = ["a b", "proj;other"].map((name) => join(home, name));
	for (const dir of dirs) mkdirSync(dir);
	writeFileSync(config, dirs.join("\n"));
	writeFileSync(join(home, "pi"), '#!/bin/sh\nprintf "%s\\n" "$PWD" "$PI_BOOT $PI_AUTO_DEFAULT_ON $PI_AUTO_LOOP $PI_AUTO_HANDOFF $PI_AUTO_WECHAT_CLI" > flags\ni=0; while [ ! -f "$HOME/finished" ] && [ "$i" -lt 150 ]; do i=$((i+1)); sleep 0.05; done\n', { mode: 0o700 });
	try {
		const first = start();
		assert.equal(first.status, 0, first.stderr);
		assert.equal(first.stdout.match(/^started /gm)?.length, 2);
		const second = start();
		assert.equal(second.status, 0, second.stderr);
		assert.equal(second.stdout.match(/^running /gm)?.length, 2);
		for (const dir of dirs) {
			for (let i = 0; i < 100 && !existsSync(join(dir, "flags")); ++i) await sleep(10);
			assert.equal(readFileSync(join(dir, "flags"), "utf8"), dir + "\n1 1 on auto /dev/null\n");
		}
	} finally {
		writeFileSync(join(home, "finished"), "");
		for (let i = 0; i < 50 && run("tmux", "-L", "pi-auto-start", "list-sessions").status === 0; ++i) await sleep(20);
	}
});
