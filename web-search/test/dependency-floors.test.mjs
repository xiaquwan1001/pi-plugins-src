// 拆分后的依赖断言：pi-web-search-local 是薄 pi 适配层，通用核心在独立仓 `web-search-core`；
// 本包不再直接依赖 pi-plugin-kit / mcp-stdio-server（TS loader 与 MCP 骨架都经由核心使用）。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(here, "..");
// 当前布局下的独立核心仓：pi-related/pi-plugins/self/web-search -> agent-tools/published-npm-packages/web-search-core
const coreManifestPath = join(pkgDir, "..", "..", "..", "..", "agent-tools", "published-npm-packages", "web-search-core", "package.json");

test("薄适配层只依赖 web-search-core，不再依赖 pi-plugin-kit / mcp-stdio-server", () => {
	const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
	const declaredDeps = manifest.dependencies ?? {};
	assert.deepEqual(Object.keys(declaredDeps), ["web-search-core"], "薄适配层的唯一运行时依赖应是 web-search-core");
	assert.match(declaredDeps["web-search-core"], /^\^0\.1\.\d+$/);
	// 本地 checkout 若带独立核心仓，核对声明范围与核心版本匹配（核心首发 0.1.0）。
	if (existsSync(coreManifestPath)) {
		const coreVersion = JSON.parse(readFileSync(coreManifestPath, "utf8")).version;
		const [maj, min] = coreVersion.split(".").map(Number);
		assert.equal(maj === 0 && min >= 1, true, `本地 web-search-core@${coreVersion} 不满足声明范围 ^0.1.0`);
	}
});
