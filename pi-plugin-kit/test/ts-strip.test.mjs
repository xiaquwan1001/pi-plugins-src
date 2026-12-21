// TS 擦类型 loader 的注册入口：`isTypeScriptUnsupported` 分类 + `registerTsStrip` 能在子进程里
// 载入 node_modules 下的 .ts（Node 内置剥离对那条路径明确拒绝，所以 loader 必须真的挂上）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isTypeScriptUnsupported, registerTsStrip } from "../index.mjs";

const KIT_URL = pathToFileURL(fileURLToPath(new URL("../index.mjs", import.meta.url))).href;

test("isTypeScriptUnsupported：认 ERR_NO_TYPESCRIPT 与 message 提到 TypeScript support，其余为 false", () => {
	const byCode = Object.assign(new Error("boom"), { code: "ERR_NO_TYPESCRIPT" });
	assert.equal(isTypeScriptUnsupported(byCode), true);
	assert.equal(isTypeScriptUnsupported(new Error("This Node build has no TypeScript support")), true);
	assert.equal(isTypeScriptUnsupported(new Error("Cannot find module 'x'")), false);
	assert.equal(isTypeScriptUnsupported(undefined), false);
	assert.equal(isTypeScriptUnsupported("ERR_NO_TYPESCRIPT"), false, "只认 Error 对象的 code，不认裸字符串");
});

test("registerTsStrip：注册后在子进程里能原生 import node_modules 下的 .ts（类型被擦掉）", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-plugin-kit-ts-strip-"));
	try {
		const pkg = join(root, "node_modules", "fake-pkg");
		mkdirSync(pkg, { recursive: true });
		const tsFile = join(pkg, "mod.ts");
		writeFileSync(
			tsFile,
			"interface Answer { value: number }\nexport const answer: Answer = { value: 42 };\nexport const doubled: number = answer.value * 2;\n",
		);
		const script = join(root, "runner.mjs");
		writeFileSync(
			script,
			[
				`import { registerTsStrip } from ${JSON.stringify(KIT_URL)};`,
				"let before = null;",
				"try { await import(process.argv[2]); } catch (error) { before = error; }",
				"if (!before) throw new Error('未注册 loader 前不该能载入 node_modules 下的 .ts');",
				"registerTsStrip(import.meta.url);",
				"const mod = await import(process.argv[2]);",
				"process.stdout.write(JSON.stringify({ before: before.code ?? String(before), doubled: mod.doubled }));",
			].join("\n"),
		);
		const out = execFileSync(process.execPath, [script, pathToFileURL(tsFile).href], { encoding: "utf8" });
		const result = JSON.parse(out);
		assert.equal(result.before, "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING");
		assert.equal(result.doubled, 84);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
