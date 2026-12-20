/**
 * bash 变异面（`index.mjs` 的开关/档位部分）的自测：这一面是**可选面**，所以判据要同时证明
 * 「关得掉」与「关掉别的门不受影响」。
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

import {
	BASH_FACE_ENV,
	DEFAULT_BASH_KINDS,
	bashFaceModeFromEnv,
	evaluateBashFace,
	resolveBashFaceMode,
	resolveBashKindMode,
} from "../index.mjs";

let cwd = "";
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "bash-guard-bashface-"));
});

/** 造一个「已存在、不在临时目录里」的文件，返回相对 cwd 的路径（会被当成变异目标）。 */
function existingFile(name) {
	const realCwd = mkdtempSync(join(tmpdir(), "bash-guard-bashface-cwd-"));
	cwd = realCwd;
	const path = join(realCwd, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "x");
	return name;
}

/** 默认配置（bash 面按 kind 取档：dd_of/truncate=block，其余五类=warn_after_block），并按需覆盖。 */
function config(over = {}, codes = {}) {
	return {
		enabled: true,
		mode: "block",
		codes: { bash_mutation: "block", ...codes },
		bashKinds: { ...DEFAULT_BASH_KINDS },
		...over,
	};
}

const MUTATING = () => `sed -i 's/x/y/' ${existingFile("target.txt")}`;
const HARMLESS = () => `cat ${existingFile("target.txt")}`;

describe("bash 面：开关", () => {
	it("默认（env 未设、默认按 kind 档位）：sed 命中并带 warn_after_block 档位与提改法三条", () => {
		const verdict = evaluateBashFace({ command: MUTATING(), config: config(), cwd, env: {} });
		assert.ok(verdict, "变异命令必须命中");
		assert.equal(verdict.mutation.kind, "sed_inplace");
		assert.equal(verdict.mode, "warn_after_block");
		assert.match(verdict.reason, /edit \(oldText\/newText\)/);
		assert.match(verdict.reason, /next identical attempt is released with a warning/);
		assert.doesNotMatch(verdict.reason, /third identical attempt is released/);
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

	it("配置 off + env 未设 ⇒ 跳过（配置层也能整块关）", () => {
		// 显式 codes.bash_mutation:"off" 会清掉默认按 kind 表（解析器在 pi-file-write-guard/src/config.ts，
		// 其映射由该包 test/config.test.ts 锁定）；这里锁定本库侧：codes off + 空 bashKinds ⇒ 整块跳过。
		const off = config({}, { bash_mutation: "off" });
		off.bashKinds = {};
		assert.equal(evaluateBashFace({ command: MUTATING(), config: off, cwd, env: {} }), null);
	});

	it("默认按 kind 取档：dd_of/truncate 硬拦，sed/redirect/append_redirect/tee 首拦后警告", () => {
		const defaults = config();
		assert.equal(resolveBashKindMode(defaults, "dd_of", {}), "block");
		assert.equal(resolveBashKindMode(defaults, "truncate", {}), "block");
		for (const kind of ["sed_inplace", "perl_inplace", "redirect", "append_redirect", "tee"]) {
			assert.equal(resolveBashKindMode(defaults, kind, {}), "warn_after_block", kind);
		}
		const dd = evaluateBashFace({ command: "dd if=img of=/dev/sdb", config: defaults, cwd, env: {} });
		assert.equal(dd?.mutation.kind, "dd_of");
		assert.equal(dd?.mode, "block");
	});

	it("bashKinds 可逐 kind 覆盖；codes.bash_mutation 是其兜底", () => {
		const custom = config();
		custom.bashKinds = { ...custom.bashKinds, sed_inplace: "warn", dd_of: "off" };
		assert.equal(resolveBashKindMode(custom, "sed_inplace", {}), "warn");
		assert.equal(resolveBashKindMode(custom, "dd_of", {}), "off");
		assert.equal(resolveBashKindMode(custom, "tee", {}), "warn_after_block");
		// 显式 codes.bash_mutation 清掉默认按 kind 档位，未显式配的 kind 全走兜底。
		const fallback = config({}, { bash_mutation: "warn" });
		fallback.bashKinds = { dd_of: "block" };
		assert.equal(resolveBashKindMode(fallback, "sed_inplace", {}), "warn");
		assert.equal(resolveBashKindMode(fallback, "tee", {}), "warn");
		assert.equal(resolveBashKindMode(fallback, "dd_of", {}), "block");
		const ddOff = evaluateBashFace({ command: "dd if=img of=/dev/sdb", config: custom, cwd, env: {} });
		assert.equal(ddOff, null, "dd_of 设为 off 后该 kind 不再出 verdict");
	});

	it("env=warn 只降档不关面：仍出 verdict，且档位是 warn（由 releaseOrBlock 决定不拦）", () => {
		const verdict = evaluateBashFace({ command: MUTATING(), config: config(), cwd, env: { [BASH_FACE_ENV]: "warn" } });
		assert.ok(verdict);
		assert.equal(verdict.mode, "warn");
	});

	it("env=block 覆盖默认按 kind 档位：sed 也变回 block（理由保留第三次放行原句）", () => {
		const verdict = evaluateBashFace({ command: MUTATING(), config: config(), cwd, env: { [BASH_FACE_ENV]: "block" } });
		assert.equal(verdict?.mode, "block");
		assert.match(verdict?.reason ?? "", /third identical attempt is released/);
	});

	it("env 写错/为空不算数（不覆盖配置、也不报错）", () => {
		for (const raw of ["", "  ", "OFF ", "on", "1", "disable"]) {
			assert.equal(bashFaceModeFromEnv({ [BASH_FACE_ENV]: raw }), raw.trim().toLowerCase() === "off" ? "off" : undefined);
		}
		assert.equal(bashFaceModeFromEnv({}), undefined);
	});

	it("resolveBashFaceMode：env 优先，否则配置；旧 deprecated mode:warn 也覆盖 bash 面", () => {
		assert.equal(resolveBashFaceMode(config({}, { bash_mutation: "warn" }), {}), "warn");
		assert.equal(resolveBashFaceMode(config({}, { bash_mutation: "warn" }), { [BASH_FACE_ENV]: "block" }), "block");
		const legacyWarn = evaluateBashFace({ command: MUTATING(), config: config({ mode: "warn" }), cwd, env: {} });
		assert.equal(legacyWarn?.mode, "warn", "legacy mode:warn 降档覆盖 bash 面，与 write/edit 面一致");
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

	it("env 只影响本面：配置对象里的其它门字段不受影响", () => {
		const parsed = config({}, { bash_mutation: "block" });
		parsed.codes.not_read = "block";
		parsed.codes.modified_since_read = "block";
		parsed.codes.truncated_write = "block";
		// 关掉本面的环境变量不影响 parsed 本身，也不影响其它三个门
		assert.equal(resolveBashFaceMode(parsed, { [BASH_FACE_ENV]: "off" }), "off");
		assert.equal(parsed.codes.not_read, "block");
		// 阴性对照：同一条规则下 env 未设时按配置走
		assert.equal(resolveBashFaceMode(parsed, {}), "block");
	});
});
