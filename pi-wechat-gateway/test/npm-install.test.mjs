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

// 不依赖 npm/semver 包的最小 semver 校验：只覆盖本仓 dependencies 实际使用的 caret 范围（^x.y.z）。
const parseVersion = (value) => {
	const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(value));
	assert.ok(m, `不是合法 semver：${JSON.stringify(value)}`);
	return [Number(m[1]), Number(m[2]), Number(m[3])];
};
const compareVersion = (a, b) => {
	for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
	return 0;
};
/** caret 范围 `^x.y.z` ⇒ `[lower, upper)`；上限按 npm semver：major>0 抬 major，0.minor>0 抬 minor，0.0.x 抬 patch。 */
const caretBounds = (range) => {
	const m = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(String(range));
	assert.ok(m, `dependencies 的范围不是 caret 形式（^x.y.z）：${JSON.stringify(range)}`);
	const lower = [Number(m[1]), Number(m[2]), Number(m[3])];
	const upper =
		lower[0] > 0 ? [lower[0] + 1, 0, 0] : lower[1] > 0 ? [0, lower[1] + 1, 0] : [0, 0, lower[2] + 1];
	return { lower, upper };
};
const satisfiesCaret = (version, range) => {
	const v = parseVersion(version);
	const { lower, upper } = caretBounds(range);
	return compareVersion(v, lower) >= 0 && compareVersion(v, upper) < 0;
};

// 各工作区依赖里本包实际消费的 API 及其**首次随包发布**的版本。
// 忘把 dependencies 下限抬到 API 首次版本 ⇒ 安装态会解析到旧版并在 import 时报
// `does not provide an export named ...`；这条判别式断言离线即可发现。
const DEPENDENCY_API_FLOORS = {
	"mcp-stdio-server": { minVersion: "0.2.5", api: "textResult" },
	"pi-plugin-kit": { minVersion: "0.6.13", api: "registerTsStrip / isTypeScriptUnsupported" },
	// listPresence / registryRoot 自 0.1.0 起可用；0.1.4 起为本包声明的 caret 范围下限（0.1.4 = caret 范围基线）。
	"pi-session-registry": { minVersion: "0.1.4", api: "listPresence" },
};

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
		// 工作区内部包（`mcp-stdio-server@0.2.5` 等）已发布；这里仍按工作区覆盖做本地源码验证（发布版可能滞后于
		// 工作区当前源码，`npm install --offline` 装到的内部依赖版本不可控）。按 npm 的布局把仓库里的同名
		// workspace 目录链接进临时前缀（`node_modules/<name> -> <repo>/../<name>`），断言一条不改 —— 验的仍是
		// 「入口能在 node_modules 里跑起来」；发布面可安装性由 `check-release-face.sh --content` 保证。
		//
		// 注意判据边界：这条用例证明的是「当前源码打出的 tarball + 当前工作区依赖」在 node_modules 布局下能跑；
		// 它**不证明**「已发布的依赖版本按声明范围可安装」——因为下面会把 npm 安装/缓存到的内部依赖替换成
		// 工作区版本。那个发布面由 `bash scripts/check-release-face.sh --content`（同版本 tarball ↔ 本地 pack
		// 逐字节对拍）与发布顺序（先发 kit/mcp，再发消费包）保证；同时下面会断言工作区版本满足声明的 semver 范围，
		// 且声明下限不低于所消费 API 的首次版本，避免「版本没抬却全绿」。
		const pkg = JSON.parse(readFileSync(join(prefix, "node_modules", "pi-wechat-gateway", "package.json"), "utf8"));
		const declaredDeps = pkg.dependencies ?? {};
		const workspaceDeps = Object.keys(declaredDeps).filter((name) => existsSync(join(dirname(repo), name, "package.json")));
		assert.deepEqual(
			workspaceDeps,
			["mcp-stdio-server", "pi-plugin-kit", "pi-session-registry"],
			"工作区内部依赖目前是 mcp-stdio-server + pi-plugin-kit + pi-session-registry（presence 读面转出它）；声明变了这里要跟着改",
		);
		for (const name of workspaceDeps) {
			const range = declaredDeps[name];
			const localManifest = JSON.parse(readFileSync(join(dirname(repo), name, "package.json"), "utf8"));
			const localVersion = localManifest.version;
			// (a) 本地 workspace 版本必须满足声明的 semver 范围（例如声明 ^0.6.13 而工作区还是 0.6.12 ⇒ 红）。
			assert.equal(
				satisfiesCaret(localVersion, range),
				true,
				`工作区 ${name}@${localVersion} 不满足声明范围 ${name}@${range}（发布包会解析不到兼容版本）`,
			);
			// (c) 声明下限必须 >= 本包消费的 API 首次版本；忘抬下限（例如仍写 ^0.2.4）⇒ 红。
			const floor = DEPENDENCY_API_FLOORS[name];
			assert.ok(floor, `${name} 缺少 API 首次版本登记（DEPENDENCY_API_FLOORS）；新增工作区依赖时补上`);
			const { lower } = caretBounds(range);
			assert.ok(
				compareVersion(lower, parseVersion(floor.minVersion)) >= 0,
				`${name} 声明范围 ${range} 的下限 ${lower.join(".")} 低于 ${floor.api} 首次版本 ${floor.minVersion}`,
			);
			const existingManifest = join(prefix, "node_modules", name, "package.json");
			if (existsSync(existingManifest)) {
				const installedVersion = JSON.parse(readFileSync(existingManifest, "utf8")).version;
				if (!satisfiesCaret(installedVersion, range)) {
					process.stderr.write(
						`[npm-install.test] 安装/缓存到的 ${name}@${installedVersion} 不满足声明 ${range}，下面用工作区 ${localVersion} 替换（发布面可安装性不由此用例证明）\n`,
					);
				}
			}
			mkdirSync(join(prefix, "node_modules"), { recursive: true });
			rmSync(join(prefix, "node_modules", name), { recursive: true, force: true });
			symlinkSync(join(dirname(repo), name), join(prefix, "node_modules", name));
		}
		for (const name of workspaceDeps) {
			assert.equal(existsSync(join(prefix, "node_modules", name, "package.json")), true, `${name} 必须能被装好的 CLI 解析到`);
		}
		assert.equal(existsSync(bin), true, `没有 bin 链接（${how}）`);
		assert.equal(pkg.bin["pi-wechat-gateway"], "bin/pi-wechat-gateway.mjs", "bin 必须指向包装器，不能是 .ts（Node 拒绝剥离 node_modules 下的 .ts）");
		assert.equal(existsSync(join(prefix, "node_modules", "pi-wechat-gateway", "src", "main.ts")), true, "files 必须带上 src");
		// vendored 协议层必须随包发布，且安装面不再有 openclaw 依赖
		const vendorRoot = join(prefix, "node_modules", "pi-wechat-gateway", "src", "vendor", "openclaw-weixin");
		assert.equal(existsSync(join(vendorRoot, "dist", "src", "api", "api.js")), true, "tarball 必须包含 vendor 闭包");
		assert.equal(existsSync(join(vendorRoot, "dist", "src", "messaging", "send-media.js")), true, "tarball 必须包含附件发送闭包");
		assert.equal(existsSync(join(vendorRoot, "dist", "src", "cdn", "upload.js")), true, "tarball 必须包含 CDN 上传闭包");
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
