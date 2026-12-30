// tests/release/snapshot.test.mjs — B1：提交快照与可复现打包的真实 npm pack 正/负例。
//
// 约定：
//   - 每个用例在临时目录复制 tests/release/fixtures/pack/monorepo 并 git init/commit，
//     快照缓存目录放在临时目录的仓外位置；真实 npm pack 全部 --ignore-scripts --offline，
//     独立 HOME/npm 配置，不下载或安装依赖，不写源码树。
//   - 断言覆盖：npm 11 数组 / npm 12 对象 pack 输出兼容；嵌套 workspace 按 npm 名定位；
//     同提交重复构建 SRI 一致；同版本改内容快照可区分；漏文件、篡改压缩包、dirty 转正式、
//     实际包内容命中隐私规则、缓存写进仓内或软链逃逸均失败。

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
	SNAPSHOT_LIFECYCLE_POLICY,
	SnapshotError,
	buildSnapshot,
	declaredTargets,
	deriveSnapshotId,
	discoverWorkspaces,
	packEntries,
	packEntry,
	snapshotPaths,
	sriOfBuffer,
	sriOfFile,
	verifySnapshot,
} from "../../scripts/release/snapshot.mjs";
import { baselinePaths } from "../../scripts/release/baseline.mjs";
import { FORMAT_VERSION, RECORD_FORMAT, RecordError, parseRecord, validateRecord, validateRecordSet } from "../../scripts/release/records.mjs";

const PACK_FIXTURES = new URL("./fixtures/pack/", import.meta.url);
const MONOREPO_FIXTURE = new URL("./fixtures/pack/monorepo/", import.meta.url);
const FIXED_NOW = new Date("2026-01-01T00:00:00.000Z");
const FIXED_ISO = FIXED_NOW.toISOString();

function makeTemp(t, prefix) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function runGit(repo, args) {
	return execFileSync("git", ["-C", repo, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function makeRepo(t, base, name = "repo") {
	const repo = path.join(base, name);
	fs.cpSync(fileURLToPath(MONOREPO_FIXTURE), repo, { recursive: true });
	runGit(repo, ["init", "-q"]);
	runGit(repo, ["config", "user.name", "fixture"]);
	runGit(repo, ["config", "user.email", "fixture@local"]);
	runGit(repo, ["add", "--", "package.json", "packages/leaf-a", "group/nested-b"]);
	runGit(repo, ["commit", "-q", "-m", "init"]);
	return { repo, commit: runGit(repo, ["rev-parse", "HEAD"]).trim() };
}

function commitFixture(repo, message, ...files) {
	runGit(repo, ["add", "--", ...files]);
	runGit(repo, ["commit", "-q", "-m", message]);
	return runGit(repo, ["rev-parse", "HEAD"]).trim();
}

function listTree(dir, rel = "", out = []) {
	for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
		if (entry.name === ".git") continue;
		const next = rel ? `${rel}/${entry.name}` : entry.name;
		if (entry.isDirectory()) listTree(dir, next, out);
		else if (entry.isFile()) out.push(next);
		else if (entry.isSymbolicLink()) out.push(`${next}->${fs.readlinkSync(path.join(dir, next))}`);
	}
	return out;
}

function treeDigest(dir) {
	const hash = createHash("sha256");
	for (const rel of listTree(dir).sort()) {
		hash.update(rel);
		hash.update("\0");
		if (!rel.includes("->")) hash.update(fs.readFileSync(path.join(dir, ...rel.split("/"))));
	}
	return hash.digest("hex");
}

function expectSnapshotError(fn, code) {
	assert.throws(fn, (error) => {
		assert.ok(error instanceof SnapshotError, `应抛 SnapshotError，实际是 ${error?.name}: ${error?.message}`);
		assert.equal(error.code, code, `期望错误码 ${code}，实际 ${error.code}: ${error.message}`);
		return true;
	});
}

async function expectSnapshotReject(promise, code) {
	await assert.rejects(promise, (error) => {
		assert.ok(error instanceof SnapshotError, `应抛 SnapshotError，实际是 ${error?.name}: ${error?.message}`);
		assert.equal(error.code, code, `期望错误码 ${code}，实际 ${error.code}: ${error.message}`);
		return true;
	});
}

test("兼容 npm 11 数组与 npm 12 对象 pack 输出，复用声明入口提取", () => {
	const npm11 = JSON.parse(fs.readFileSync(new URL("npm11-pack-array.json", PACK_FIXTURES), "utf8"));
	const npm12 = JSON.parse(fs.readFileSync(new URL("npm12-pack-object.json", PACK_FIXTURES), "utf8"));
	for (const parsed of [npm11, npm12]) {
		const entry = packEntry(parsed);
		assert.equal(entry.name, "@acme/leaf-a");
		assert.equal(entry.version, "1.0.0");
		assert.equal(entry.filename, "acme-leaf-a-1.0.0.tgz");
		assert.deepEqual(
			entry.files.map((file) => file.path).sort(),
			["README.md", "index.mjs", "lib/util.mjs", "package.json"],
		);
		assert.equal(packEntries(parsed).length, 1);
	}
	assert.equal(packEntry([]), undefined);
	assert.deepEqual(packEntries(null), []);

	const targets = declaredTargets({
		pi: { extensions: ["./index.mjs"], skills: ["./skills/demo"] },
		bin: { demo: "./bin/demo.mjs" },
		exports: { ".": "./index.mjs", "./sub": "./sub/index.mjs" },
		main: "./index.mjs",
	});
	for (const [p, why] of [
		["index.mjs", "pi.extensions"],
		["skills/demo", "pi.skills"],
		["bin/demo.mjs", "bin:demo"],
		["index.mjs", "main"],
	]) {
		assert.ok(targets.some((t) => t.path === p && t.why === why), `应声明入口 ${p} (${why})`);
	}
	assert.ok(targets.some((t) => t.path === "sub/index.mjs" && t.why.startsWith("exports[")), "应提取 exports 子路径");
});

test("嵌套 workspace 按 npm 名定位，重复包名与软链逃逸被拒绝", (t) => {
	const base = makeTemp(t, "pi-release-snapshot-ws-");
	const { repo } = makeRepo(t, base);
	const discovery = discoverWorkspaces(repo);
	assert.deepEqual(discovery.packages.map((pkg) => pkg.name), ["@acme/leaf-a", "@acme/nested-b"]);
	assert.equal(discovery.byName.get("@acme/leaf-a").path, "packages/leaf-a");
	assert.equal(discovery.byName.get("@acme/nested-b").path, "group/nested-b");
	assert.equal(discovery.byName.get("@acme/nested-b").version, "2.3.4");

	// 递归声明 workspaces：嵌套包自己的 child 也能定位。
	const nestedPkgFile = path.join(repo, "group/nested-b/package.json");
	const nestedPkg = JSON.parse(fs.readFileSync(nestedPkgFile, "utf8"));
	nestedPkg.workspaces = ["child"];
	fs.writeFileSync(nestedPkgFile, `${JSON.stringify(nestedPkg, null, 2)}\n`);
	fs.mkdirSync(path.join(repo, "group/nested-b/child"), { recursive: true });
	fs.writeFileSync(
		path.join(repo, "group/nested-b/child/package.json"),
		`${JSON.stringify({ name: "@acme/child", version: "0.1.0" }, null, 2)}\n`,
	);
	const recursive = discoverWorkspaces(repo);
	assert.equal(recursive.byName.get("@acme/child").path, "group/nested-b/child");

	// 重复包名：两个目录声明同一 npm 名。
	fs.cpSync(path.join(repo, "packages/leaf-a"), path.join(repo, "group/dup-leaf"), { recursive: true });
	const rootPkgFile = path.join(repo, "package.json");
	const rootPkg = JSON.parse(fs.readFileSync(rootPkgFile, "utf8"));
	rootPkg.workspaces = ["packages/leaf-a", "group/nested-b", "group/dup-leaf"];
	fs.writeFileSync(rootPkgFile, `${JSON.stringify(rootPkg, null, 2)}\n`);
	expectSnapshotError(() => discoverWorkspaces(repo), "DUPLICATE_PACKAGE_NAME");

	// 软链逃逸：workspace 目录指向仓外。
	rootPkg.workspaces = ["packages/leaf-a", "group/nested-b"];
	fs.writeFileSync(rootPkgFile, `${JSON.stringify(rootPkg, null, 2)}\n`);
	const outside = path.join(base, "outside-pkg");
	fs.mkdirSync(outside, { recursive: true });
	fs.writeFileSync(path.join(outside, "package.json"), `${JSON.stringify({ name: "@acme/outside", version: "1.0.0" })}\n`);
	fs.symlinkSync(outside, path.join(repo, "group/escape"));
	rootPkg.workspaces = ["packages/leaf-a", "group/nested-b", "group/escape"];
	fs.writeFileSync(rootPkgFile, `${JSON.stringify(rootPkg, null, 2)}\n`);
	expectSnapshotError(() => discoverWorkspaces(repo), "SYMLINK_ESCAPE");
});

test("干净提交真实打包：同提交重复构建 SRI 一致、只读 manifest、不写源码树", async (t) => {
	const base = makeTemp(t, "pi-release-snapshot-clean-");
	const { repo, commit } = makeRepo(t, base);
	const cache = path.join(base, "cache");
	assert.equal(SNAPSHOT_LIFECYCLE_POLICY.ignoreScripts, true);

	const before = treeDigest(repo);
	const statusBefore = runGit(repo, ["status", "--porcelain"]);
	const first = await buildSnapshot({ root: repo, ref: "HEAD", snapshotRoot: cache, baselineId: "baseline-fixture", now: FIXED_NOW });

	assert.equal(first.reused, false);
	assert.equal(first.manifest.source.commit, commit);
	assert.equal(first.manifest.source.dirty, false);
	assert.deepEqual(Object.keys(first.manifest.packages).sort(), ["@acme/leaf-a", "@acme/nested-b"]);
	assert.equal(first.manifest.snapshotId, deriveSnapshotId(first.manifest));

	const leaf = first.manifest.packages["@acme/leaf-a"];
	assert.equal(leaf.name, "@acme/leaf-a");
	assert.equal(leaf.path, "packages/leaf-a");
	assert.equal(leaf.version, "1.0.0");
	assert.match(leaf.sri, /^sha512-/);
	assert.equal(leaf.dependencies["@earendil-works/pi-coding-agent"], "*");
	const nested = first.manifest.packages["@acme/nested-b"];
	assert.equal(nested.path, "group/nested-b");
	assert.equal(nested.version, "2.3.4");
	assert.equal(nested.dependencies["@acme/leaf-a"], "^1.0.0");
	assert.equal(nested.dependencies["@earendil-works/pi-coding-agent"], "*");

	// manifest 是只读的 A0 严格记录。
	const manifestFile = path.join(first.snapshotDir, "manifest.json");
	assert.equal(fs.statSync(manifestFile).mode & 0o222, 0);
	const parsed = parseRecord(fs.readFileSync(manifestFile, "utf8"), { expectedKind: "snapshot" });
	assert.deepEqual(parsed, first.manifest);

	// 产物字节与 SRI 一致；扫描无阻断命中。
	const artifact = path.join(first.snapshotDir, ...leaf.artifact.split("/"));
	assert.equal(sriOfFile(artifact), leaf.sri);
	for (const scan of first.scans) {
		assert.equal(scan.hits.filter((hit) => hit.tier === "block").length, 0, `${scan.name} 应无阻断命中`);
	}

	// 没有 prepack 生成物（fixture 的 prepack 故意 exit 1；--ignore-scripts 下构建成功即证明未执行）。
	const tarList = execFileSync("tar", ["-tzf", artifact], { encoding: "utf8" });
	assert.ok(!tarList.includes("script-ran"), "生命周期脚本未执行");

	// 打包不写源码树。
	assert.equal(treeDigest(repo), before);
	assert.equal(runGit(repo, ["status", "--porcelain"]), statusBefore);

	// 同一缓存重复构建：复用且 ID/SRI 不变。
	const second = await buildSnapshot({
		root: repo,
		snapshotRoot: cache,
		baselineId: "baseline-fixture",
		now: new Date("2026-02-01T00:00:00.000Z"),
	});
	assert.equal(second.reused, true);
	assert.equal(second.snapshotId, first.snapshotId);
	assert.deepEqual(second.manifest.packages, first.manifest.packages);

	// 全新仓外缓存 + 隔离导出目录：同一提交仍得到同一 snapshotId 与相同 SRI。
	const cache2 = path.join(base, "cache2");
	const third = await buildSnapshot({
		root: repo,
		ref: commit,
		snapshotRoot: cache2,
		baselineId: "baseline-fixture",
		now: new Date("2026-03-01T00:00:00.000Z"),
	});
	assert.equal(third.reused, false);
	assert.equal(third.snapshotId, first.snapshotId);
	assert.deepEqual(third.manifest.packages, first.manifest.packages);

	// verifySnapshot 校验实际字节；缓存目录不残留临时构建目录。
	const verified = verifySnapshot(first.snapshotDir);
	assert.equal(verified.artifacts.length, 2);
	assert.deepEqual(fs.readdirSync(cache), [first.snapshotId]);
	assert.equal(sriOfBuffer(fs.readFileSync(artifact)), leaf.sri);
	const wrong = path.join(cache2, "snapshot-wrong");
	fs.renameSync(third.snapshotDir, wrong);
	expectSnapshotError(() => verifySnapshot(wrong), "SNAPSHOT_ID_MISMATCH");
	fs.symlinkSync(first.snapshotDir, third.snapshotDir);
	expectSnapshotError(() => verifySnapshot(third.snapshotDir), "SYMLINK_ESCAPE");
});

test("固定提交保留 Git 可执行位，不受调用者 umask 和 tar.umask 影响", async (t) => {
	const base = makeTemp(t, "pi-release-snapshot-permissions-");
	const { repo } = makeRepo(t, base);
	const script = "packages/leaf-a/index.mjs";
	fs.chmodSync(path.join(repo, script), 0o755);
	commitFixture(repo, "executable entry", script);
	const cache = path.join(base, "cache");
	const original = process.umask(0o022);
	try {
		const first = await buildSnapshot({ root: repo, snapshotRoot: cache });
		runGit(repo, ["config", "tar.umask", "0077"]);
		process.umask(0o077);
		const second = await buildSnapshot({ root: repo, snapshotRoot: cache });
		assert.equal(process.umask(), 0o077);
		assert.equal(second.snapshotId, first.snapshotId);
		const leaf = second.manifest.packages["@acme/leaf-a"];
		const listing = execFileSync("tar", ["-tvzf", path.join(second.snapshotDir, leaf.artifact)], { encoding: "utf8" });
		assert.match(listing, /^-rwxr-xr-x .* package\/index\.mjs$/m);
		assert.match(listing, /^-rw-r--r-- .* package\/package\.json$/m);
	} finally {
		process.umask(original);
	}
});

test("同版本改内容快照可区分；dirty 试验与正式隔离", async (t) => {
	const base = makeTemp(t, "pi-release-snapshot-diff-");
	const { repo } = makeRepo(t, base);
	const cache = path.join(base, "cache");
	const clean = await buildSnapshot({ root: repo, snapshotRoot: cache, baselineId: "baseline-fixture", now: FIXED_NOW });

	const sourceFile = path.join(repo, "packages/leaf-a/lib/util.mjs");
	fs.writeFileSync(sourceFile, "export const value = 2;\n");
	const commit2 = commitFixture(repo, "change content, same version", sourceFile);
	const changed = await buildSnapshot({ root: repo, snapshotRoot: cache, baselineId: "baseline-fixture", now: FIXED_NOW });

	assert.notEqual(changed.snapshotId, clean.snapshotId, "同版本改内容必须得到不同快照 ID");
	assert.equal(changed.manifest.source.commit, commit2);
	assert.equal(changed.manifest.source.dirty, false);
	assert.equal(changed.manifest.packages["@acme/leaf-a"].version, "1.0.0");
	assert.notEqual(
		changed.manifest.packages["@acme/leaf-a"].sri,
		clean.manifest.packages["@acme/leaf-a"].sri,
		"同版本改内容必须得到不同 SRI",
	);
	const cleanArtifact = path.join(clean.snapshotDir, ...clean.manifest.packages["@acme/leaf-a"].artifact.split("/"));
	const changedArtifact = path.join(changed.snapshotDir, ...changed.manifest.packages["@acme/leaf-a"].artifact.split("/"));
	assert.notEqual(cleanArtifact, changedArtifact, "同号不同内容的产物必须落在不同快照目录");
	assert.notEqual(sriOfFile(cleanArtifact), sriOfFile(changedArtifact), "两份产物字节必须不同");
	// 两份快照同时存在且都可独立校验。
	verifySnapshot(clean.snapshotDir);
	verifySnapshot(changed.snapshotDir);

	// 工作树未提交改动 → dirty 试验。
	fs.appendFileSync(sourceFile, "// uncommitted trial\n");
	const dirty = await buildSnapshot({
		root: repo,
		worktree: true,
		snapshotRoot: cache,
		baselineId: "baseline-fixture",
		now: FIXED_NOW,
	});
	assert.equal(dirty.manifest.source.dirty, true);
	assert.equal(dirty.manifest.source.commit, commit2);
	assert.notEqual(dirty.snapshotId, changed.snapshotId);
	assert.notEqual(dirty.manifest.packages["@acme/leaf-a"].sri, changed.manifest.packages["@acme/leaf-a"].sri);
	verifySnapshot(dirty.snapshotDir);
	expectSnapshotError(() => verifySnapshot(dirty.snapshotDir, { formal: true }), "DIRTY_SNAPSHOT");

	// A0 记录集合校验同样拒绝 batch 引用 dirty 快照。
	const baseline = validateRecord(
		{
			format: RECORD_FORMAT,
			formatVersion: FORMAT_VERSION,
			kind: "baseline",
			baselineId: "baseline-fixture",
			createdAt: FIXED_ISO,
			packages: {},
		},
		{ expectedKind: "baseline" },
	);
	const batch = validateRecord(
		{
			format: RECORD_FORMAT,
			formatVersion: FORMAT_VERSION,
			kind: "batch",
			batchId: "batch-fixture",
			createdAt: FIXED_ISO,
			commit: commit2,
			snapshotId: dirty.snapshotId,
			sealed: false,
			acceptance: { evidence: ["fixture"], verifiedAt: FIXED_ISO },
			packages: {
				"@acme/leaf-a": {
					version: "1.0.0",
					sri: dirty.manifest.packages["@acme/leaf-a"].sri,
					tag: "latest",
					registry: "https://registry.npmjs.org/",
					order: 0,
				},
			},
		},
		{ expectedKind: "batch" },
	);
	assert.throws(
		() => validateRecordSet([baseline, dirty.manifest, batch]),
		(error) => error instanceof RecordError && error.code === "DIRTY_SNAPSHOT",
	);

	// 默认固定提交模式忽略工作树未提交改动：仍得到 commit2 的干净快照。
	const headClean = await buildSnapshot({ root: repo, snapshotRoot: cache, baselineId: "baseline-fixture", now: FIXED_NOW });
	assert.equal(headClean.reused, true);
	assert.equal(headClean.snapshotId, changed.snapshotId);
});

test("漏文件必须失败：声明入口不在打包文件表中", async (t) => {
	const base = makeTemp(t, "pi-release-snapshot-missing-");
	const { repo } = makeRepo(t, base);
	const pkgFile = path.join(repo, "packages/leaf-a/package.json");
	const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
	pkg.files = ["README.md"];
	pkg.pi = { extensions: ["./index.mjs"] };
	fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
	commitFixture(repo, "declared entry omitted from files", pkgFile);
	await expectSnapshotReject(
		buildSnapshot({ root: repo, snapshotRoot: path.join(base, "cache"), baselineId: "baseline-fixture", now: FIXED_NOW }),
		"MISSING_PACKED_FILE",
	);
});

test("篡改压缩包、manifest 或产物软链逃逸必须失败", async (t) => {
	const base = makeTemp(t, "pi-release-snapshot-tamper-");
	const { repo } = makeRepo(t, base);
	const built = await buildSnapshot({
		root: repo,
		snapshotRoot: path.join(base, "cache"),
		baselineId: "baseline-fixture",
		now: FIXED_NOW,
	});

	// 篡改压缩包一个字节 → SRI 不符。
	const artifact = path.join(built.snapshotDir, ...built.manifest.packages["@acme/leaf-a"].artifact.split("/"));
	fs.chmodSync(artifact, 0o644);
	const bytes = fs.readFileSync(artifact);
	bytes[bytes.length - 1] ^= 0xff;
	fs.writeFileSync(artifact, bytes);
	expectSnapshotError(() => verifySnapshot(built.snapshotDir), "SNAPSHOT_ARTIFACT_TAMPERED");

	// 篡改 manifest 里的 SRI（仍是合法 SRI）→ 快照 ID 与内容不符。
	const built2 = await buildSnapshot({
		root: repo,
		snapshotRoot: path.join(base, "cache2"),
		baselineId: "baseline-fixture",
		now: FIXED_NOW,
	});
	const manifestFile = path.join(built2.snapshotDir, "manifest.json");
	fs.chmodSync(manifestFile, 0o644);
	const record = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
	record.packages["@acme/leaf-a"].sri = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
	fs.writeFileSync(manifestFile, `${JSON.stringify(record, null, 2)}\n`);
	expectSnapshotError(() => verifySnapshot(built2.snapshotDir), "SNAPSHOT_ID_MISMATCH");

	// 产物被替换为指向快照目录外的软链 → 拒绝。
	const built3 = await buildSnapshot({
		root: repo,
		snapshotRoot: path.join(base, "cache3"),
		baselineId: "baseline-fixture",
		now: FIXED_NOW,
	});
	const artifact3 = path.join(built3.snapshotDir, ...built3.manifest.packages["@acme/leaf-a"].artifact.split("/"));
	const outside = path.join(base, "outside.tgz");
	fs.copyFileSync(artifact3, outside);
	fs.chmodSync(artifact3, 0o644);
	fs.rmSync(artifact3);
	fs.symlinkSync(outside, artifact3);
	expectSnapshotError(() => verifySnapshot(built3.snapshotDir), "SNAPSHOT_ARTIFACT_TAMPERED");

	// manifest 自身不得是软链。
	const built4 = await buildSnapshot({
		root: repo,
		snapshotRoot: path.join(base, "cache4"),
		baselineId: "baseline-fixture",
		now: FIXED_NOW,
	});
	const manifest4 = path.join(built4.snapshotDir, "manifest.json");
	const manifestCopy = path.join(base, "manifest-copy.json");
	fs.copyFileSync(manifest4, manifestCopy);
	fs.chmodSync(manifest4, 0o644);
	fs.rmSync(manifest4);
	fs.symlinkSync(manifestCopy, manifest4);
	expectSnapshotError(() => verifySnapshot(built4.snapshotDir), "SNAPSHOT_MANIFEST_TAMPERED");
});

test("实际包内文件复用扫描规则；仓内缓存与软链缓存被拒绝", async (t) => {
	const base = makeTemp(t, "pi-release-snapshot-scan-");
	const { repo } = makeRepo(t, base);
	const leakyPath = ["/home", "carol", "secret.txt"].join("/");
	fs.writeFileSync(
		path.join(repo, "packages/leaf-a/lib/util.mjs"),
		`export const leak = ${JSON.stringify(leakyPath)};\n`,
	);
	commitFixture(repo, "leaky content in shipped file", "packages/leaf-a/lib/util.mjs");
	const cache = path.join(base, "cache");
	await expectSnapshotReject(
		buildSnapshot({ root: repo, snapshotRoot: cache, baselineId: "baseline-fixture", now: FIXED_NOW }),
		"PREPUBLISH_SCAN_BLOCKED",
	);
	assert.deepEqual(
		fs.readdirSync(cache).filter((name) => name.startsWith("snapshot-")),
		[],
		"扫描失败不得落盘快照",
	);

	// 缓存目录写进仓库内 → 拒绝，且不创建目录。
	const inside = path.join(repo, ".cache-inside");
	await expectSnapshotReject(
		buildSnapshot({ root: repo, snapshotRoot: inside, baselineId: "baseline-fixture", now: FIXED_NOW }),
		"CACHE_INSIDE_REPO",
	);
	assert.equal(fs.existsSync(inside), false);

	// 缓存目录软链指向仓库内 → 拒绝。
	const insideTarget = path.join(repo, ".inside-target");
	fs.mkdirSync(insideTarget, { recursive: true });
	const link = path.join(base, "cache-link");
	fs.symlinkSync(insideTarget, link);
	await expectSnapshotReject(
		buildSnapshot({ root: repo, snapshotRoot: link, baselineId: "baseline-fixture", now: FIXED_NOW }),
		"CACHE_INSIDE_REPO",
	);
});

test("缓存父目录为仓内软链时不得先在仓内创建子目录", async (t) => {
	const base = makeTemp(t, "pi-release-snapshot-path-ancestor-");
	const { repo } = makeRepo(t, base);
	const link = path.join(base, "alias");
	fs.symlinkSync(repo, link);
	await expectSnapshotReject(buildSnapshot({ root: repo, snapshotRoot: path.join(link, "new-cache") }), "CACHE_INSIDE_REPO");
	assert.equal(fs.existsSync(path.join(repo, "new-cache")), false);
});

test("按包根匹配路径扫描规则，bin 简写不拆成字符", async (t) => {
	const base = makeTemp(t, "pi-release-snapshot-path-rules-");
	const { repo } = makeRepo(t, base);
	const leaf = path.join(repo, "packages/leaf-a");
	const pkgFile = path.join(leaf, "package.json");
	const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
	pkg.files.push(".pi");
	fs.mkdirSync(path.join(leaf, ".pi"));
	fs.writeFileSync(path.join(leaf, ".pi", "config.json"), "{}");
	fs.writeFileSync(pkgFile, JSON.stringify(pkg));
	commitFixture(repo, "fixture: accidental project config", pkgFile, "packages/leaf-a/.pi/config.json");
	await expectSnapshotReject(buildSnapshot({ root: repo, snapshotRoot: path.join(base, "cache") }), "PREPUBLISH_SCAN_BLOCKED");
	assert.deepEqual(declaredTargets({ name: "cli", bin: "./bin/run.mjs" }), [{ path: "bin/run.mjs", why: "bin:cli" }]);
});

test("默认快照缓存位于 baselinePaths.cacheDir 之下且在仓外", (t) => {
	const base = makeTemp(t, "pi-release-snapshot-paths-");
	const { repo } = makeRepo(t, base);
	const paths = snapshotPaths(repo);
	assert.equal(paths.cacheDir, baselinePaths(repo).cacheDir);
	assert.equal(paths.snapshotsDir, path.join(paths.cacheDir, "snapshots"));
	assert.ok(!paths.snapshotsDir.startsWith(`${repo}${path.sep}`));
	assert.equal(
		paths.snapshotsDir,
		path.join(path.dirname(repo), ".pi-release", path.basename(repo), "cache", "snapshots"),
	);
});
