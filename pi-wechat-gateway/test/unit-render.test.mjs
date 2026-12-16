// 单元模板化门禁（审计 §1.1）：`install` 必须按运行态生成单元，模板本身不得含本机路径/代理字面量。
// 判据：临时 HOME + 假包根 ⇒ 渲染结果不含 `pi-plugins` / `7890` / `/home/`，且 ExecStart 指向的
// 文件真实存在；反向控制：包根里没有 bin 时自检必须红。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import * as entryModule from "../src/main.ts";
import { execStartTargets, installNextSteps, missingExecStartTargets, parseExecStart, renderUnit } from "../src/unit.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const main = join(repo, "src", "main.ts");
const templatePath = join(repo, "systemd", "pi-wechat-gateway.service");

const template = () => readFileSync(templatePath, "utf8");

/** 假包根：只有 bin 包装器，模拟「另一台机器上的安装目录」。 */
function fakePackageRoot(tag, { withBin = true } = {}) {
	const root = mkdtempSync(join(tmpdir(), `pi-wx-${tag}-`));
	if (withBin) {
		mkdirSync(join(root, "bin"), { recursive: true });
		writeFileSync(join(root, "bin", "pi-wechat-gateway.mjs"), "#!/usr/bin/env node\n");
	}
	return root;
}

test("renderUnit：临时 HOME + 假包根 ⇒ 无 pi-plugins/7890//home/，ExecStart 指向的文件真实存在", () => {
	// 阴性控制：CLI 内部 helper 改从 src/unit.ts 直取；包根入口不再暴露它们（C19 锚点除外）。
	for (const name of ["execStartTargets", "installNextSteps", "missingExecStartTargets", "packageRoot", "UNIT_PLACEHOLDER", "installCrashHandlers", "EXIT_OK", "EXIT_CONFIG", "gwPaths"]) {
		assert.equal(name in entryModule, false, `包根入口不得再暴露 ${name}`);
	}
	assert.equal(typeof entryModule.renderUnit, "function", "C19 契约门按 src/main.ts 读 renderUnit");
	assert.equal(typeof entryModule.parseExecStart, "function", "C19 契约门按 src/main.ts 读 parseExecStart");
	const root = fakePackageRoot("unit-render");
	const pkg = join(root, "pkg");
	mkdirSync(join(pkg, "bin"), { recursive: true });
	writeFileSync(join(pkg, "bin", "pi-wechat-gateway.mjs"), "#!/usr/bin/env node\n");
	try {
		const real = renderUnit(template(), { execPath: process.execPath, packageRoot: pkg });

		assert.doesNotMatch(real, /pi-plugins/, "不得含本仓路径（那在任何别的机器上都不存在）");
		assert.doesNotMatch(real, /7890/, "代理端口是用户环境，不许打进公开包");
		// CI 的 TMPDIR 可能就在 /home 下，那种情况下这条断言无意义（会假红），只在临时目录不在 /home 时查。
		if (!root.startsWith("/home/")) assert.doesNotMatch(real, /\/home\//, "不得含任何家目录字面量（要用 %h）");

		assert.match(real, new RegExp(`^WorkingDirectory=${pkg}$`, "m"), "WorkingDirectory 必须是包根");
		assert.match(real, /^EnvironmentFile=-%h\/\.config\/pi-wechat-gateway\.env$/m, "代理/配置走用户自己的 EnvironmentFile");
		assert.match(real, /^RestartPreventExitStatus=3 78$/m);

		const args = parseExecStart(real);
		assert.deepEqual(args.slice(1), [join(pkg, "bin", "pi-wechat-gateway.mjs"), "run"], "ExecStart 必须是 <node> <包根>/bin/pi-wechat-gateway.mjs run");
		assert.equal(args[0], process.execPath, "ExecStart 的 node 必须是运行时的 process.execPath");
		for (const file of execStartTargets(real)) assert.equal(existsSync(file), true, `ExecStart 指向的文件不存在：${file}`);
		assert.deepEqual(missingExecStartTargets(real), [], "自检应当通过");

		// 未渲染的模板本身就是「示例」：没有本机路径、没有代理字面量
		const raw = template();
		assert.doesNotMatch(raw, /pi-plugins|7890|\/home\//);
		assert.match(raw, /@NODE@|@PKG_ROOT@/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("阴性控制：包根里没有 bin 包装器 ⇒ ExecStart 自检必须报缺失（否则自检是假绿）", () => {
	const root = fakePackageRoot("unit-missing", { withBin: false });
	try {
		const unit = renderUnit(template(), { execPath: process.execPath, packageRoot: root });
		const missing = missingExecStartTargets(unit);
		assert.deepEqual(missing, [join(root, "bin", "pi-wechat-gateway.mjs")], "缺的就是被 ExecStart 引用的包装器");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("首装引导：顺序是 login → start → status，且明写 enable-linger（不启用则退出登录即停）", () => {
	const lines = installNextSteps({ link: "/h/.local/bin/pi-wechat-gateway", unitPath: "/h/.config/systemd/user/pi-wechat-gateway.service" });
	const text = lines.join("\n");
	const at = (needle) => text.indexOf(needle);
	assert.ok(at("pi-wechat-gateway login") >= 0 && at("pi-wechat-gateway start") > at("pi-wechat-gateway login"), "login 在 start 之前");
	assert.ok(at("pi-wechat-gateway status") > at("pi-wechat-gateway start"), "status 在最后");
	assert.match(text, /loginctl enable-linger \$USER/);
	assert.match(text, /全仓收不到微信/, "说清停的后果（单通道）");
	assert.match(text, /journalctl --user -u pi-wechat-gateway/, "排障一行");
});

test("install：没有 systemd user 会话 ⇒ 退出码 4 + 人话，且不写任何单元", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-install-"));
	try {
		const r = await new Promise((resolve) => {
			const child = execFile(
				process.execPath,
				[main, "install"],
				{ env: { ...process.env, HOME: root, PI_WECHAT_SYSTEMD: "off" }, timeout: 20_000 },
				(error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stderr: String(stderr) }),
			);
			child.stdout?.resume();
		});
		assert.equal(r.code, 4, `没有 systemd 时必须 exit 4（环境不可用）：${r.stderr}`);
		assert.match(r.stderr, /systemd/);
		assert.match(r.stderr, /pi-wechat-gateway run/, "要给出前台跑这条退路");
		assert.equal(existsSync(join(root, ".config", "systemd", "user", "pi-wechat-gateway.service")), false, "不得留下半成品单元");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
