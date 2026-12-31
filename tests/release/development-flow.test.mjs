// B5 独立联验。仅在禁外网、私有 PID、临时 HOME 的一次性 Linux 沙盒中运行。
// 项目专属 baseline.json 需挂入 A2 历史样本；只读 B2 已备材料，真实 Pi 在 PATH。
// 快照须为空，试用目录须不存在；只保留快照供同一沙盒复查，不清理既有用户缓存。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { baselinePaths, readBaseline } from "../../scripts/release/baseline.mjs";
import { buildSnapshot, deriveSnapshotId, sriOfFile, verifySnapshot } from "../../scripts/release/snapshot.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const { baselineFile, cacheDir } = baselinePaths(root);
const candidate = "4abf8a59a89612c22385464da68b66593f8c9d44";
const published = "cb134b075a50f1096b377ea8ddfdef5965cf49e0";
const auto = "pi-auto-unattended", mailbox = "pi-mailbox";
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = file => sha256(fs.readFileSync(file));
const pids = () => fs.readdirSync("/proc").filter(n => /^\d+$/.test(n)).sort();

function checkIsolation() {
	assert.deepEqual(Object.keys(os.networkInterfaces()), ["lo"], "需禁外网且只允许回环");
	assert.equal(fs.readFileSync("/proc/net/route", "utf8").trim().split("\n").length, 1);
	for (const proto of ["tcp", "tcp6"]) {
		const rows = fs.readFileSync(`/proc/net/${proto}`, "utf8").trim().split("\n").slice(1);
		assert.ok(!rows.some(row => row.trim().split(/\s+/)[3] === "0A"), "隔离空间存在 TCP 监听");
	}
	assert.equal(process.env.PI_CODING_AGENT_DIR, undefined);
	assert.equal(fs.existsSync(path.join(os.homedir(), ".pi")), false, "需独立空 HOME");
}

function run(bin, args, reject) {
	const r = spawnSync(bin, args, { cwd: root, encoding: "utf8", timeout: 240_000, maxBuffer: 4 << 20 });
	assert.ifError(r.error);
	assert.equal(r.status, reject ? 1 : 0, `${bin} ${args[0]} exit=${r.status} ${r.stderr.trim().slice(-500)}`);
	if (reject) {
		assert.match(r.stderr, reject);
		assert.doesNotMatch(r.stdout, /PASS local|"snapshotId"/);
		return;
	}
	return JSON.parse(r.stdout);
}
const cli = (...args) => run("python3", ["bin/pi-plugins", ...args, "--json"]);

function pending(dev, old, name) {
	const { record, meta, sets, summary, reasons } = cli("pending", "--ref", candidate, "--base", published,
		"--snapshot", dev.snapshotId, "--baseline-snapshot", old.snapshotDir, "--try", name);
	assert.equal(record.sourceCommit, candidate);
	assert.equal(record.baselineId, dev.manifest.baselineId);
	assert.equal(meta.snapshot.id, dev.snapshotId);
	assert.equal(meta.baselineSnapshot.id, old.snapshotId);
	assert.deepEqual(summary, { total: 30, unchanged: 29, pending: 1, deferred: 0, blocked: 0 });
	assert.deepEqual(sets.release.packages, [auto]);
	assert.equal(record.packages[auto].status, "pending");
	assert.equal(record.packages[auto].suggestedVersion, "8.2.1");
	assert.equal(reasons[auto].changes.changed.length, 6);
	assert.deepEqual(sets.tryInstall.entries, [name]);
	assert.deepEqual(sets.tryInstall.unavailable, []);
	return [...sets.tryInstall.localCandidates, ...sets.tryInstall.externalRequirements].sort();
}

// 只看 Pi 消费者阶段的 install.json，不把 registry 导入或预检 GET 算作实装。
function checkConsumer(t, snapshot, trial) {
	const { name, registry, installed, installDir, snapshotId } = trial;
	assert.equal(installDir, path.join(cacheDir, "trials", snapshotId, name));
	const agent = path.join(installDir, "agent");
	const npm = path.join(agent, "npm");
	assert.deepEqual(json(path.join(agent, "settings.json")), { packages: [`npm:${name}`] });
	const lock = json(path.join(npm, "package-lock.json")).packages;
	const hidden = json(path.join(npm, "node_modules/.package-lock.json")).packages;
	assert.deepEqual(Object.keys(lock[""].dependencies), [name]);
	const receipt = json(path.join(installDir, "install.json"));
	assert.equal(receipt.name, name);
	assert.equal(receipt.snapshotId, snapshotId);
	assert.equal(receipt.registry, registry);
	const paths = new Set();
	for (const pkg of installed) {
		const key = `node_modules/${pkg.name}`;
		const entry = lock[key];
		assert.deepEqual(entry, hidden[key]);
		const actual = json(path.join(npm, key, "package.json"));
		assert.equal(actual.name, pkg.name);
		assert.equal(actual.version, pkg.version);
		assert.equal(entry.version, pkg.version);
		assert.equal(entry.integrity, pkg.sri);
		const tgz = `/${pkg.name}/-/${pkg.name}-${pkg.version}.tgz`;
		assert.equal(entry.resolved, registry + tgz);
		assert.equal(pkg.resolved, entry.resolved);
		paths.add(`/${pkg.name}`);
		paths.add(tgz);
		const source = snapshot.manifest.packages[pkg.name];
		if (source) {
			assert.equal(pkg.version, source.version);
			assert.equal(pkg.sri, source.sri);
			assert.equal(pkg.sri, sriOfFile(path.join(snapshot.snapshotDir, source.artifact)));
		} else {
			assert.equal(pkg.name, "pi-hub-client");
			const external = json(path.join(cacheDir, "b2/materials/package-lock.json")).packages[key];
			assert.equal(pkg.version, external.version);
			assert.equal(pkg.sri, external.integrity);
		}
	}
	const fetched = new Set();
	for (const req of receipt.requests) {
		assert.equal(req.remoteAddress, "127.0.0.1");
		assert.equal(req.method, "GET");
		assert.ok(paths.has(req.path));
		if (req.statusCode === 200) fetched.add(req.path);
		else assert.ok(req.statusCode === 304 && !req.path.endsWith(".tgz"));
	}
	assert.deepEqual(fetched, paths);
	t.diagnostic(`${name} ${snapshotId} consumer GET ${registry} ${JSON.stringify(receipt.requests.map(r => [r.path, r.statusCode]))}`);
	for (const p of installed) t.diagnostic(`${p.name}@${p.version} ${p.sri} ${p.resolved}`);
}

async function trial(t, snapshot, name, prior) {
	const args = prior ? ["--snapshot", snapshot.snapshotId] : ["--ref", snapshot.manifest.source.commit];
	const result = cli("try", name, ...args);
	const { installed, load, registry, sri, version } = result;
	assert.equal(result.name, name);
	assert.equal(result.snapshotId, snapshot.snapshotId);
	assert.equal(result.sourceCommit, snapshot.manifest.source.commit);
	assert.equal(result.reused, Boolean(prior));
	assert.equal(version, snapshot.manifest.packages[name].version);
	assert.equal(sri, installed.find(p => p.name === name).sri);
	assert.match(registry, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
	await assert.rejects(fetch(registry, { signal: AbortSignal.timeout(2000) }), e => e.cause?.code === "ECONNREFUSED");
	assert.equal(load.list, `npm:${name}`);
	if (name === auto) {
		// 不只信 CLI 和锁的自报值：同号两个提交间确有变化的文件直接对照 Git 对象。
		const file = "src/policy/model-text.ts";
		const source = execFileSync("git", ["show", `${result.sourceCommit}:pi-auto-unified/pi-auto/${file}`], { cwd: root });
		const actual = digest(path.join(result.installDir, "agent/npm/node_modules", auto, file));
		assert.equal(actual, sha256(source));
		t.diagnostic(`${result.sourceCommit} installed ${file} sha256=${actual}`);
		assert.deepEqual([...load.rpc.commands].sort(), ["astra-guard", "auto", "boot-inbox"]);
		assert.equal(load.rpc.boot, "no-brief");
		assert.ok(load.lease.leasePosts > 0);
		assert.deepEqual(load.lease.filter.extensions, ["extensions/pi-auto-lease.ts"]);
	} else {
		assert.equal(load.cli, "mailbox-send --list");
		assert.deepEqual(load.rpc, { commands: ["mailbox"], presenceFiles: 1 });
	}
	if (prior) {
		assert.equal(result.installDir, prior.installDir);
		assert.equal(registry, prior.registry);
		assert.deepEqual(installed, prior.installed);
	} else checkConsumer(t, snapshot, result);
	t.diagnostic(`${prior ? "reopen" : "install"} ${name}@${version} ${sri} ${registry} ECONNREFUSED ${JSON.stringify(load)}`);
	return result;
}

// B4 也要独占新建 trials。只递归删除本次确认新装的根，父目录若混入其他产物则拒绝删除。
function coldInstaller(t) {
	assert.equal(fs.realpathSync(cacheDir), cacheDir, "缓存路径不可含软链");
	const snapshots = path.join(cacheDir, "snapshots");
	const existing = fs.lstatSync(snapshots, { throwIfNoEntry: false });
	assert.ok(!existing || (existing.isDirectory() && !fs.readdirSync(snapshots).length), "需空 snapshots 缓存，请另开隔离沙盒");
	const trials = path.join(cacheDir, "trials");
	fs.mkdirSync(trials, { mode: 0o700 }); // 已存在（包括空目录或软链）即失败，不接管
	const owned = new Map();
	function remember(dir, install = false) {
		if (!owned.has(dir)) owned.set(dir, { stat: fs.lstatSync(dir), install });
	}
	remember(trials);
	t.after(() => {
		for (const [dir, { stat, install }] of [...owned].reverse()) {
			assert.equal(fs.realpathSync(dir), dir);
			const current = fs.lstatSync(dir);
			assert.ok(current.isDirectory() && current.dev === stat.dev && current.ino === stat.ino, `试用目录已被替换：${dir}`);
			if (install) fs.rmSync(dir, { recursive: true });
			else fs.rmdirSync(dir);
		}
	});
	return async (snapshot, name) => {
		const result = await trial(t, snapshot, name);
		remember(path.dirname(result.installDir));
		remember(result.installDir, true);
		return result;
	};
}

// 只改一次性副本。缺包用自洽的快照 ID，确保实际走到 B3 的依赖检查而非 ID 校验。
function rejectBrokenCopies(t, dev, old) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "development-flow-"));
	t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
	const reject = (dir, pattern) => run(process.execPath, ["scripts/check-clean-agent.mjs", "--local-snapshot", dir, auto], pattern);
	const bad = path.join(tmp, dev.snapshotId);
	fs.cpSync(dev.snapshotDir, bad, { recursive: true });
	const target = path.join(bad, dev.manifest.packages[auto].artifact);
	fs.unlinkSync(target);
	fs.copyFileSync(path.join(old.snapshotDir, old.manifest.packages[auto].artifact), target);
	reject(bad, /FAIL local .*pi-auto-unattended 的产物字节与 manifest 摘要不符/);
	const manifest = structuredClone(dev.manifest);
	const missing = manifest.packages["pi-auto-core"];
	delete manifest.packages[missing.name];
	manifest.snapshotId = deriveSnapshotId(manifest);
	const partial = path.join(tmp, manifest.snapshotId);
	fs.cpSync(dev.snapshotDir, partial, { recursive: true });
	fs.unlinkSync(path.join(partial, missing.artifact));
	const file = path.join(partial, "manifest.json");
	fs.unlinkSync(file);
	fs.writeFileSync(file, JSON.stringify(manifest), { flag: "wx" });
	reject(partial, /FAIL local 快照缺少依赖 pi-auto-core/);
	t.diagnostic("--local-snapshot: 同号旧 Auto tgz → 1 摘要不符；缺 pi-auto-core → 1 缺少依赖");
}

test("A+B 冷缓存断网：历史基线 → 仅 Auto 待发 → 两根真装 → 同号切换、拒绝坏包与回退", async t => {
	checkIsolation();
	const before = pids();
	const install = coldInstaller(t);
	assert.ok(process.env.npm_config_cache, "需显式隔离 npm 客户端缓存");
	assert.deepEqual(fs.readdirSync(process.env.npm_config_cache), [], "需隔离空 npm 客户端缓存");
	const baseline = readBaseline(baselineFile);
	assert.equal(baseline.packages[auto]?.sourceCommit, published, "需 A2 历史样本，不使用当前生产基线");
	const input = digest(baselineFile);
	t.diagnostic(`lo only; empty snapshots/trials/npm cache; baseline ${baseline.baselineId} sha256=${input}`);
	async function build(ref) {
		const built = await buildSnapshot({ root, ref, baselineId: baseline.baselineId });
		assert.equal(built.reused, false);
		const snap = verifySnapshot(built.snapshotDir, { formal: true });
		assert.equal(snap.manifest.source.commit, ref);
		assert.equal(snap.manifest.baselineId, baseline.baselineId);
		assert.equal(snap.manifest.packages[auto].version, "8.2.0");
		t.diagnostic(`${ref} ${snap.snapshotId} ${JSON.stringify(snap.manifest.toolchain)}`);
		return snap;
	}
	const dev = await build(candidate), old = await build(published);
	assert.equal(old.manifest.packages[auto].sri, baseline.packages[auto].sri);
	for (const [name, entry] of Object.entries(dev.manifest.packages)) {
		if (name !== auto) assert.equal(entry.sri, baseline.packages[name].sri, name);
	}
	assert.notEqual(dev.manifest.packages[auto].sri, old.manifest.packages[auto].sri);
	const autoPlan = pending(dev, old, auto), mailPlan = pending(dev, old, mailbox);
	t.diagnostic("pending: 29 unchanged, 1 pending (Auto 8.2.0 → 8.2.1, 6 changed files), 0 blocked/deferred");
	const a = await install(dev, auto);
	const m = await install(dev, mailbox);
	assert.notEqual(a.installDir, m.installDir);
	assert.deepEqual(a.installed.map(p => p.name).sort(), autoPlan);
	assert.deepEqual(m.installed.map(p => p.name).sort(), mailPlan);
	const b = await install(old, auto);
	assert.notEqual(a.sri, b.sri);
	rejectBrokenCopies(t, dev, old);
	run("python3", ["bin/pi-plugins", "try", "--snapshot", dev.snapshotId, "--json"], /多个试用根/);
	await trial(t, dev, auto, a);
	await trial(t, dev, mailbox, m);
	assert.equal(digest(baselineFile), input);
	checkIsolation();
	assert.deepEqual(pids(), before, "有临时进程残留");
	t.diagnostic(`ambiguous ID → 1; baseline unchanged; no HOME/.pi, TCP listeners or extra PIDs (before/after ${before})`);
});
