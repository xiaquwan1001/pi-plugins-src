// 真 Pi、真 Verdaccio；只在已准备 B2 材料、禁外网且允许回环的消费者环境运行。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { installLocalAgent, recheckLocalAgent } from "../../scripts/check-clean-agent.mjs";
import { buildSnapshot, deriveSnapshotId, sriOfFile, verifySnapshot } from "../../scripts/release/snapshot.mjs";
import { activeChildProcesses } from "../../scripts/release/registry/index.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const mailbox = "pi-mailbox", auto = "pi-auto-unattended", board = "pi-taskboard";
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true });

// 只制作负例；重算自身 SRI 和 snapshotId，确保命中的是消费者判据而非 B1 摘要失败。
function brokenSnapshot(snapshotDir, parentDir, mode) {
	const staging = fs.mkdtempSync(path.join(parentDir, "fixture-"));
	fs.cpSync(snapshotDir, staging, { recursive: true });
	const file = path.join(staging, "manifest.json");
	const manifest = json(file);
	if (mode === "missing") {
		delete manifest.packages["pi-auto-core"];
	} else {
		const pkg = manifest.packages[mode.startsWith("board-") ? board : auto];
		const tarball = path.join(staging, pkg.artifact);
		const cwd = fs.mkdtempSync(path.join(parentDir, "negative-"));
		execFileSync("tar", ["-xzf", tarball], { cwd });
		if (mode === "board-command") {
			fs.writeFileSync(path.join(cwd, "package", "extensions", "pi-taskboard.ts"), "export default () => {};\n");
		} else if (mode === "board-host") {
			const source = path.join(cwd, "package", "package.json");
			const m = json(source), host = "@earendil-works/pi-coding-agent";
			pkg.dependencies[host] = m.peerDependencies[host] = ">=999.0.0";
			fs.writeFileSync(source, JSON.stringify(m));
		} else if (mode === "floor") {
			const source = path.join(cwd, "package", "package.json");
			const m = json(source);
			pkg.dependencies["pi-auto-core"] = m.dependencies["pi-auto-core"] = ">=999.0.0";
			fs.writeFileSync(source, JSON.stringify(m));
		} else {
			fs.unlinkSync(path.join(cwd, "package", "extensions", "pi-auto.ts"));
		}
		const files = fs.readdirSync(cwd, { recursive: true }).filter((n) => fs.statSync(path.join(cwd, n)).isFile());
		fs.unlinkSync(tarball);
		execFileSync("tar", ["--format=ustar", "-czf", tarball, ...files], { cwd });
		pkg.sri = sriOfFile(tarball);
	}
	manifest.source.dirty = true;
	manifest.snapshotId = deriveSnapshotId(manifest);
	fs.unlinkSync(file);
	fs.writeFileSync(file, JSON.stringify(manifest));
	const dir = path.join(parentDir, manifest.snapshotId);
	fs.renameSync(staging, dir);
	return verifySnapshot(dir).snapshotDir;
}

async function expectRed(action, pattern) {
	await assert.rejects(action, (err) => {
		assert.equal(err.exitCode, 1, "前置不足不能算负例命中");
		assert.match(err.message, pattern);
		return true;
	});
}

function assertReceipt(result, snapshot) {
	assert.equal(result.snapshotId, snapshot.snapshotId);
	assert.equal(result.load.list, `npm:${result.name}`);
	assert.match(result.registry, /^http:\/\/127\.0\.0\.1:\d+$/);
	assert.ok(result.requests.every((r) => r.method === "GET" && r.remoteAddress === "127.0.0.1" && [200, 304].includes(r.statusCode)));
	assert.equal(new Set(result.installed.map((p) => p.name)).size, result.installed.length);
	for (const p of result.installed) {
		const expected = snapshot.manifest.packages[p.name];
		if (expected) {
			assert.equal(p.version, expected.version);
			assert.equal(p.sri, expected.sri);
		} else {
			assert.equal(p.name, "pi-hub-client");
			assert.match(p.sri, /^sha512-/);
		}
		assert.equal(new URL(p.resolved).origin, result.registry);
		assert.ok(result.requests.some((r) => r.statusCode === 200 && r.path === new URL(p.resolved).pathname));
	}
}

test("本地快照：真实 Pi 单根安装，关 registry 后重开并复核来源与加载", async (t) => {
	assert.deepEqual(Object.keys(os.networkInterfaces()), ["lo"], "真实安装必须在仅允许回环的沙盒内执行");
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clean-agent-test-"));
	t.after(() => remove(tmp));
	const snapshotDir = process.env.PI_CLEAN_AGENT_SNAPSHOT ?? (await buildSnapshot({
		root, ref: "HEAD", snapshotRoot: path.join(tmp, "snapshots"),
	})).snapshotDir;
	const snapshot = verifySnapshot(snapshotDir, { formal: true });
	const parentDir = path.join(tmp, "agents");
	fs.mkdirSync(parentDir);
	const run = (name, keep = true) => installLocalAgent({ name, snapshotDir, parentDir, keep });
	const a = await run(mailbox);
	const b = await run(auto);
	const c = await run(board);
	assert.equal(new Set([a.installDir, b.installDir, c.installDir]).size, 3);
	for (const result of [a, b, c]) {
		assertReceipt(result, snapshot);
		assert.deepEqual(json(path.join(result.agentDir, "settings.json")), { packages: [`npm:${result.name}`] });
		await assert.rejects(fetch(result.registry, { signal: AbortSignal.timeout(2000) }), (err) => err.cause?.code === "ECONNREFUSED");
		const again = await recheckLocalAgent({ name: result.name, snapshotDir, installDir: result.installDir });
		assert.deepEqual(again.installed, result.installed);
		assert.deepEqual(again.load.rpc, result.load.rpc);
	}
	assert.deepEqual(a.load.rpc, { commands: ["mailbox"], presenceFiles: 1 });
	assert.equal(a.load.cli, "mailbox-send --list");
	assert.deepEqual(b.load.rpc.commands.sort(), ["astra-guard", "auto", "boot-inbox", "timer"]);
	assert.equal(b.load.rpc.boot, "no-brief");
	assert.deepEqual(c.load.rpc.commands, ["board"]);
	assert.equal(c.load.contract, 2);
	assert.equal(c.load.cli, "taskboard create --draft + show");
	assert.deepEqual(c.installed.map(p => p.name).sort(), ["pi-auto-core", "pi-last-report", "pi-notify-core",
		"pi-plugin-kit", "pi-session-jsonl", board]);
	assert.ok(!fs.existsSync(path.join(c.agentDir, "state", "taskboard")));
	assert.ok(a.installed.some((p) => p.name === "pi-hub-client"));
	assert.ok(!b.installed.some((p) => ["pi-hub-client", "pi-auto-lease", "pi-auto-boot", "pi-auto-bg", "pi-auto-timer"].includes(p.name)));

	for (const [label, mode, pattern] of [
		["快照缺内部依赖，不得借用已发版", "missing", /缺少依赖 pi-auto-core/],
		["声明下限高于实际依赖", "floor", /下限不符.*pi-auto-core/],
		["包内扩展入口缺失", "entry", /入口 .*pi-auto/],
		["Taskboard 不得略过宿主版本", "board-host", /宿主版本不满足/],
		["Taskboard 安装成功但未注册命令", "board-command", /唯一 \/board/],
	]) await t.test(label, async () => {
		const broken = brokenSnapshot(snapshotDir, tmp, mode);
		const name = mode.startsWith("board-") ? board : auto;
		await expectRed(() => installLocalAgent({ snapshotDir: broken, name, parentDir, keep: true }), pattern);
		assert.equal(fs.readdirSync(parentDir).length, 3, "失败不得保留试用目录");
	});

	// 每个变体从同一份真实安装开始，避免一项损坏掩盖另一项。
	const mutation = (label, change, pattern) => t.test(label, async () => {
		const installDir = path.join(tmp, "changed");
		fs.cpSync(a.installDir, installDir, { recursive: true, verbatimSymlinks: true });
		try {
			const npm = path.join(installDir, "agent", "npm");
			const nm = path.join(npm, "node_modules");
			change({ npm, nm, pkg: path.join(nm, mailbox), receipt: path.join(installDir, "install.json") });
			await expectRed(() => recheckLocalAgent({ name: mailbox, snapshotDir, installDir }), pattern);
		} finally {
			remove(installDir);
		}
	});
	await mutation("同号旧内容，锁及 package.json 不动", ({ pkg }) => {
		fs.writeFileSync(path.join(pkg, "index.ts"), "export default () => {};\n");
	}, /安装内容摘要不符.*index.ts/);
	await mutation("嵌套旧库", ({ pkg }) => {
		const dir = path.join(pkg, "node_modules", "pi-plugin-kit");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "pi-plugin-kit", version: "0.0.1" }));
	}, /嵌套旧库/);
	await mutation("工作区软链混入", ({ nm }) => {
		const kit = path.join(nm, "pi-plugin-kit");
		remove(kit);
		fs.symlinkSync(path.join(root, "pi-plugin-kit"), kit);
	}, /软链.*pi-plugin-kit/);
	await mutation("同号、同 SRI，但锁来源被换", ({ npm }) => {
		for (const rel of ["package-lock.json", "node_modules/.package-lock.json"]) {
			const file = path.join(npm, rel);
			const lock = json(file);
			lock.packages[`node_modules/${mailbox}`].resolved = "file:old.tgz";
			fs.writeFileSync(file, JSON.stringify(lock));
		}
	}, /锁来源/);
	await mutation("消费者缺压缩包请求，不能以预检替代", ({ receipt }) => {
		const data = json(receipt);
		data.requests = data.requests.filter((r) => !r.path.endsWith(".tgz"));
		fs.writeFileSync(receipt, JSON.stringify(data));
	}, /缺消费者请求/);
	await mutation("额外资源来源", ({ npm }) => {
		fs.mkdirSync(path.join(npm, "..", "extensions"));
	}, /额外加载来源/);
	assert.deepEqual(activeChildProcesses(), []);
});
