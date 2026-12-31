// 在只开放回环、B2 已准备、试用缓存为空的临时沙盒内跑。不要在真实用户目录造反例。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { snapshotPaths, verifySnapshot } from "../../scripts/release/snapshot.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { cacheDir, snapshotsDir } = snapshotPaths(root);
const auto = "pi-auto-unattended";
const mailbox = "pi-mailbox";
// 8.3.0 的同号修复与前一提交均已移除旧上传根，能通过当前快照隐私扫描。
const fix = "073f845d75d1d90e8c368a49bc73c30a83e2fcd8";
const cli = ["bin/pi-plugins", "try"];

function run(args, status = 0, options = {}) {
	const r = spawnSync("python3", args, { cwd: root, encoding: "utf8", timeout: 180_000, ...options });
	assert.ifError(r.error);
	assert.equal(r.status, status, `${args.join(" ")}\n${r.stderr}`);
	return r;
}

function red(args, pattern, options) {
	const r = run([...cli, ...args], 1, options);
	assert.equal(r.stdout, "");
	assert.match(r.stderr, pattern);
}

function trial(args, options) {
	const r = run([...cli, ...args, "--json"], 0, options);
	const result = JSON.parse(r.stdout); // stdout 中不能夹带 Verdaccio 日志
	const { snapshotId, sourceCommit, name, version, sri, installDir, installed, load } = result;
	const { manifest } = verifySnapshot(path.join(snapshotsDir, snapshotId), { formal: true });
	assert.equal(sourceCommit, manifest.source.commit);
	assert.equal(version, manifest.packages[name].version);
	assert.equal(sri, manifest.packages[name].sri);
	assert.equal(installed.find(p => p.name === name).sri, sri);
	assert.equal(installDir, path.join(cacheDir, "trials", snapshotId, name));
	assert.deepEqual(fs.readdirSync(path.join(installDir, "agent")).sort(), ["npm", "settings.json"]);
	assert.equal(load.list, `npm:${name}`);
	assert.equal(result.enter, `python3 bin/pi-plugins try ${name} --snapshot ${snapshotId} --enter`);
	assert.match(result.exit, /Ctrl\+D/);
	return result;
}

function assertClosed(result) {
	assert.match(result.registry, /^http:\/\/127\.0\.0\.1:\d+$/);
	return assert.rejects(fetch(result.registry, { signal: AbortSignal.timeout(2000) }), e => e.cause?.code === "ECONNREFUSED");
}

test("try 参数：不接受库、未支持的功能包、路径、歧义选项或透传 Pi 参数", () => {
	for (const name of ["pi-auto-core", "pi-undo-stack", "../pi-mailbox", "npm:pi-mailbox"]) {
		red([name, "--ref", "HEAD"], /仅支持单根/);
	}
	for (const value of ["../../elsewhere", "/tmp/other", "snapshot-1234", `snapshot-${"a".repeat(64)}/..`]) {
		red(["--snapshot", value], /无效快照 ID/);
	}
	red([auto, "--ref", "HEAD", "--snapshot", "x"], /用法/);
	red([auto, "--ref", "HEAD", "--ref", "HEAD^"], /重复/);
	red([auto, "--ref", "HEAD", "--enter"], /--enter/);
	red([auto, "--ref", "HEAD", "--agent-dir", "."], /agent-dir/);
});

test("真实 CLI：同版本不同内容 A → B → A；重开、切根及失败均不修改已验安装", async t => {
	assert.deepEqual(Object.keys(os.networkInterfaces()), ["lo"], "必须在仅允许回环的沙盒内执行");
	const trials = path.join(cacheDir, "trials");
	fs.mkdirSync(trials, { mode: 0o700 }); // 只对本测试独占的新目录做变异
	t.after(() => fs.rmSync(trials, { recursive: true, force: true }));
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "try-test-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const fake = path.join(tmp, "ordinary");
	fs.mkdirSync(fake);
	const settings = JSON.stringify({ packages: [path.join(root, "pi-mailbox")] });
	fs.writeFileSync(path.join(fake, "settings.json"), settings);
	const env = {
		PATH: process.env.PATH, HOME: fake, PI_CODING_AGENT_DIR: fake, PI_BIN: "invalid-pi",
		PI_AUTO_AGENT_STATE: fake, PI_MAILBOX_DIR: fake, NODE_OPTIONS: "--invalid-option-for-test",
		npm_config_userconfig: fake, TMPDIR: fake, LANG: "C.UTF-8",
	};
	const a = trial([auto, "--ref", fix], { env });
	assert.equal(a.sourceCommit, fix);
	assert.equal(a.reused, false);
	assert.deepEqual([...a.load.rpc.commands].sort(), ["astra-guard", "auto", "boot-inbox"]);
	assert.equal(a.load.rpc.boot, "no-brief");
	assert.ok(a.load.lease.leasePosts > 0);
	assert.deepEqual(a.load.lease.filter.extensions, ["extensions/pi-auto-lease.ts"]);
	await assertClosed(a);
	const b = trial([auto, "--ref", `${fix}^`]);
	assert.equal(b.sourceCommit, execFileSync("git", ["rev-parse", `${fix}^`], { cwd: root, encoding: "utf8" }).trim());
	assert.equal(a.version, b.version);
	assert.notEqual(a.snapshotId, b.snapshotId);
	assert.notEqual(a.sri, b.sri);
	assert.notEqual(a.installDir, b.installDir);
	await assertClosed(b);
	const reopen = ["--snapshot", a.snapshotId];
	const again = trial(reopen, { env });
	assert.equal(again.reused, true);
	assert.equal(again.installDir, a.installDir);
	assert.equal(again.registry, a.registry);
	assert.deepEqual(again.installed, a.installed);
	assert.deepEqual(again.load.rpc, a.load.rpc);
	t.diagnostic(`A→B→A ${auto}@${a.version} ${a.snapshotId} ${a.sri} → ${b.snapshotId} ${b.sri} → ${again.snapshotId}`);

	await t.test("失效 ID、错误根、失败构建和缺 Pi 不触发替代安装", () => {
		red(["--snapshot", `snapshot-${"f".repeat(64)}`], /SNAPSHOT_MISSING/);
		red([mailbox, ...reopen], /没有已通过/);
		red([auto, "--ref", "nonexistent-ref-for-try-test"], /GIT_FAILED/);
		const tools = path.join(tmp, "tools");
		fs.mkdirSync(tools);
		fs.symlinkSync(process.execPath, path.join(tools, "node"));
		const r = run([...cli, ...reopen], 77, { env: { PATH: `${tools}:/usr/bin:/bin` } });
		assert.match(r.stderr, /pi --version/);
		assert.deepEqual(fs.readdirSync(trials).sort(), [a.snapshotId, b.snapshotId].sort());
	});

	// 临时替换本用例新建的安装，恢复后必须仍能离线复验。绝不修改共享快照或 B2 材料。
	async function mutation(label, relative, change, pattern) {
		await t.test(label, () => {
			const target = path.join(a.installDir, relative);
			const saved = path.join(trials, ".saved");
			fs.renameSync(target, saved);
			try {
				change(target, saved);
				red([...reopen, "--enter"], pattern);
			} finally {
				fs.rmSync(target, { recursive: true, force: true });
				fs.renameSync(saved, target);
			}
		});
	}
	await mutation("拒绝根软链", "", (target, saved) => fs.symlinkSync(saved, target), /真实目录/);
	await mutation("拒绝 settings 软链", "agent/settings.json", (target, saved) => fs.symlinkSync(saved, target), /软链/);
	await mutation("拒绝未登记的来源", "agent/settings.json", target => fs.writeFileSync(target, settings), /唯一预期功能包/);
	await mutation("拒绝同号异快照安装记录", "install.json", target => fs.copyFileSync(path.join(b.installDir, "install.json"), target), /安装记录/);
	const rel = `agent/npm/node_modules/${auto}/src/units/session/model-policy.ts`;
	await mutation("锁和包名不变也拒绝同号旧内容", rel, target => fs.copyFileSync(path.join(b.installDir, rel), target), /安装内容摘要/);

	await t.test("双根必须消歧；原进入命令仍可用且仅加载所选根", async () => {
		const m = trial([mailbox, "--ref", fix]);
		assert.equal(m.snapshotId, a.snapshotId);
		assert.notEqual(m.installDir, a.installDir);
		assert.deepEqual(m.load.rpc, { commands: ["mailbox"], presenceFiles: 1 });
		await assertClosed(m);
		red(reopen, /多个试用根/);
		for (const entry of [a, m]) {
			const input = JSON.stringify({ id: "probe", type: "get_commands" }) + "\n";
			const output = run(entry.enter.split(" ").slice(1), 0, { env, input }).stdout;
			const events = output.trim().split("\n").map(s => JSON.parse(s));
			assert.ok(!events.some(e => e.type === "extension_error"));
			const res = events.find(e => e.id === "probe" && e.type === "response");
			assert.equal(res.success, true);
			const commands = res.data.commands.map(c => c.name);
			assert.equal(commands.includes("mailbox"), entry === m);
			assert.equal(commands.includes("auto"), entry === a);
			assert.equal(commands.includes("boot-inbox"), entry === a);
		}
		assert.deepEqual(trial([auto, ...reopen]).installed, a.installed);
	});

	await t.test("普通 agent 未被切换，原 doctor --offline 对实际源码路径仍明确报错", () => {
		assert.deepEqual(fs.readdirSync(fake), ["settings.json"]);
		assert.equal(fs.readFileSync(path.join(fake, "settings.json"), "utf8"), settings);
		const r = run(["bin/pi-plugins", "doctor", "--offline"], 1, { env: { ...env, NODE_OPTIONS: "" } });
		assert.match(r.stdout, /✗ .*pi-mailbox\s+指向本地工作区（生产必须走 npm:<pkg>）/);
	});
});
