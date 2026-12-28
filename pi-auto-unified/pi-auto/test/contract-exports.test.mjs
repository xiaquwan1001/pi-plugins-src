// 契约出口机检：pi-auto-core/contract（唯一发布判活 ABI）↔ pi-auto/src/contract.ts（内部测试/跨仓契约门面），
// 并锁定已退役的 pi-auto-unattended/contract 子路径不再发布（无 exports["./contract"]、无发布 .mjs/.d.mts）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import * as coreContract from "pi-auto-core/contract";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const SRC_DIR = path.join(PKG_DIR, "src");

// v3 waiting 出口名单（含 v3 新增的 WAITING_GRACE_MS / pruneWaiting /
// readWaitingBySessionEnvelope / waitingBySessionDir / waitingBySessionPath）。
const WAITING_EXPORTS = [
	"isStaleWaiting",
	"pruneWaiting",
	"readWaitingBySessionEnvelope",
	"readWaitingEntries",
	"readWaitingEntriesForSession",
	"readWaitingEnvelope",
	"removeWaitingEntries",
	"resolveSessionPid",
	"sortEntries",
	"validExpectWake",
	"waitingBySessionDir",
	"waitingBySessionPath",
	"waitingPath",
	"waitingRoot",
	"WAITING_CONTRACT_VERSION",
	"WAITING_GRACE_MS",
	"WAITING_SOURCES",
	"writeWaitingEntry",
	"writeWaitingForSession",
];

/** 从源码解析 `export { ... }` 的对外名字（忽略注释；支持 `as` 别名取对外名）。 */
function parseExportNames(source) {
	const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
	const names = new Set();
	for (const match of stripped.matchAll(/export\s*\{([^}]*)\}/g)) {
		for (const raw of match[1].split(",")) {
			const spec = raw.trim();
			if (!spec) continue;
			const alias = spec.split(/\s+as\s+/).pop().trim();
			if (alias) names.add(alias);
		}
	}
	return names;
}

/** 返回 two-way 漂移清单：waiting 名单在 core 契约运行期与内部门面 .ts 之间的缺失（空 = 一致）。 */
function waitingExportDrift(coreNames, tsSource) {
	const ts = parseExportNames(tsSource);
	return {
		missingInTs: WAITING_EXPORTS.filter((name) => coreNames.has(name) && !ts.has(name)),
		missingInCore: WAITING_EXPORTS.filter((name) => ts.has(name) && !coreNames.has(name)),
		missingInBoth: WAITING_EXPORTS.filter((name) => !coreNames.has(name) && !ts.has(name)),
	};
}

const readSource = (name) => fs.readFileSync(path.join(SRC_DIR, name), "utf8");

/** 已退役的 pi-auto-unattended/contract 发布面必须消失（manifest 不导出子路径；发布文件已删）。 */
function retiredContractProblems(manifest, srcDir) {
	const problems = [];
	if (manifest.exports && Object.hasOwn(manifest.exports, "./contract")) problems.push("package.json 仍导出 ./contract");
	for (const name of ["contract.mjs", "contract.d.mts"]) {
		if (fs.existsSync(path.join(srcDir, name))) problems.push(`src/${name} 仍存在`);
	}
	return problems;
}

test("契约出口：pi-auto-core/contract 的 v3 waiting 导出全在内部门面，且 pi-auto-unattended/contract 已退役", () => {
	const tsSource = readSource("contract.ts");
	const coreNames = new Set(Object.keys(coreContract));
	const tsExports = parseExportNames(tsSource);
	const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8"));

	// 清单自身完整：门面中所有 waiting 相关导出都必须纳入 WAITING_EXPORTS 参与对拍。
	const tsWaitingNames = [...tsExports].filter((name) => /waiting/i.test(name)).sort();
	for (const name of tsWaitingNames) {
		assert.equal(WAITING_EXPORTS.includes(name), true, `contract.ts 新增 waiting 导出 ${name} 未纳入机检名单`);
	}

	assert.deepEqual(waitingExportDrift(coreNames, tsSource), { missingInTs: [], missingInCore: [], missingInBoth: [] });
	for (const name of WAITING_EXPORTS) {
		assert.equal(Object.hasOwn(coreContract, name), true, `pi-auto-core/contract 运行期缺出口 ${name}`);
		assert.equal(typeof coreContract[name] !== "undefined", true, `pi-auto-core/contract 运行期出口 ${name} 未定义`);
	}
	// 内部门面 .ts 侧保留 policy 出口（预期，不在发布 ABI 内）。
	assert.equal(tsExports.has("evaluateHandoff"), true);
	// 已退役子路径：不再导出 ./contract、发布文件已删；根出口保持。
	assert.deepEqual(retiredContractProblems(manifest, SRC_DIR), []);
	assert.equal(manifest.exports?.["."], "./extensions/pi-auto.ts");
	assert.equal(manifest.exports?.["./package.json"], "./package.json");
});

test("阴性控制：门面漏掉 waiting 导出、core 缺导出或重新暴露 ./contract 时，机检必须报出", () => {
	const tsSource = readSource("contract.ts");
	const coreNames = new Set(Object.keys(coreContract));
	const driftedTs = tsSource.replace(/\n\s*pruneWaiting,\n/, "\n");
	assert.notEqual(driftedTs, tsSource, "阴性控制夹具必须真的删掉 pruneWaiting");
	assert.deepEqual(waitingExportDrift(coreNames, driftedTs).missingInTs, ["pruneWaiting"]);

	// 反向同理：门面有而 core 运行期没有的 waiting 导出也必须被抓到。
	const coreWithoutWaiting = new Set([...coreNames].filter((name) => name !== "waitingBySessionDir"));
	assert.deepEqual(waitingExportDrift(coreWithoutWaiting, tsSource).missingInCore, ["waitingBySessionDir"]);

	// 发布面负控：把 ./contract 塞回 manifest 时机检应报出违规。
	const manifest = JSON.parse(fs.readFileSync(path.join(PKG_DIR, "package.json"), "utf8"));
	const reinstated = { ...manifest, exports: { ...manifest.exports, "./contract": "./src/contract.mjs" } };
	assert.notDeepEqual(retiredContractProblems(reinstated, SRC_DIR), []);
});
