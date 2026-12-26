// 契约导出手写面漂移机检：src/contract.mjs（发布 ABI）↔ src/contract.ts（测试/跨仓契约门面）
// 两份手写 re-export 清单的 v3 waiting 名单必须一致，防止只加一边再次漂移。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import * as publishedContract from "../src/contract.mjs";

const SRC_DIR = path.resolve(import.meta.dirname, "..", "src");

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

/** 返回 three-way 漂移清单：waiting 名单在 .mjs/.ts 两侧的缺失（空 = 一致）。 */
function waitingExportDrift(mjsSource, tsSource) {
	const mjs = parseExportNames(mjsSource);
	const ts = parseExportNames(tsSource);
	return {
		missingInTs: WAITING_EXPORTS.filter((name) => mjs.has(name) && !ts.has(name)),
		missingInMjs: WAITING_EXPORTS.filter((name) => ts.has(name) && !mjs.has(name)),
		missingInBoth: WAITING_EXPORTS.filter((name) => !mjs.has(name) && !ts.has(name)),
	};
}

const readSource = (name) => fs.readFileSync(path.join(SRC_DIR, name), "utf8");

/** 从 .d.mts 解析 `export declare function|const NAME` 的声明名。 */
function parseDtsNames(source) {
	const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
	const names = new Set();
	for (const match of stripped.matchAll(/export\s+declare\s+(?:function|const)\s+([A-Za-z0-9_$]+)/g)) {
		names.add(match[1]);
	}
	return names;
}

test("契约出口：contract.mjs 与 contract.ts 的 v3 waiting 导出一致，且发布 ABI 不扩大 policy 出口", () => {
	const mjsSource = readSource("contract.mjs");
	const tsSource = readSource("contract.ts");
	const mjsExports = parseExportNames(mjsSource);
	const tsExports = parseExportNames(tsSource);
	const dtsExports = parseDtsNames(readSource("contract.d.mts"));

	// 清单自身完整：.mjs 中所有 waiting 相关导出都必须纳入 WAITING_EXPORTS 参与对拍。
	const mjsWaitingNames = [...mjsExports].filter((name) => /waiting/i.test(name)).sort();
	for (const name of mjsWaitingNames) {
		assert.equal(WAITING_EXPORTS.includes(name), true, `contract.mjs 新增 waiting 导出 ${name} 未纳入机检名单`);
	}

	assert.deepEqual(waitingExportDrift(mjsSource, tsSource), { missingInTs: [], missingInMjs: [], missingInBoth: [] });
	for (const name of WAITING_EXPORTS) {
		assert.equal(Object.hasOwn(publishedContract, name), true, `contract.mjs 运行期缺出口 ${name}`);
		assert.equal(typeof publishedContract[name] !== "undefined", true, `contract.mjs 运行期出口 ${name} 未定义`);
	}
	// 发布 ABI（contract.mjs）只保持判活面：不得把 policy/units 出口塞进来。
	for (const name of ["evaluateHandoff", "handoffMode", "evaluateNight"]) {
		assert.equal(mjsExports.has(name), false, `contract.mjs 不应扩大 policy/units 出口：${name}`);
	}
	// 内部门面 .ts 侧保留 policy（预期反向差异，不在本轮收窄范围）。
	assert.equal(tsExports.has("evaluateHandoff"), true);
	// 发布类型面 .d.mts 必须同样声明全部 v3 waiting 导出（否则 TS 消费方看不到）。
	const missingInDts = WAITING_EXPORTS.filter((name) => !dtsExports.has(name));
	assert.deepEqual(missingInDts, [], `contract.d.mts 缺 waiting 导出声明：${missingInDts.join(", ")}`);
});

test("阴性控制：模拟 contract.ts 漏掉 waiting 导出时，机检必须报出漂移", () => {
	const mjsSource = readSource("contract.mjs");
	const tsSource = readSource("contract.ts");
	const driftedTs = tsSource.replace(/\n\s*pruneWaiting,\n/, "\n");
	assert.notEqual(driftedTs, tsSource, "阴性控制夹具必须真的删掉 pruneWaiting");
	assert.deepEqual(waitingExportDrift(mjsSource, driftedTs).missingInTs, ["pruneWaiting"]);

	// 反向同理：contract.mjs 漏掉 v3 waiting 导出也必须被抓到。
	const driftedMjs = mjsSource.replace(/\n\s*waitingBySessionDir,\n/, "\n");
	assert.notEqual(driftedMjs, mjsSource, "阴性控制夹具必须真的删掉 waitingBySessionDir");
	assert.deepEqual(waitingExportDrift(driftedMjs, tsSource).missingInMjs, ["waitingBySessionDir"]);

	// 类型面同理：contract.d.mts 漏掉声明也必须被 parseDtsNames 检出。
	const dtsSource = readSource("contract.d.mts");
	const driftedDts = dtsSource.replace(/export declare function pruneWaiting[^\n]*\n/, "");
	assert.notEqual(driftedDts, dtsSource, "阴性控制夹具必须真的删掉 pruneWaiting 声明");
	assert.deepEqual(WAITING_EXPORTS.filter((name) => !parseDtsNames(driftedDts).has(name)), ["pruneWaiting"]);
});
