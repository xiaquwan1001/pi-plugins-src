#!/usr/bin/env node
/**
 * check-repo-hygiene：在 cwd 仓根做两条「便宜但容易漂」的仓库卫生检查。
 *
 *   1. `git ls-files -s` 无 120000 软链（换机器即悬空；`.githooks/pre-push`、`tools/verify.sh`
 *      历史上曾被误以 120000 软链提交，靠这条防回归）。
 *   2. `tools/verify.sh` 头注「默认 N 腿」与实际默认腿数一致（`RUN_TESTS`/`RUN_CONTENT`
 *      条件块里的 `run` 不计入默认腿）。`tools/verify.sh` 不存在时跳过该条（便于复用/假仓）。
 *
 * 用法：
 *   node scripts/check-repo-hygiene.mjs            # 以当前 cwd 为仓根检查，退出 0 全过 / 1 有 FAIL
 *   node scripts/check-repo-hygiene.mjs --selftest # 临时假仓正/阴控（坏软链/腿数漂移必红，干净必 0）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);

function git(args, cwd) {
	return spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15000 });
}

/** 解析 verify.sh：头注声明的默认腿数 + 实际默认 `run "..."` 调用数。 */
function parseVerifyLegs(text) {
	const lines = text.split("\n");
	let declared = null;
	for (const line of lines) {
		if (!/^\s*#/.test(line)) continue;
		const m = /默认\s*(\d+)\s*腿/.exec(line);
		if (m) {
			declared = Number(m[1]);
			break;
		}
	}
	let actual = 0;
	let condDepth = 0;
	for (const line of lines) {
		if (condDepth > 0) {
			if (/^\s*if\b/.test(line)) condDepth += 1;
			else if (/^\s*fi\b/.test(line)) condDepth -= 1;
			continue;
		}
		if (/^\s*if\s+\[\s*"\$RUN_(TESTS|CONTENT)"\s*=\s*1\s*\]\s*;\s*then\b/.test(line)) {
			condDepth = 1;
			continue;
		}
		if (/^\s*run\s+"[^"]+"\s/.test(line)) actual += 1;
	}
	return { declared, actual };
}

function checkRepo(root) {
	const errors = [];
	const notes = [];

	const ls = git(["ls-files", "-s"], root);
	if (ls.status !== 0) {
		errors.push(`git ls-files -s 失败（cwd=${root}）：${(ls.stderr || ls.stdout || "").trim()}`);
	} else {
		const symlinks = [];
		for (const line of ls.stdout.split("\n")) {
			if (!line) continue;
			const m = /^(\d{6}) \S+ \d+\t(.*)$/.exec(line);
			if (m && m[1] === "120000") symlinks.push(m[2]);
		}
		if (symlinks.length > 0) {
			errors.push(`git ls-files -s 含 ${symlinks.length} 个 120000 软链：${symlinks.join(", ")}`);
		} else {
			notes.push("无 120000 软链");
		}
	}

	const verifyPath = path.join(root, "tools/verify.sh");
	if (fs.existsSync(verifyPath)) {
		const { declared, actual } = parseVerifyLegs(fs.readFileSync(verifyPath, "utf8"));
		if (declared === null) {
			errors.push("tools/verify.sh 头注缺「默认 N 腿」口径");
		} else if (declared !== actual) {
			errors.push(`tools/verify.sh 头注写「默认 ${declared} 腿」但实际默认 run 调用 ${actual} 条`);
		} else {
			notes.push(`verify.sh 默认 ${declared} 腿 = 实际 ${actual} 腿`);
		}
	} else {
		notes.push("tools/verify.sh 不存在，跳过腿数检查");
	}

	return { ok: errors.length === 0, errors, notes };
}

function runSelfIn(cwd) {
	return spawnSync(process.execPath, [SELF], { cwd, encoding: "utf8", timeout: 20000 });
}

function writeVerify(dir, { declared, defaultRuns, conditionalRuns = 0 }) {
	const lines = [
		"#!/usr/bin/env bash",
		`# 测试 fixture：默认 ${declared} 腿`,
		"set -uo pipefail",
		"run() { :; }",
	];
	for (let i = 0; i < defaultRuns; i += 1) lines.push(`run "leg-${i}" true`);
	if (conditionalRuns > 0) {
		lines.push('if [ "$RUN_TESTS" = 1 ]; then');
		for (let i = 0; i < conditionalRuns; i += 1) lines.push(`\trun "extra-${i}" true`);
		lines.push("fi");
	}
	const p = path.join(dir, "tools/verify.sh");
	fs.mkdirSync(path.dirname(p), { recursive: true });
	fs.writeFileSync(p, `${lines.join("\n")}\n`);
}

function initFakeRepo(dir, build) {
	fs.mkdirSync(dir, { recursive: true });
	const r = git(["init", "-q", "."], dir);
	if (r.status !== 0) throw new Error(`git init failed: ${r.stderr}`);
	build(dir);
	const add = git(["add", "-A"], dir);
	if (add.status !== 0) throw new Error(`git add failed: ${add.stderr}`);
	const commit = git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"], dir);
	if (commit.status !== 0) throw new Error(`git commit failed: ${commit.stderr}`);
}

function selftest() {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repo-hygiene-"));
	const results = [];
	const check = (name, expectOk, res, needle) => {
		const ok = expectOk ? res.status === 0 : res.status !== 0;
		const text = `${res.stdout ?? ""}${res.stderr ?? ""}`;
		const needleOk = !needle || text.includes(needle);
		results.push({ name, pass: ok && needleOk, status: res.status, text: text.trim(), expectOk, needle });
	};
	try {
		const clean = path.join(tmp, "clean");
		initFakeRepo(clean, (d) => {
			fs.writeFileSync(path.join(d, "a.txt"), "hi\n");
			writeVerify(d, { declared: 2, defaultRuns: 2, conditionalRuns: 1 });
		});
		check("正控：干净仓（无软链 + 腿数一致）", true, runSelfIn(clean));

		const noVerify = path.join(tmp, "no-verify");
		initFakeRepo(noVerify, (d) => fs.writeFileSync(path.join(d, "a.txt"), "hi\n"));
		check("正控：无 tools/verify.sh 的干净仓", true, runSelfIn(noVerify));

		const badLink = path.join(tmp, "bad-link");
		initFakeRepo(badLink, (d) => {
			fs.symlinkSync("/nonexistent", path.join(d, "a"));
			writeVerify(d, { declared: 2, defaultRuns: 2 });
		});
		check("阴控：120000 软链必红", false, runSelfIn(badLink), "120000");

		const badLegs = path.join(tmp, "bad-legs");
		initFakeRepo(badLegs, (d) => {
			fs.writeFileSync(path.join(d, "a.txt"), "hi\n");
			writeVerify(d, { declared: 3, defaultRuns: 2 });
		});
		check("阴控：头注腿数漂移必红", false, runSelfIn(badLegs), "默认 3 腿");

		const badHeader = path.join(tmp, "bad-header");
		initFakeRepo(badHeader, (d) => {
			fs.writeFileSync(path.join(d, "a.txt"), "hi\n");
			const p = path.join(d, "tools/verify.sh");
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.writeFileSync(p, '#!/usr/bin/env bash\nrun "x" true\n');
		});
		check("阴控：缺「默认 N 腿」头注必红", false, runSelfIn(badHeader), "默认");
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}

	const failed = results.filter((r) => !r.pass);
	for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"} ${r.name} (rc=${r.status}) ${r.text.split("\n")[0] ?? ""}`);
	console.log(`SUMMARY pass=${results.length - failed.length} fail=${failed.length}`);
	process.exit(failed.length > 0 ? 1 : 0);
}

if (process.argv.includes("--selftest")) {
	selftest();
} else {
	const ans = checkRepo(process.cwd());
	if (!ans.ok) {
		for (const e of ans.errors) console.log(`FAIL ${e}`);
		process.exit(1);
	}
	console.log(`repo-hygiene: OK（${ans.notes.join("；")}）`);
	process.exit(0);
}
