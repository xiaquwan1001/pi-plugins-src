// pi-bash-timeout 配置：默认值、env 优先、坏值回落+issue、项目配置只能收紧、关系约束。
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
	DEFAULT_LONG_SEC,
	DEFAULT_MAX_SEC,
	DEFAULT_TIMEOUT_SEC,
	MAX_HOST_TIMEOUT_SEC,
	ConfigCache,
	configPaths,
	loadBashTimeoutConfig,
	parseSeconds,
	resolveConfigFromSources,
} from "../src/config.ts";
import { makeSandbox } from "./helper.mjs";

test("config：空环境 + 无配置文件 ⇒ 默认 1800/21600/14400，无 issue", () => {
	const box = makeSandbox();
	try {
		const resolved = loadBashTimeoutConfig(box.cwd);
		assert.deepEqual(resolved.config, {
			defaultSec: DEFAULT_TIMEOUT_SEC,
			maxSec: DEFAULT_MAX_SEC,
			longSec: DEFAULT_LONG_SEC,
			off: false,
		});
		assert.equal(resolved.config.defaultSec, 1800);
		assert.equal(resolved.config.maxSec, 21600);
		assert.equal(resolved.config.longSec, 14400);
		assert.deepEqual(resolved.issues, []);
	} finally {
		box.cleanup();
	}
});

test("config：env 三档合法值生效且最高优先（覆盖用户/项目配置）", () => {
	const box = makeSandbox();
	try {
		assert.deepEqual(configPaths(box.cwd, { env: process.env }), {
			user: join(box.agentDir, "bash-timeout.json"),
			project: join(box.cwd, ".pi", "bash-timeout.json"),
		});
		mkdirSync(join(box.cwd, ".pi"), { recursive: true });
		writeFileSync(join(box.agentDir, "bash-timeout.json"), JSON.stringify({ defaultSec: 900, maxSec: 1200, longSec: 1000 }));
		writeFileSync(join(box.cwd, ".pi", "bash-timeout.json"), JSON.stringify({ defaultSec: 600 }));
		let resolved = loadBashTimeoutConfig(box.cwd);
		assert.deepEqual(
			{ defaultSec: resolved.config.defaultSec, maxSec: resolved.config.maxSec, longSec: resolved.config.longSec },
			{ defaultSec: 600, maxSec: 1200, longSec: 1000 },
		);
		assert.deepEqual(resolved.issues, []);

		box.setEnv({
			PI_BASH_TIMEOUT_DEFAULT_SEC: "300",
			PI_BASH_TIMEOUT_MAX_SEC: "1800",
			PI_BASH_TIMEOUT_LONG_SEC: "1500",
		});
		resolved = loadBashTimeoutConfig(box.cwd);
		assert.deepEqual(
			{ defaultSec: resolved.config.defaultSec, maxSec: resolved.config.maxSec, longSec: resolved.config.longSec },
			{ defaultSec: 300, maxSec: 1800, longSec: 1500 },
		);
		assert.deepEqual(resolved.issues, []);
	} finally {
		box.cleanup();
	}
});

test("config：非法 env（abc/0/-5/NaN/Infinity/超宿主上限）回落默认并产出 issue（坏值不能变成无上限）", () => {
	for (const bad of ["abc", "0", "-5", "NaN", "Infinity", String(MAX_HOST_TIMEOUT_SEC + 1)]) {
		const resolved = resolveConfigFromSources({ env: { PI_BASH_TIMEOUT_DEFAULT_SEC: bad }, user: undefined, project: undefined });
		assert.equal(resolved.config.defaultSec, DEFAULT_TIMEOUT_SEC, `bad=${bad} 应回落默认`);
		assert.equal(resolved.issues.length, 1, `bad=${bad} 应有一条 issue`);
		assert.equal(resolved.issues[0].source, "env");
		assert.equal(resolved.issues[0].field, "PI_BASH_TIMEOUT_DEFAULT_SEC");
		assert.equal(resolved.issues[0].fallback, DEFAULT_TIMEOUT_SEC);
	}
	const maxBad = resolveConfigFromSources({ env: { PI_BASH_TIMEOUT_MAX_SEC: "abc" }, user: undefined, project: undefined });
	assert.equal(maxBad.config.maxSec, DEFAULT_MAX_SEC);
	assert.equal(maxBad.issues.length, 1);
	const longBad = resolveConfigFromSources({ env: { PI_BASH_TIMEOUT_LONG_SEC: "-1" }, user: undefined, project: undefined });
	assert.equal(longBad.config.longSec, DEFAULT_LONG_SEC);
	assert.equal(longBad.issues.length, 1);
	const offBad = resolveConfigFromSources({ env: { PI_BASH_TIMEOUT_OFF: "maybe" }, user: undefined, project: undefined });
	assert.equal(offBad.config.off, false);
	assert.equal(offBad.issues[0].field, "PI_BASH_TIMEOUT_OFF");
});

test("config：非法/空白 env 不误报，parseSeconds 口径一致", () => {
	assert.equal(parseSeconds("300"), 300);
	assert.equal(parseSeconds(300), 300);
	assert.equal(parseSeconds(0), undefined);
	assert.equal(parseSeconds(-1), undefined);
	assert.equal(parseSeconds(NaN), undefined);
	assert.equal(parseSeconds(Infinity), undefined);
	assert.equal(parseSeconds("abc"), undefined);
	assert.equal(parseSeconds(""), undefined);
	assert.equal(parseSeconds(null), undefined);
	assert.equal(parseSeconds(MAX_HOST_TIMEOUT_SEC + 1), undefined);

	const blank = resolveConfigFromSources({ env: { PI_BASH_TIMEOUT_DEFAULT_SEC: "   " }, user: undefined, project: undefined });
	assert.equal(blank.config.defaultSec, DEFAULT_TIMEOUT_SEC);
	assert.deepEqual(blank.issues, []);
});

test("config：项目配置只能收紧不能放宽（改大/关默认注入被拒 + issue）", () => {
	const box = makeSandbox();
	try {
		mkdirSync(join(box.cwd, ".pi"), { recursive: true });
		writeFileSync(join(box.agentDir, "bash-timeout.json"), JSON.stringify({ defaultSec: 900, maxSec: 1200, longSec: 1000 }));

		// 收紧：全部 ≤ 用户档 ⇒ 接受，无 issue
		writeFileSync(
			join(box.cwd, ".pi", "bash-timeout.json"),
			JSON.stringify({ defaultSec: 600, maxSec: 900, longSec: 800 }),
		);
		let resolved = loadBashTimeoutConfig(box.cwd);
		assert.deepEqual(
			{ defaultSec: resolved.config.defaultSec, maxSec: resolved.config.maxSec, longSec: resolved.config.longSec },
			{ defaultSec: 600, maxSec: 900, longSec: 800 },
		);
		assert.deepEqual(resolved.issues, []);

		// 放宽：default 86400 被拒，保留 900；maxSec 放宽也被拒
		writeFileSync(
			join(box.cwd, ".pi", "bash-timeout.json"),
			JSON.stringify({ defaultSec: 86400, maxSec: 99999, longSec: 88888 }),
		);
		resolved = loadBashTimeoutConfig(box.cwd);
		assert.equal(resolved.config.defaultSec, 900);
		assert.equal(resolved.config.maxSec, 1200);
		assert.equal(resolved.config.longSec, 1000);
		assert.equal(resolved.issues.length, 3);
		assert.ok(resolved.issues.every((issue) => issue.source === "project" && /只能收紧不能放宽/.test(issue.message)));

		// off=true 也是放宽 ⇒ 被拒；非布尔值 ⇒ 非法 issue
		writeFileSync(join(box.cwd, ".pi", "bash-timeout.json"), JSON.stringify({ off: true }));
		resolved = loadBashTimeoutConfig(box.cwd);
		assert.equal(resolved.config.off, false);
		assert.equal(resolved.issues.length, 1);
		assert.match(resolved.issues[0].message, /只能收紧不能放宽/);

		writeFileSync(join(box.cwd, ".pi", "bash-timeout.json"), JSON.stringify({ off: "yes" }));
		resolved = loadBashTimeoutConfig(box.cwd);
		assert.equal(resolved.config.off, false);
		assert.equal(resolved.issues.length, 1);
		assert.match(resolved.issues[0].message, /布尔/);

		// 用户 off=true，项目 off=false 是收紧 ⇒ 允许
		writeFileSync(join(box.agentDir, "bash-timeout.json"), JSON.stringify({ off: true }));
		writeFileSync(join(box.cwd, ".pi", "bash-timeout.json"), JSON.stringify({ off: false }));
		resolved = loadBashTimeoutConfig(box.cwd);
		assert.equal(resolved.config.off, false);
		assert.deepEqual(resolved.issues, []);
	} finally {
		box.cleanup();
	}
});

test("config：JSON 解析失败/非对象/坏字段回落并产出 issue", () => {
	const box = makeSandbox();
	try {
		mkdirSync(join(box.cwd, ".pi"), { recursive: true });
		writeFileSync(join(box.agentDir, "bash-timeout.json"), "{not json");
		writeFileSync(join(box.cwd, ".pi", "bash-timeout.json"), JSON.stringify({ defaultSec: "abc" }));
		const resolved = loadBashTimeoutConfig(box.cwd);
		assert.equal(resolved.config.defaultSec, DEFAULT_TIMEOUT_SEC);
		assert.equal(resolved.issues.length, 2);
		assert.equal(resolved.issues[0].source, "user");
		assert.match(resolved.issues[0].message, /JSON 解析失败/);
		assert.equal(resolved.issues[1].source, "project");
		assert.equal(resolved.issues[1].field, "defaultSec");

		writeFileSync(join(box.agentDir, "bash-timeout.json"), JSON.stringify([1, 2, 3]));
		const arrayResolved = loadBashTimeoutConfig(box.cwd);
		assert.ok(arrayResolved.issues.some((issue) => issue.source === "user" && /JSON 对象/.test(issue.message)));
	} finally {
		box.cleanup();
	}
});

test("config：配置文件路径是目录/不可读 ⇒ 不抛、落 source issue 并回落默认", () => {
	const box = makeSandbox();
	try {
		const userPath = join(box.agentDir, "bash-timeout.json");
		const projectPath = join(box.cwd, ".pi", "bash-timeout.json");
		mkdirSync(userPath);
		mkdirSync(projectPath, { recursive: true });

		const resolved = loadBashTimeoutConfig(box.cwd);
		assert.equal(resolved.config.defaultSec, DEFAULT_TIMEOUT_SEC);
		const readIssues = resolved.issues.filter((issue) => /读取失败/.test(issue.message));
		assert.equal(readIssues.length, 2);
		assert.deepEqual(readIssues.map((issue) => issue.source), ["user", "project"]);
		assert.equal(readIssues[0].field, userPath);
		assert.equal(readIssues[0].value, null);
		assert.equal(readIssues[0].fallback, null);
		assert.match(readIssues[0].message, /EISDIR/);
		assert.equal(readIssues[1].field, projectPath);

		// chmod 000 不可读（root 下 chmod 无效，跳过；目录路径已无条件下覆盖）
		if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
			rmSync(userPath, { recursive: true, force: true });
			rmSync(projectPath, { recursive: true, force: true });
			writeFileSync(userPath, "{}");
			chmodSync(userPath, 0o000);
			const denied = loadBashTimeoutConfig(box.cwd);
			assert.equal(denied.config.defaultSec, DEFAULT_TIMEOUT_SEC);
			const deniedIssue = denied.issues.find((issue) => issue.source === "user" && /读取失败/.test(issue.message));
			assert.ok(deniedIssue);
			assert.match(deniedIssue.message, /EACCES/);
		}
	} finally {
		box.cleanup();
	}
});

test("config：defaultSec/longSec > maxSec 时压到 maxSec 并产出 relation issue", () => {
	const resolved = resolveConfigFromSources({
		env: { PI_BASH_TIMEOUT_DEFAULT_SEC: "5000", PI_BASH_TIMEOUT_LONG_SEC: "6000" },
		user: undefined,
		project: { maxSec: 1200 },
	});
	assert.equal(resolved.config.maxSec, 1200);
	assert.equal(resolved.config.defaultSec, 1200);
	assert.equal(resolved.config.longSec, 1200);
	const relationIssues = resolved.issues.filter((issue) => issue.source === "relation");
	assert.equal(relationIssues.length, 2);
});

test("config：ConfigCache 随 env 变化即时失效，invalidate 重读", () => {
	const box = makeSandbox();
	try {
		const cache = new ConfigCache();
		assert.equal(cache.get(box.cwd).config.defaultSec, DEFAULT_TIMEOUT_SEC);
		box.setEnv({ PI_BASH_TIMEOUT_DEFAULT_SEC: "777" });
		assert.equal(cache.get(box.cwd).config.defaultSec, 777);
		cache.invalidate();
		assert.equal(cache.get(box.cwd).config.defaultSec, 777);
	} finally {
		box.cleanup();
	}
});
