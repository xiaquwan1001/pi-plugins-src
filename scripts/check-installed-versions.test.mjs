import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-installed-versions.mjs");

function writeJson(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeText(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

function runCli(args, options = {}) {
	return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", ...options });
}

function parseReport(result) {
	assert.equal(result.stderr.includes("unknown arg"), false, result.stderr);
	return JSON.parse(result.stdout);
}

function withTempDir(fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-installed-versions-"));
	try {
		return fn(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function buildMainFixture(base) {
	const root = path.join(base, "root");
	const agentDir = path.join(base, "agent");
	const external = path.join(base, "external");

	writeJson(path.join(root, "package.json"), {
		name: "fixture-root",
		private: true,
		workspaces: ["pkg-a", "pkg-b", "pkg-old", "web-search"],
	});
	writeJson(path.join(root, "pkg-a/package.json"), {
		name: "pkg-a",
		version: "2.0.0",
		dependencies: {
			"pkg-b": ">=1.0.0",
			"missing-dep": "^1.0.0",
			"local-lib": "file:../vendor/local-lib",
			"nested-dep": "^1.0.0",
		},
	});
	writeJson(path.join(root, "pkg-b/package.json"), { name: "pkg-b", version: "1.0.0" });
	writeJson(path.join(root, "pkg-old/package.json"), { name: "pkg-old", version: "0.2.0" });
	writeJson(path.join(root, "web-search/package.json"), {
		name: "web-search",
		version: "0.6.5",
		dependencies: { "web-search-core": ">=0.1.0" },
	});
	writeJson(path.join(root, "vendor/local-lib/package.json"), { name: "local-lib", version: "0.3.0" });

	// project node_modules：monorepo 软链、外部软链、嵌套旧副本
	fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
	for (const ws of ["pkg-a", "pkg-b", "pkg-old", "web-search"]) {
		fs.symlinkSync(path.join("../", ws), path.join(root, "node_modules", ws));
	}
	fs.symlinkSync("../vendor/local-lib", path.join(root, "node_modules", "local-lib"));
	writeJson(path.join(root, "node_modules/nested-dep/package.json"), { name: "nested-dep", version: "0.5.0" });
	writeJson(path.join(root, "pkg-a/node_modules/nested-dep/package.json"), { name: "nested-dep", version: "1.0.0" });

	writeJson(path.join(external, "web-search-core/package.json"), { name: "web-search-core", version: "0.4.0" });
	fs.symlinkSync(path.join(external, "web-search-core"), path.join(root, "node_modules", "web-search-core"));

	// agentDir：含假凭据文件（脚本绝不能读取/输出），npm 安装面有旧版与缺失范围
	writeJson(path.join(agentDir, "auth.json"), { token: "SECRET_TOKEN_SHOULD_NOT_APPEAR" });
	writeJson(path.join(agentDir, "settings.json"), { apiKey: "SECRET_SETTINGS_SHOULD_NOT_APPEAR" });
	writeJson(path.join(agentDir, "npm/package.json"), {
		name: "agent-npm",
		private: true,
		dependencies: {
			"pkg-old": "^0.2.0",
			"pkg-b": ">=1.0.0",
			"web-search": "^0.6.0",
		},
	});
	writeJson(path.join(agentDir, "npm/node_modules/pkg-old/package.json"), { name: "pkg-old", version: "0.1.0" });
	writeJson(path.join(agentDir, "npm/node_modules/pkg-b/package.json"), { name: "pkg-b", version: "0.8.0" });
	writeJson(path.join(agentDir, "npm/node_modules/web-search/package.json"), { name: "web-search", version: "0.6.5" });
	writeJson(path.join(agentDir, "npm/node_modules/web-search/node_modules/web-search-core/package.json"), {
		name: "web-search-core",
		version: "0.4.0",
	});

	const cache = path.join(base, "published-cache.json");
	writeJson(cache, {
		"pkg-a": "1.9.0",
		"pkg-b": "1.0.0",
		"pkg-old": "0.2.0",
		"web-search": "0.6.5",
	});
	return { root, agentDir, external, cache };
}

function buildCleanFixture(base) {
	const root = path.join(base, "root");
	const agentDir = path.join(base, "agent");
	writeJson(path.join(root, "package.json"), { name: "fixture-root", private: true, workspaces: ["alpha", "beta"] });
	writeJson(path.join(root, "alpha/package.json"), {
		name: "alpha",
		version: "1.0.0",
		dependencies: { beta: ">=1.0.0" },
	});
	writeJson(path.join(root, "beta/package.json"), { name: "beta", version: "1.0.0" });
	fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
	fs.symlinkSync("../alpha", path.join(root, "node_modules", "alpha"));
	fs.symlinkSync("../beta", path.join(root, "node_modules", "beta"));
	writeJson(path.join(agentDir, "npm/package.json"), {
		name: "agent-npm",
		private: true,
		dependencies: { alpha: "^1.0.0", beta: "^1.0.0" },
	});
	writeJson(path.join(agentDir, "npm/node_modules/alpha/package.json"), { name: "alpha", version: "1.0.0" });
	writeJson(path.join(agentDir, "npm/node_modules/beta/package.json"), { name: "beta", version: "1.0.0" });
	const cache = path.join(base, "published-cache.json");
	writeJson(cache, { alpha: "1.0.0", beta: "1.0.0" });
	return { root, agentDir, cache };
}

function snapshotTree(dir) {
	const out = {};
	const visit = (current) => {
		let entries;
		try {
			entries = fs.readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const p = path.join(current, entry.name);
			const rel = path.relative(dir, p);
			const st = fs.lstatSync(p);
			if (st.isSymbolicLink()) {
				out[rel] = `link:${fs.readlinkSync(p)}`;
			} else if (st.isDirectory()) {
				out[rel] = `dir:${st.mtimeMs}`;
				visit(p);
			} else {
				const hash = createHash("sha256").update(fs.readFileSync(p)).digest("hex");
				out[rel] = `file:${st.size}:${st.mtimeMs}:${hash}`;
			}
		}
	};
	visit(dir);
	return out;
}

function commonArgs(fx) {
	return ["--root", fx.root, "--agent-dir", fx.agentDir, "--published-cache", fx.cache];
}

test("JSON 机读模式：区分声明/磁盘/运行时未知，覆盖缺失、嵌套、旧版、本地路径、外链软链", () => {
	withTempDir((base) => {
		const fx = buildMainFixture(base);
		const result = runCli([...commonArgs(fx), "--json"]);
		assert.equal(result.status, 1, result.stderr);
		const report = parseReport(result);

		assert.equal(report.mode.offline, true);
		assert.equal(report.mode.networkRequested, false);
		assert.equal(report.mode.publishedSource, "cache");
		assert.equal(report.schemaVersion, 1);

		const ws = Object.fromEntries(report.workspaces.map((w) => [w.name, w]));
		assert.equal(ws["pkg-a"].sourceVersion, "2.0.0");
		assert.equal(ws["pkg-a"].disk.project.status, "workspace-link");
		assert.match(ws["pkg-a"].disk.project.target, /pkg-a$/);
		assert.equal(ws["pkg-a"].disk.agentDir.status, "missing");
		assert.equal(ws["pkg-a"].runtime.status, "unknown");
		assert.equal(ws["pkg-a"].runtime.loaded, null);
		assert.equal(ws["pkg-a"].published.version, "1.9.0");
		assert.equal(ws["pkg-a"].published.status, "mismatch");
		assert.equal(ws["pkg-a"].published.relation, "source-ahead");

		// monorepo workspace 软链不能被当成已安装
		assert.equal(ws["pkg-b"].disk.project.status, "workspace-link");
		assert.equal(ws["pkg-old"].disk.agentDir.status, "installed");
		assert.equal(ws["pkg-old"].disk.agentDir.version, "0.1.0");
		assert.equal(ws["pkg-old"].status, "range-mismatch");
		assert.ok(ws["pkg-old"].findings.includes("agent-range-mismatch"));
		assert.equal(ws["web-search"].disk.agentDir.version, "0.6.5");

		// 运行时未知不能被当作已加载
		for (const w of report.workspaces) {
			assert.equal(w.runtime.status, "unknown");
			assert.equal(w.runtime.loaded, null);
		}

		const dep = (from, name) => report.dependencies.find((d) => d.from === from && d.name === name);
		const localDep = dep("pkg-a", "local-lib");
		assert.ok(localDep, "local path dep row exists");
		assert.equal(localDep.kind, "local-path");
		assert.equal(localDep.local.exists, true);
		assert.equal(localDep.local.version, "0.3.0");
		assert.equal(localDep.status, "local-path");
		assert.equal(localDep.findings.includes("dep-missing"), false);

		const missingDep = dep("pkg-a", "missing-dep");
		assert.ok(missingDep);
		assert.equal(missingDep.project.status, "missing");
		assert.ok(missingDep.findings.includes("dep-missing"));

		const nestedDep = dep("pkg-a", "nested-dep");
		assert.ok(nestedDep);
		assert.equal(nestedDep.project.version, "1.0.0");
		assert.equal(nestedDep.project.layout, "nested");

		const coreDep = dep("web-search", "web-search-core");
		assert.ok(coreDep);
		assert.equal(coreDep.project.status, "external-symlink");
		assert.equal(coreDep.project.version, "0.4.0");
		assert.equal(coreDep.project.satisfiesDeclared, true);
		assert.equal(coreDep.agentDir.status, "installed");
		assert.equal(coreDep.agentDir.version, "0.4.0");
		assert.equal(coreDep.agentDir.layout, "nested");
		assert.equal(coreDep.findings.includes("dep-missing"), false);

		const codes = new Set(report.findings.map((f) => f.code));
		assert.ok(codes.has("dep-missing"));
		assert.ok(codes.has("agent-range-mismatch"));
		assert.ok(codes.has("external-symlink"));
		assert.ok(codes.has("project-workspace-link"));
		assert.equal(report.summary.errors > 0, true);
		assert.equal(report.summary.status, "error");

		const raw = JSON.stringify(report);
		assert.equal(raw.includes("SECRET_TOKEN_SHOULD_NOT_APPEAR"), false);
		assert.equal(raw.includes("SECRET_SETTINGS_SHOULD_NOT_APPEAR"), false);
	});
});

test("干净 fixture 无 error：软链不算实装也不误报，退出码 0", () => {
	withTempDir((base) => {
		const fx = buildCleanFixture(base);
		const result = runCli([...commonArgs(fx), "--json"]);
		assert.equal(result.status, 0, result.stderr);
		const report = parseReport(result);
		assert.equal(report.summary.errors, 0);
		assert.equal(report.summary.warnings, 0);
		assert.equal(report.summary.status, "ok");
		const ws = Object.fromEntries(report.workspaces.map((w) => [w.name, w]));
		assert.equal(ws["alpha"].disk.project.status, "workspace-link");
		assert.equal(ws["alpha"].disk.agentDir.status, "installed");
		assert.equal(ws["alpha"].status, "match");
		assert.equal(ws["alpha"].published.status, "match");
		const betaDep = report.dependencies.find((d) => d.from === "alpha" && d.name === "beta");
		assert.equal(betaDep.project.status, "workspace-link");
		assert.equal(betaDep.agentDir.status, "installed");
		assert.equal(betaDep.agentDir.version, "1.0.0");
	});
});

test("人类简报：可读、含三列口径、不泄露凭据文件内容", () => {
	withTempDir((base) => {
		const fx = buildMainFixture(base);
		const result = runCli(commonArgs(fx));
		assert.equal(result.status, 1);
		assert.match(result.stdout, /installed-versions check/);
		assert.match(result.stdout, /runtime=unknown/);
		assert.match(result.stdout, /SUMMARY workspaces=4/);
		assert.match(result.stdout, /\[ERROR\] dep-missing/);
		assert.match(result.stdout, /\[INFO\] external-symlink/);
		assert.equal(result.stdout.includes("SECRET_TOKEN_SHOULD_NOT_APPEAR"), false);
		assert.equal(result.stdout.includes("SECRET_SETTINGS_SHOULD_NOT_APPEAR"), false);
		assert.equal(result.stderr.includes("SECRET_TOKEN_SHOULD_NOT_APPEAR"), false);
	});
});

test("本地路径依赖缺失必须报 local-path-missing", () => {
	withTempDir((base) => {
		const root = path.join(base, "root");
		const agentDir = path.join(base, "agent");
		writeJson(path.join(root, "package.json"), { name: "root", private: true, workspaces: ["a"] });
		writeJson(path.join(root, "a/package.json"), {
			name: "a",
			version: "1.0.0",
			dependencies: { gone: "file:../vendor/gone" },
		});
		writeJson(path.join(agentDir, "npm/package.json"), { name: "agent-npm", private: true, dependencies: {} });
		const result = runCli(["--root", root, "--agent-dir", agentDir, "--json"]);
		assert.equal(result.status, 1);
		const report = parseReport(result);
		const dep = report.dependencies.find((d) => d.from === "a" && d.name === "gone");
		assert.equal(dep.kind, "local-path");
		assert.equal(dep.local.exists, false);
		assert.equal(dep.status, "local-path-missing");
		assert.ok(dep.findings.includes("local-path-missing"));
		assert.equal(dep.findings.includes("dep-missing"), false);
	});
});

test("只读性：运行前后 fixture 文件树内容与 mtime 完全不变", () => {
	withTempDir((base) => {
		const fx = buildMainFixture(base);
		const before = snapshotTree(base);
		const jsonResult = runCli([...commonArgs(fx), "--json"]);
		const humanResult = runCli(commonArgs(fx));
		assert.equal(jsonResult.status, 1);
		assert.equal(humanResult.status, 1);
		const after = snapshotTree(base);
		assert.deepEqual(after, before);
	});
});

test("默认离线不调用外部命令；--check-published 只调只读 npm view", () => {
	withTempDir((base) => {
		const fx = buildCleanFixture(base);
		// 默认离线：PATH 清空仍可跑（不会调 npm）
		const offline = runCli(["--root", fx.root, "--agent-dir", fx.agentDir, "--json"], {
			env: { ...process.env, PATH: "" },
		});
		assert.equal(offline.status, 0, offline.stderr);
		const offlineReport = parseReport(offline);
		assert.equal(offlineReport.mode.offline, true);
		assert.equal(offlineReport.mode.networkRequested, false);
		assert.equal(offlineReport.mode.publishedSource, "not-requested");

		// 假 npm 只允许 view
		const binDir = path.join(base, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const shimLog = path.join(base, "npm-shim.log");
		const npmShim = path.join(binDir, "npm");
		writeText(
			npmShim,
			`#!/bin/sh\necho "$@" >> "$SHIM_LOG"\nif [ "$1" = "view" ]; then echo '"9.9.9"'; exit 0; fi\nexit 1\n`,
		);
		fs.chmodSync(npmShim, 0o755);
		const online = runCli(["--root", fx.root, "--agent-dir", fx.agentDir, "--check-published", "--json"], {
			env: { ...process.env, PATH: binDir, SHIM_LOG: shimLog },
		});
		assert.equal(online.status, 0, online.stderr);
		const onlineReport = parseReport(online);
		assert.equal(onlineReport.mode.offline, false);
		assert.equal(onlineReport.mode.networkRequested, true);
		assert.equal(onlineReport.mode.publishedSource, "npm-view");
		assert.equal(onlineReport.workspaces[0].published.source, "npm-view");
		assert.equal(onlineReport.workspaces[0].published.version, "9.9.9");
		assert.equal(onlineReport.workspaces[0].published.status, "mismatch");
		assert.ok(onlineReport.findings.some((f) => f.code === "published-mismatch" && f.severity === "warn"));
		const calls = fs.readFileSync(shimLog, "utf8").trim().split(/\r?\n/);
		assert.equal(calls.every((line) => line.startsWith("view ")), true, calls.join(" | "));
		assert.equal(calls.length, 2);
	});
});

test("用法与前置：--help 0、未知参数 2、非 monorepo 77", () => {
	withTempDir((base) => {
		const help = runCli(["--help"]);
		assert.equal(help.status, 0);
		assert.match(help.stdout, /用法:/);
		const bad = runCli(["--nope"]);
		assert.equal(bad.status, 2);
		const skip = runCli(["--root", path.join(base, "empty")]);
		assert.equal(skip.status, 77);
		assert.match(skip.stdout, /^SKIP /);
	});
});

// ───────────────────────────── A1：公开基线 / 候选摘要 / 公开回执 ─────────────────────────────

const SRI_A = "sha512-Iwkue7mhycIAC3QPx4+P36/v/yScj7Wl1QVgBwDGge0KvSIsMwIiT30nPfDwoUqg4bT9efk8PvHYABtKMir67A==";
const SRI_B = "sha512-GXDiu0aUe++RfE1rOsSVvSEHRFBxCdhzOZfNAoV7uydTmFg7IZRaHizCkjzEV2F3vDaqbV+/o9DNkbIuaU0vQQ==";

function writeBaselineFixture(base, packages) {
	const file = path.join(base, "baseline/baseline.json");
	writeJson(file, {
		format: "pi-release-record",
		formatVersion: 1,
		kind: "baseline",
		baselineId: "baseline-cli-fixture",
		createdAt: "2026-12-30T00:00:00.000Z",
		packages,
	});
	return file;
}

function writeReceiptFixture(base) {
	const file = path.join(base, "receipt.json");
	writeJson(file, {
		format: "pi-release-record",
		formatVersion: 1,
		kind: "receipt",
		receiptId: "receipt-cli-fixture",
		createdAt: "2026-12-30T00:00:00.000Z",
		batchId: "batch-cli-fixture",
		packages: {
			alpha: {
				name: "alpha",
				version: "1.0.0",
				registry: "https://registry.npmjs.org/",
				sri: SRI_A,
				tag: "latest",
				result: "confirmed",
				verifiedAt: "2026-12-30T00:00:00.000Z",
			},
		},
	});
	return file;
}

test("基线对照：--baseline/--candidate-digests/--receipt 只读，显式刷新只给候选差异且默认不碰外部命令", () => {
	withTempDir((base) => {
		const fx = buildCleanFixture(base);
		const baselineFile = writeBaselineFixture(base, {
			alpha: {
				name: "alpha",
				version: "1.0.0",
				sri: SRI_A,
				registry: "https://registry.npmjs.org/",
				tag: "latest",
				sourceCommit: "unknown",
				verifiedAt: "2026-12-30T00:00:00.000Z",
			},
			beta: {
				name: "beta",
				version: "1.0.0",
				sri: SRI_B,
				registry: "https://registry.npmjs.org/",
				tag: "latest",
				sourceCommit: "unknown",
				verifiedAt: "2026-12-30T00:00:00.000Z",
			},
		});
		const candidateFile = path.join(base, "candidates.json");
		writeJson(candidateFile, {
			packages: {
				alpha: { version: "1.0.0", sri: SRI_A, sourceCommit: "unknown" },
				beta: { version: "1.1.0", sri: SRI_B, sourceCommit: "unknown" },
			},
		});
		const receiptFile = writeReceiptFixture(base);
		const baselineBefore = fs.readFileSync(baselineFile, "utf8");

		const result = runCli(
			[
				"--root",
				fx.root,
				"--agent-dir",
				fx.agentDir,
				"--baseline",
				baselineFile,
				"--candidate-digests",
				candidateFile,
				"--receipt",
				receiptFile,
				"--refresh-baseline",
				"--json",
			],
			{ env: { ...process.env, PATH: "" } },
		);
		assert.equal(result.status, 0, result.stderr);
		const report = parseReport(result);

		assert.equal(report.mode.offline, true);
		assert.equal(report.mode.networkRequested, false);
		assert.equal(report.mode.baselineSource, "file");
		assert.equal(report.baseline.writes, false);
		assert.equal(report.baseline.baselineMissing, false);
		assert.equal(report.refresh.writes, false);
		assert.equal(report.refresh.firstReleaseInferred, false);

		const ws = Object.fromEntries(report.workspaces.map((w) => [w.name, w]));
		// 无标签但有已核实摘要 → 一致；未知提交单独可见
		assert.equal(ws.alpha.baseline.status, "consistent");
		assert.equal(ws.alpha.baseline.commitStatus, "unknown");
		assert.ok(ws.alpha.baseline.reasons.includes("verified-digest-match"));
		assert.equal(ws.alpha.runtime.status, "unknown");
		assert.equal(ws.alpha.runtime.loaded, null);
		// 版本不同只给候选差异，不改写基线
		assert.equal(ws.beta.baseline.status, "candidate-advance");
		assert.equal(ws.beta.baseline.action, "needs-confirmation");
		assert.equal(ws.beta.candidate.version, "1.1.0");
		// 公开回执单独成列
		assert.equal(ws.alpha.receipt.result, "confirmed");
		assert.equal(ws.alpha.receipt.version, "1.0.0");

		assert.equal(fs.readFileSync(baselineFile, "utf8"), baselineBefore, "基线文件在刷新后必须保持不变");
		assert.equal(fs.existsSync(path.join(base, "baseline/candidates.json")), false);
	});
});

test("基线缺失：标记 blocked/baseline-missing，不推断全量首发也不新建基线文件", () => {
	withTempDir((base) => {
		const fx = buildCleanFixture(base);
		const missingBaseline = path.join(base, "baseline/missing.json");
		const candidateFile = path.join(base, "candidates.json");
		writeJson(candidateFile, { packages: { alpha: { version: "1.0.0", sri: SRI_A }, beta: { version: "1.0.0", sri: SRI_B } } });

		const result = runCli(
			[
				"--root",
				fx.root,
				"--agent-dir",
				fx.agentDir,
				"--baseline",
				missingBaseline,
				"--candidate-digests",
				candidateFile,
				"--refresh-baseline",
				"--json",
			],
			{ env: { ...process.env, PATH: "" } },
		);
		assert.equal(result.status, 0, result.stderr);
		const report = parseReport(result);
		assert.equal(report.baseline.baselineMissing, true);
		assert.equal(report.refresh.baselineMissing, true);
		assert.equal(report.refresh.firstReleaseInferred, false);
		assert.equal(report.refresh.summary["candidate-advance"], 0);
		for (const w of report.workspaces) {
			assert.equal(w.baseline.status, "blocked");
			assert.ok(w.baseline.reasons.includes("baseline-missing"));
			assert.equal(w.baseline.firstReleaseInferred, false);
		}
		assert.equal(fs.existsSync(missingBaseline), false, "只读体检不得创建基线文件");
		assert.equal(JSON.stringify(report).includes("first-release"), false);
	});
});

test("候选与回执独立于基线可见，缺基线阻断；重复回执键不能静默覆盖", () => {
	withTempDir((base) => {
		const fx = buildCleanFixture(base);
		const receiptFile = writeReceiptFixture(base);
		const candidateFile = path.join(base, "candidates.json");
		writeJson(candidateFile, { alpha: { version: "1.0.0", sri: SRI_A } });
		const args = ["--root", fx.root, "--agent-dir", fx.agentDir, "--json", "--receipt", receiptFile,
			"--candidate-digests", candidateFile, "--refresh-baseline"];
		const result = runCli(args, { env: { ...process.env, PATH: "" } });
		const row = parseReport(result).workspaces.find(w => w.name === "alpha");
		assert.equal(row.baseline.status, "blocked");
		assert.equal(row.receipt.result, "confirmed");
		assert.equal(row.candidate.sri, SRI_A);
		const raw = fs.readFileSync(receiptFile, "utf8");
		fs.writeFileSync(receiptFile, raw.replace('"alpha":', '"alpha": {}, "alpha":'));
		const bad = runCli(args, { env: { ...process.env, PATH: "" } });
		assert.equal(bad.status, 2);
		assert.match(bad.stderr, /DUPLICATE_PACKAGE/);
	});
});

test("同号异摘要 → 冲突 error（exit 1）；元数据超时 → 待核实且与冲突可辨", () => {
	withTempDir((base) => {
		const fx = buildCleanFixture(base);
		const baselineFile = writeBaselineFixture(base, {
			alpha: {
				name: "alpha",
				version: "1.0.0",
				sri: SRI_A,
				registry: "https://registry.npmjs.org/",
				tag: "latest",
				sourceCommit: "unknown",
				verifiedAt: "2026-12-30T00:00:00.000Z",
			},
			beta: {
				name: "beta",
				version: "1.0.0",
				sri: SRI_B,
				registry: "https://registry.npmjs.org/",
				tag: "latest",
				sourceCommit: "unknown",
				verifiedAt: "2026-12-30T00:00:00.000Z",
			},
		});
		const conflictCandidates = path.join(base, "conflict-candidates.json");
		writeJson(conflictCandidates, {
			packages: {
				alpha: { version: "1.0.0", sri: SRI_B },
				beta: { version: "1.0.0", sri: SRI_B },
			},
		});
		const conflict = runCli(
			[
				"--root",
				fx.root,
				"--agent-dir",
				fx.agentDir,
				"--baseline",
				baselineFile,
				"--candidate-digests",
				conflictCandidates,
				"--refresh-baseline",
				"--json",
			],
			{ env: { ...process.env, PATH: "" } },
		);
		assert.equal(conflict.status, 1, conflict.stderr);
		const conflictReport = parseReport(conflict);
		const alpha = conflictReport.workspaces.find((w) => w.name === "alpha");
		assert.equal(alpha.baseline.status, "conflict");
		assert.equal(alpha.baseline.digestRelation, "same-version-different-digest");
		assert.equal(alpha.baseline.action, "stop-conflict");
		assert.ok(conflictReport.findings.some((f) => f.code === "baseline-conflict" && f.severity === "error"));

		// 元数据超时：假 npm 立即失败并输出 ETIMEDOUT；不误判成 mismatch，也不当成一致。
		const binDir = path.join(base, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const npmShim = path.join(binDir, "npm");
		writeText(npmShim, "#!/bin/sh\necho 'ETIMEDOUT: metadata request timed out' >&2\nexit 1\n");
		fs.chmodSync(npmShim, 0o755);
		const okCandidates = path.join(base, "ok-candidates.json");
		writeJson(okCandidates, {
			packages: {
				alpha: { version: "1.0.0", sri: SRI_A },
				beta: { version: "1.0.0", sri: SRI_B },
			},
		});
		const timeout = runCli(
			[
				"--root",
				fx.root,
				"--agent-dir",
				fx.agentDir,
				"--baseline",
				baselineFile,
				"--candidate-digests",
				okCandidates,
				"--refresh-baseline",
				"--check-published",
				"--json",
			],
			{ env: { ...process.env, PATH: binDir } },
		);
		assert.equal(timeout.status, 0, timeout.stderr);
		const timeoutReport = parseReport(timeout);
		for (const w of timeoutReport.workspaces) {
			assert.equal(w.published.status, "pending-verification");
			assert.equal(w.published.reason, "metadata-timeout");
			assert.equal(w.baseline.status, "pending-verification");
			assert.ok(w.baseline.reasons.includes("metadata-timeout"));
			assert.equal(w.baseline.status === "conflict", false);
		}
		assert.ok(timeoutReport.findings.some((f) => f.code === "baseline-pending-verification" && f.severity === "warn"));
	});
});
