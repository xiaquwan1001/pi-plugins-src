// 打包可安装性门禁：`pi-mailbox` 的发布面必须能从 `node_modules` 里被纯 Node 跑起来
// （2026-12-07 审计 L0 追加待办：`src/contract.ts` 被 bin/follow/lock 三处 import，装进 node_modules 后
// Node 拒绝剥离那儿的 .ts —— ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING，mailbox-send 直接崩）。
// 显式 PI_CLEAN_AGENT_SNAPSHOT 走真实 Pi 单包安装。旧离线路径仍可诊断发布面，但解包或软链不算安装通过。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
/** 包目录（`pi-mailbox/`）。 */
const pkgDir = join(here, "..");
/** workspace 根：`npm pack -w pi-mailbox` 必须在这里跑。 */
const repoRoot = join(pkgDir, "..");

const run = (cmd, args, opts = {}) =>
	new Promise((resolve) => {
		try {
			execFile(cmd, args, { cwd: repoRoot, timeout: 120_000, ...opts }, (error, stdout, stderr) =>
				resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
			);
		} catch (error) {
			resolve({ code: -1, stdout: "", stderr: String(error) });
		}
	});

test("打包门禁：npm pack → 安装 → 装好的 mailbox-send --list 退出码 0，且 stderr 无类型剥离错误", async (t) => {
	const snapshotDir = process.env.PI_CLEAN_AGENT_SNAPSHOT;
	if (snapshotDir !== undefined) {
		// 复用同一套来源/双锁/内容/CLI/RPC 判据，不在失败时改走解包或源码链接。
		const { installLocalAgent } = await import("../../scripts/check-clean-agent.mjs");
		const checked = await installLocalAgent({ snapshotDir, name: "pi-mailbox", keep: true });
		try {
			assert.equal(checked.load.cli, "mailbox-send --list");
			checkPublishedFiles(join(checked.agentDir, "npm", "node_modules", "pi-mailbox"), "pi install");
		} finally {
			rmSync(checked.installDir, { recursive: true, force: true });
		}
		return;
	}
	const root = mkdtempSync(join(tmpdir(), "pi-mbx-pack-"));
	const prefix = join(root, "p");
	const home = join(root, "home");
	const mailbox = join(root, "mailbox");
	mkdirSync(home, { recursive: true });
	mkdirSync(mailbox, { recursive: true });
	try {
		// 不解析 npm 的 stdout（`npm test` 里 loglevel 会被外层改掉）：直接看 --pack-destination 里落下的 tarball。
		const packed = await run("npm", ["pack", "-w", "pi-mailbox", "--pack-destination", root, "--silent"]);
		const tarballs = readdirSync(root).filter((f) => f.endsWith(".tgz"));
		assert.equal(packed.code === 0 && tarballs.length === 1, true, `npm pack 失败（${packed.code}）：${packed.stderr}`);
		const tgz = join(root, tarballs[0]);

		// 真实安装；离线缓存不可用时退回「解包 + 建 .bin 符号链接」（npm 装 bin 就是这么做的），
		// 断言的核心不变：入口与 exports 必须在 node_modules 里跑起来。
		const installed = await run("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--offline", tgz]);
		let how = "npm install --offline";
		if (installed.code !== 0) {
			how = "tarball 解包 + .bin 符号链接（离线缓存不可用）";
			mkdirSync(join(prefix, "node_modules"), { recursive: true });
			const unpack = await run("tar", [
				"-xzf",
				tgz,
				"-C",
				join(prefix, "node_modules"),
				"--strip-components",
				"1",
				"--one-top-level=pi-mailbox",
			]);
			assert.equal(unpack.code, 0, `解包失败：${unpack.stderr}`);
			mkdirSync(join(prefix, "node_modules", ".bin"), { recursive: true });
			symlinkSync(
				join(prefix, "node_modules", "pi-mailbox", "bin", "mailbox-send"),
				join(prefix, "node_modules", ".bin", "mailbox-send"),
			);
			process.stderr.write(`[npm-install.test] 用了降级路径：${how}\n`);
		}
		const installedPkgDir = join(prefix, "node_modules", "pi-mailbox");
		const pkg = checkPublishedFiles(installedPkgDir, how);

		// 2026-12-18：pi-mailbox 的发布面转出未发布的工作区包（如 pi-session-registry/lib、pi-auto-core）。
		// `npm install --offline` 装不到它们，按 npm 的布局把仓库内同名 workspace 目录软链进临时前缀。
		// workspace 可能是嵌套路径（如 pi-auto-unified/pi-auto-core），按 package.json name 定位目录。
		const wsByName = new Map();
		for (const w of JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).workspaces ?? []) {
			const dir = join(repoRoot, w);
			const manifest = join(dir, "package.json");
			if (!existsSync(manifest)) continue;
			wsByName.set(JSON.parse(readFileSync(manifest, "utf8")).name, dir);
		}
		for (const name of Object.keys(pkg.dependencies ?? {})) {
			const dir = wsByName.get(name) ?? join(repoRoot, name);
			if (!existsSync(join(dir, "package.json"))) continue;
			const target = join(prefix, "node_modules", name);
			if (existsSync(join(target, "package.json"))) continue;
			mkdirSync(join(prefix, "node_modules"), { recursive: true });
			symlinkSync(dir, target);
			how = "工作区软链诊断";
		}

		const env = { ...process.env, HOME: home, PI_MAILBOX_DIR: mailbox };
		const bin = join(prefix, "node_modules", ".bin", "mailbox-send");
		const list = await run(bin, ["--list"], { env, cwd: home });
		assert.equal(list.code, 0, `装好的 CLI 跑不起来（${how}）：${list.stderr}`);
		assert.doesNotMatch(
			list.stderr,
			/ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/,
			"类型剥离在 node_modules 下不可用 —— 说明发布面又指回 .ts 了",
		);

		// exports 映射本身也要能 import（follow/lock 的库面走的就是这条路）。
		const contract = await run(
			process.execPath,
			["-e", "import('pi-mailbox/contract').then((m) => console.log(typeof m.mailboxRoot, typeof m.writeMessage))"],
			{ env, cwd: prefix },
		);
		assert.equal(contract.code, 0, `装好的 pi-mailbox/contract import 失败（${how}）：${contract.stderr}`);
		assert.equal(contract.stdout.trim(), "function function");
		const tasks = await run(
			process.execPath,
			["-e", "import('pi-mailbox/tasks').then((m) => console.log(typeof m.readClaimedTask, typeof m.annotateClaimedTasks))"],
			{ env, cwd: prefix },
		);
		assert.equal(tasks.code, 0, `装好的 pi-mailbox/tasks import 失败（${how}）：${tasks.stderr}`);
		assert.equal(tasks.stdout.trim(), "function function");
		if (how !== "npm install --offline") t.skip(`${how}：仅验证发布面，不计真实安装通过`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function checkPublishedFiles(installedPkgDir, how) {
	assert.equal(existsSync(join(installedPkgDir, "bin", "mailbox-send")), true, `files 必须带上 bin（${how}）`);
	// `.ts` 在 node_modules 里不可 type-strip，`.mjs` + 手写 `.d.mts` 才是可安装形状。
	const pkg = JSON.parse(readFileSync(join(installedPkgDir, "package.json"), "utf8"));
	assert.equal(pkg.exports["./contract"], "./src/contract.mjs", "exports 的 contract 必须指向 .mjs");
	assert.equal(existsSync(join(installedPkgDir, "src", "contract.mjs")), true, "src/contract.mjs 必须进包");
	assert.equal(existsSync(join(installedPkgDir, "src", "contract.d.mts")), true, "src/contract.d.mts 必须进包（TS 消费面）");
	assert.equal(existsSync(join(installedPkgDir, "src", "contract.ts")), false, "不许再把 .ts 当发布面");
	return pkg;
}
