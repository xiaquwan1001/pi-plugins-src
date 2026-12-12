/**
 * bash 变异面（`src/bashface.ts`）的自测：这一面是**可选面**，所以判据要同时证明「关得掉」与「关掉别的门不受影响」。
 *
 * 阴性控制：把 `resolveBashFaceMode()` 的 env 优先级写反（配置压过 env），`env=off + 配置 block` 那条必红；
 * 把 `off` 只当「不拦截不过检测」理解（仍跑 detect），非变异命令那条会因 false 而红不了 —— 所以这里
 * 直接用「变异命令 + off」证明它连 verdict 都不出。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, it } from "node:test";

import { BASH_FACE_ENV, bashFaceModeFromEnv, evaluateBashFace, resolveBashFaceMode } from "../src/bashface.ts";
import { DEFAULT_GUARD_CONFIG, parseGuardConfig, type GuardConfig } from "../src/config.ts";

let cwd = "";
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "write-guard-bashface-"));
});

/** 造一个「已存在、不在临时目录里」的文件，返回相对 cwd 的路径（会被当成变异目标）。 */
function existingFile(name: string): string {
	const realCwd = mkdtempSync(join(tmpdir(), "write-guard-bashface-cwd-"));
	cwd = realCwd;
	const path = join(realCwd, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "x");
	return name;
}

/** 本包默认配置（bash_mutation = block），并按需覆盖。 */
function config(over: Partial<GuardConfig> = {}, codes: Partial<GuardConfig["codes"]> = {}): GuardConfig {
	return { ...DEFAULT_GUARD_CONFIG, codes: { ...DEFAULT_GUARD_CONFIG.codes, ...codes }, ...over };
}

const MUTATING = () => `sed -i 's/x/y/' ${existingFile("target.txt")}`;
const HARMLESS = () => `cat ${existingFile("target.txt")}`;

describe("bash 面：开关", () => {
	it("默认（env 未设、配置 block）：变异命令出 verdict，理由带提改法三条", () => {
		const verdict = evaluateBashFace({ command: MUTATING(), config: config(), cwd, env: {} });
		assert.ok(verdict, "变异命令必须命中");
		assert.equal(verdict.mutation.kind, "sed_inplace");
		assert.match(verdict.reason, /edit \(oldText\/newText\)/);
	});

	it("env=off 压过配置 block：整块跳过（连 verdict 都不出）", () => {
		const verdict = evaluateBashFace({
			command: MUTATING(),
			config: config({}, { bash_mutation: "block" }),
			cwd,
			env: { [BASH_FACE_ENV]: "off" },
		});
		assert.equal(verdict, null);
	});

	it("配置 off + env 未设 ⇒ 跳过（JSON 一层也能整块关）", () => {
		assert.equal(evaluateBashFace({ command: MUTATING(), config: config({}, { bash_mutation: "off" }), cwd, env: {} }), null);
	});

	it("env=warn 只降档不关面：仍出 verdict（由 releaseOrBlock 决定不拦）", () => {
		const verdict = evaluateBashFace({ command: MUTATING(), config: config(), cwd, env: { [BASH_FACE_ENV]: "warn" } });
		assert.ok(verdict);
	});

	it("env 写错/为空不算数（不覆盖配置、也不报错）", () => {
		for (const raw of ["", "  ", "OFF ", "on", "1", "disable"]) {
			assert.equal(bashFaceModeFromEnv({ [BASH_FACE_ENV]: raw }), raw.trim().toLowerCase() === "off" ? "off" : undefined);
		}
		assert.equal(bashFaceModeFromEnv({}), undefined);
	});

	it("resolveBashFaceMode：env 优先，否则配置", () => {
		assert.equal(resolveBashFaceMode(config({}, { bash_mutation: "warn" }), {}), "warn");
		assert.equal(resolveBashFaceMode(config({}, { bash_mutation: "warn" }), { [BASH_FACE_ENV]: "block" }), "block");
	});
});

describe("bash 面：与本包其它门的关系", () => {
	it("整包 enabled:false ⇒ 本面也不跑", () => {
		assert.equal(evaluateBashFace({ command: MUTATING(), config: config({ enabled: false }), cwd, env: {} }), null);
	});

	it("非变异命令 / 空命令 ⇒ null（不制造噪音）", () => {
		assert.equal(evaluateBashFace({ command: HARMLESS(), config: config(), cwd, env: {} }), null);
		assert.equal(evaluateBashFace({ command: "", config: config(), cwd, env: {} }), null);
		assert.equal(evaluateBashFace({ command: undefined, config: config(), cwd, env: {} }), null);
		assert.equal(evaluateBashFace({ command: 42, config: config(), cwd, env: {} }), null);
	});

	it("env 只影响本面：配置解析完全不读 env（另外三个门照旧）", () => {
		const parsed = parseGuardConfig({ codes: { not_read: "block", bash_mutation: "block" } });
		assert.deepEqual(parsed.codes, { not_read: "block", modified_since_read: "block", truncated_write: "block", bash_mutation: "block" });
		// 关掉本面的环境变量不影响 parsed 本身，也不影响其它三个门
		assert.equal(resolveBashFaceMode(parsed, { [BASH_FACE_ENV]: "off" }), "off");
		assert.equal(parsed.codes.not_read, "block");
	});
});
