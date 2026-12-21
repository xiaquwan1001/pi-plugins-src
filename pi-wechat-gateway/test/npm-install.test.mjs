// 打包可安装性门禁：`npm i -g` 后的 .bin 必须真能跑（2026-12-06 实测：bin 指向 src/main.ts 时
// Node 拒绝剥离 node_modules 下的 .ts —— ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING，CLI 直接崩）。
// 这条用例走真实的 npm pack → npm install → .bin/pi-wechat-gateway status，改回 .ts bin 会立刻红。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const main = join(repo, "src", "main.ts");

const run = (cmd, args, opts = {}) =>
	new Promise((resolve) => {
		try {
			execFile(cmd, args, { cwd: repo, timeout: 120_000, ...opts }, (error, stdout, stderr) =>
				resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
			);
		} catch (error) {
			resolve({ code: -1, stdout: "", stderr: String(error) });
		}
	});

test("打包门禁：npm pack → npm install → .bin/pi-wechat-gateway status 退出码 0，且 stderr 无类型剥离警告", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-pack-"));
	const prefix = join(root, "p");
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });
	try {
		// 不解析 npm 的 stdout（在 `npm test` 里 loglevel 会被外层改掉，`--json --silent` 可能什么都不打）：
		// 直接看 --pack-destination 里落下的 tarball。
		const packed = await run("npm", ["pack", "--pack-destination", root, "--silent"]);
		const tarballs = readdirSync(root).filter((f) => f.endsWith(".tgz"));
		assert.equal(packed.code === 0 && tarballs.length === 1, true, `npm pack 失败（${packed.code}）：${packed.stderr}`);
		const tgz = join(root, tarballs[0]);

		// 真实安装；离线缓存不可用时退回「解包 + 建 .bin 符号链接」（npm 装 bin 就是这么做的），
		// 断言的核心不变：入口必须能在 node_modules 里跑起来。
		const installed = await run("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--offline", tgz]);
		let how = "npm install --offline";
		if (installed.code !== 0) {
			how = "tarball 解包 + .bin 符号链接（离线缓存不可用）";
			mkdirSync(join(prefix, "node_modules"), { recursive: true });
			const unpack = await run("tar", ["-xzf", tgz, "-C", join(prefix, "node_modules"), "--strip-components", "1", "--one-top-level=pi-wechat-gateway"]);
			assert.equal(unpack.code, 0, `解包失败：${unpack.stderr}`);
			mkdirSync(join(prefix, "node_modules", ".bin"), { recursive: true });
			symlinkSync(join(prefix, "node_modules", "pi-wechat-gateway", "bin", "pi-wechat-gateway.mjs"), join(prefix, "node_modules", ".bin", "pi-wechat-gateway"));
			process.stderr.write(`[npm-install.test] 用了降级路径：${how}\n`);
		}
		const bin = join(prefix, "node_modules", ".bin", "pi-wechat-gateway");
		// 工作区内部包（`mcp-stdio-server`）还没发布：`npm install --offline` 装不到它，降级路径也不会带。
		// 按 npm 的布局把仓库里的同名 workspace 目录链接进临时前缀（`node_modules/<name> -> <repo>/../<name>`），
		// 断言一条不改 —— 验的仍是「入口能在 node_modules 里跑起来」。
		// 工作区内部依赖（仓库目录里同名包）：`npm install --offline` 可能从缓存装到已发布的注册表版本，
		// 但本仓当前源码可能带着尚未发布的 additive 变更（不 bump 不发布），那份旧版会让这个测试变得
		// 依赖本机 npm 缓存状态。所以内部依赖一律用当前工作区的同名目录覆盖，断言验的是
		// 「当前源码打出的 tarball + 当前工作区依赖」能装上跑起来。
		const declared = Object.keys(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).dependencies ?? {});
		const workspaceDeps = declared.filter((name) => existsSync(join(dirname(repo), name, "package.json")));
		assert.deepEqual(
			workspaceDeps,
			["mcp-stdio-server", "pi-plugin-kit", "pi-session-registry"],
			"工作区内部依赖目前是 mcp-stdio-server + pi-plugin-kit + pi-session-registry（presence 读面转出它）；声明变了这里要跟着改",
		);
		for (const name of workspaceDeps) {
			mkdirSync(join(prefix, "node_modules"), { recursive: true });
			rmSync(join(prefix, "node_modules", name), { recursive: true, force: true });
			symlinkSync(join(dirname(repo), name), join(prefix, "node_modules", name));
		}
		for (const name of workspaceDeps) {
			assert.equal(existsSync(join(prefix, "node_modules", name, "package.json")), true, `${name} 必须能被装好的 CLI 解析到`);
		}
		assert.equal(existsSync(bin), true, `没有 bin 链接（${how}）`);
		const pkg = JSON.parse(readFileSync(join(prefix, "node_modules", "pi-wechat-gateway", "package.json"), "utf8"));
		assert.equal(pkg.bin["pi-wechat-gateway"], "bin/pi-wechat-gateway.mjs", "bin 必须指向包装器，不能是 .ts（Node 拒绝剥离 node_modules 下的 .ts）");
		assert.equal(existsSync(join(prefix, "node_modules", "pi-wechat-gateway", "src", "main.ts")), true, "files 必须带上 src");
		// vendored 协议层必须随包发布，且安装面不再有 openclaw 依赖
		const vendorRoot = join(prefix, "node_modules", "pi-wechat-gateway", "src", "vendor", "openclaw-weixin");
		assert.equal(existsSync(join(vendorRoot, "dist", "src", "api", "api.js")), true, "tarball 必须包含 vendor 闭包");
		assert.equal(existsSync(join(vendorRoot, "LICENSE")), true, "tarball 必须包含 vendor LICENSE");
		const vendorMeta = JSON.parse(readFileSync(join(vendorRoot, "package.json"), "utf8"));
		assert.equal(vendorMeta.version, "2.4.10");
		assert.equal(vendorMeta.ilink_appid, "bot");
		assert.equal("@tencent-weixin/openclaw-weixin" in (pkg.dependencies ?? {}), false, "不再声明外部 openclaw-weixin 依赖");
		assert.equal("openclaw" in (pkg.dependencies ?? {}), false, "不声明 openclaw 依赖");
		const topLevel = new Set(readdirSync(join(prefix, "node_modules")));
		for (const forbidden of ["openclaw", "@openclaw", "@tencent-weixin"]) {
			assert.equal(topLevel.has(forbidden), false, `安装树不应出现 ${forbidden}`);
		}

		const env = { ...process.env, HOME: home, PI_WECHAT_STATE: join(root, "state"), PI_WECHAT_SYSTEMD: "off" };
		const status = await run(bin, ["status"], { env, cwd: home });
		assert.equal(status.code, 0, `装好的 CLI 跑不起来（${how}）：${status.stderr}`);
		const parsed = JSON.parse(status.stdout);
		assert.equal("delivery" in parsed, false, "模式开关已退役（入站只有队列）");
		assert.equal(parsed.inbound.queue.depth, 0);
		assert.doesNotMatch(status.stderr, /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/, "类型剥离在 node_modules 下不可用 —— 说明 bin 又指回 .ts 了");
		assert.doesNotMatch(status.stderr, /ExperimentalWarning/, "包装器的 shebang 必须压掉这一条警告（用户不该每次跑 CLI 都看到）");

		// MCP 入口同样要能从安装位置起：握手 + 工具表各一条断言
		const mcp = await new Promise((resolve) => {
			const child = execFile(bin, ["mcp"], { env, cwd: home, timeout: 60_000 }, (error, stdout, stderr) =>
				resolve({ code: error ? 1 : 0, stdout: String(stdout), stderr: String(stderr) }),
			);
			child.stdin?.end(
				`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
			);
		});
		assert.equal(mcp.code, 0, mcp.stderr);
		const replies = mcp.stdout.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
		assert.equal(replies[0].result.protocolVersion, "2025-11-25");
		assert.deepEqual(
			replies[1].result.tools.map((t) => t.name).sort(),
			["wechat_pull", "wechat_send", "wechat_status"],
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("线上路径零变更：systemd 模板仍由 install 按运行态生成、入口是包内 bin 包装器，仓库内直跑 status 正常", async () => {
	const unit = readFileSync(join(repo, "systemd", "pi-wechat-gateway.service"), "utf8");
	// 模板里只有占位符：本机路径由 `install` 填（用 src/main.ts 当 ExecStart 在 npm i -g 后会因
	// ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING 起不来，所以入口是 bin 包装器）
	assert.match(unit, /^ExecStart=@NODE@ @BIN@ run$/m, "单元入口必须是包内 bin 包装器（不是 src/main.ts）");
	assert.match(unit, /^WorkingDirectory=@PKG_ROOT@$/m);
	assert.match(unit, /^Environment=PI_WECHAT_STATE=/m);
	// 入站只有队列一条路（2026-12-07 删掉 mailbox 模式）：status 该报 inbound.queue，且不再有 delivery.mode
	const root = mkdtempSync(join(tmpdir(), "pi-wx-direct-"));
	try {
		const status = await run(process.execPath, [main, "status"], {
			env: { ...process.env, HOME: root, PI_WECHAT_STATE: join(root, "state"), PI_WECHAT_SYSTEMD: "off" },
		});
		assert.equal(status.code, 0, status.stderr);
		const payload = JSON.parse(status.stdout);
		assert.equal("delivery" in payload, false, "模式开关已退役");
		assert.equal(payload.inbound.queue.depth, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
