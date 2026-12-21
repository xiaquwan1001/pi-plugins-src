// 依赖下限判别式断言（与 pi-wechat-gateway/test/npm-install.test.mjs 同款）：
// `bin/websearch.mjs` 与 `mcp-server.mjs` 消费 pi-plugin-kit 的 registerTsStrip / isTypeScriptUnsupported
// 与 mcp-stdio-server 的 textResult。忘把 dependencies 下限抬到这些 API 的首次发布版本 ⇒ 安装态会解析到
// 旧版并在 import 时报 `does not provide an export named ...`；这里离线即可发现（无需 npm 安装）。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(here, "..");
const workspaceRoot = join(pkgDir, "..");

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
const DEPENDENCY_API_FLOORS = {
	"mcp-stdio-server": { minVersion: "0.2.5", api: "textResult" },
	"pi-plugin-kit": { minVersion: "0.6.13", api: "registerTsStrip / isTypeScriptUnsupported" },
};

test("依赖下限：声明范围下限 >= 所消费 API 首次版本，且工作区版本满足声明范围", () => {
	const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
	const declaredDeps = manifest.dependencies ?? {};
	const workspaceDeps = Object.keys(declaredDeps).filter((name) => existsSync(join(workspaceRoot, name, "package.json")));
	assert.deepEqual(
		workspaceDeps.sort(),
		["mcp-stdio-server", "pi-plugin-kit"],
		"工作区内部依赖目前是 mcp-stdio-server + pi-plugin-kit；声明变了这里要跟着改",
	);
	for (const name of workspaceDeps) {
		const range = declaredDeps[name];
		const localManifest = JSON.parse(readFileSync(join(workspaceRoot, name, "package.json"), "utf8"));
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
	}
});
