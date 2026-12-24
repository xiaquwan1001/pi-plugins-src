import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	CONFIG_RELOAD_MIN_INTERVAL_MS,
	WriteGuardConfigCache,
	DEFAULT_GUARD_CONFIG,
	DEPRECATED_CONFIG_KEYS,
	deprecatedConfigKeysIn,
	loadConfig,
	parseGuardConfig,
	readRawConfig,
} from "../src/config.ts";

describe("config", () => {
	it("parses and filters raw values", () => {
		const config = parseGuardConfig({ mode: "warn", exempt: ["**/gen/**", 42], requireRead: false });
		assert.equal(config.mode, "warn");
		assert.deepEqual(config.exempt, ["**/gen/**"]);
		assert.equal(config.requireRead, false);
	});

	it("falls back on invalid values", () => {
		assert.equal(parseGuardConfig({ mode: "nope" }).mode, DEFAULT_GUARD_CONFIG.mode);
		assert.deepEqual(parseGuardConfig(null), DEFAULT_GUARD_CONFIG);
	});

	it("deep-merges project config over global config", () => {
		const config = loadConfig("/proj", {
			agentDir: "/agent",
			readText: (path) =>
				path === "/agent/extensions/write-guard.json"
					? JSON.stringify({ checkStaleness: false, exempt: ["a/**"] })
					: path === "/proj/.pi/write-guard.json"
						? JSON.stringify({ exempt: ["b/**"] })
						: undefined,
		});
		assert.equal(config.checkStaleness, false);
		assert.deepEqual(config.exempt, ["b/**"]);
	});

	it("maps legacy booleans and explicit codes onto per-gate severity", () => {
		assert.equal(parseGuardConfig({ requireRead: false }).codes.not_read, "off");
		assert.equal(parseGuardConfig({ checkStaleness: false }).codes.modified_since_read, "off");
		assert.deepEqual(parseGuardConfig({ codes: { not_read: "warn" } }).codes, {
			not_read: "warn",
			modified_since_read: "block",
			truncated_write: "block",
			bash_mutation: "block",
		});
		// An explicit code wins over the legacy boolean.
		assert.equal(parseGuardConfig({ requireRead: false, codes: { not_read: "block" } }).codes.not_read, "block");
		assert.equal(parseGuardConfig({ codes: { not_read: "nope" } }).codes.not_read, "block");
	});

	it("defaults the read gates to write only and keeps shared defaults immutable", () => {
		const config = parseGuardConfig(null);
		assert.deepEqual(config.readGateTools, ["write"]);
		assert.equal(config.keepRatio, 0.5);
		config.readGateTools.push("edit");
		config.codes.not_read = "off";
		assert.deepEqual(DEFAULT_GUARD_CONFIG.readGateTools, ["write"]);
		assert.equal(DEFAULT_GUARD_CONFIG.codes.not_read, "block");
	});

	it("defaults the bash face to per-kind severity, with codes.bash_mutation as fallback", () => {
		const config = parseGuardConfig(null);
		assert.deepEqual(config.bashKinds, {
			sed_inplace: "warn_after_block",
			perl_inplace: "warn_after_block",
			redirect: "warn_after_block",
			append_redirect: "warn_after_block",
			tee: "warn_after_block",
		});
		assert.equal(config.codes.bash_mutation, "block");
		config.bashKinds.tee = "off";
		assert.equal(DEFAULT_GUARD_CONFIG.bashKinds.tee, "warn_after_block", "默认档位表不可被调用方改坏");
	});

	it("parses bashKinds; an explicit codes.bash_mutation clears the default kind profile", () => {
		assert.deepEqual(parseGuardConfig({ codes: { bash_mutation: "warn" } }).bashKinds, {});
		assert.deepEqual(parseGuardConfig({ bashKinds: { tee: "block", bogus: "warn" } }).bashKinds, {
			sed_inplace: "warn_after_block",
			perl_inplace: "warn_after_block",
			redirect: "warn_after_block",
			append_redirect: "warn_after_block",
			tee: "block",
		});
		const both = parseGuardConfig({ codes: { bash_mutation: "warn" }, bashKinds: { dd_of: "block" } });
		assert.deepEqual(both.bashKinds, { dd_of: "block" });
		// 非法值当没写（与 parseCodeMode 的既有口径一致），不清默认表。
		assert.equal(parseGuardConfig({ codes: { bash_mutation: "nope" } }).bashKinds.redirect, "warn_after_block");
	});

	it("bash 面配置解析：显式 off 清默认表；解析不读 env（env 只影响 bash 面判定）", () => {
		// 自 `test/bashface.test.ts` 迁出 bash 面后留在这里的解析器断言（行为与迁移前一致）。
		const off = parseGuardConfig({ codes: { bash_mutation: "off" } });
		assert.equal(off.codes.bash_mutation, "off");
		assert.deepEqual(off.bashKinds, {}, "显式 codes.bash_mutation 清掉默认按 kind 档位");
		const custom = parseGuardConfig({ bashKinds: { sed_inplace: "warn", dd_of: "off" } });
		assert.equal(custom.bashKinds.sed_inplace, "warn");
		assert.equal(custom.bashKinds.dd_of, "off");
		assert.equal(custom.bashKinds.tee, "warn_after_block", "未写的 kind 保留默认档位表");
		// env 只在 bash 面判定（pi-bash-guard#bashFaceModeFromEnv）里读；配置解析本身完全不读 env。
		const saved = process.env.PI_WRITE_GUARD_BASH;
		process.env.PI_WRITE_GUARD_BASH = "off";
		try {
			const parsed = parseGuardConfig({ codes: { not_read: "block" } });
			assert.equal(parsed.codes.bash_mutation, "block");
			assert.equal(parsed.bashKinds.tee, "warn_after_block");
		} finally {
			if (saved === undefined) delete process.env.PI_WRITE_GUARD_BASH;
			else process.env.PI_WRITE_GUARD_BASH = saved;
		}
	});

	it("falls back to defaults on a broken file", () => {
		const config = loadConfig("/proj", { agentDir: "/agent", readText: () => "{not json" });
		assert.deepEqual(config, DEFAULT_GUARD_CONFIG);
	});

	// 2026-12-07 审计 §3.4：三个 legacy 键只做兼容，读到时必须能定位「改哪个键」。
	it("names the deprecated keys and their replacements", () => {
		assert.deepEqual(deprecatedConfigKeysIn({ mode: "warn", exempt: [] }), ["mode"]);
		assert.deepEqual(deprecatedConfigKeysIn({ requireRead: false, checkStaleness: true }), ["requireRead", "checkStaleness"]);
		assert.deepEqual(deprecatedConfigKeysIn({ codes: { not_read: "off" } }), []);
		assert.deepEqual(deprecatedConfigKeysIn(null), []);
		assert.equal(DEPRECATED_CONFIG_KEYS.requireRead, "codes.not_read");
		assert.equal(DEPRECATED_CONFIG_KEYS.checkStaleness, "codes.modified_since_read");
		// 行为不变：legacy 键照旧映射到 codes。
		assert.equal(parseGuardConfig({ mode: "warn" }).mode, "warn");
	});

	it("reads the merged raw files (what the extension inspects for legacy keys)", () => {
		const raw = readRawConfig("/proj", {
			agentDir: "/agent",
			readText: (path) =>
				path === "/agent/extensions/write-guard.json"
					? JSON.stringify({ mode: "warn", exempt: ["a/**"] })
					: path === "/proj/.pi/write-guard.json"
						? JSON.stringify({ exempt: ["b/**"] })
						: undefined,
		});
		assert.deepEqual(raw, { mode: "warn", exempt: ["b/**"] });
		assert.deepEqual(deprecatedConfigKeysIn(raw), ["mode"]);
	});
});

// 2026-12-06 审计 §2.4：config 只 memo 不重读，改 `.pi/write-guard.json` 后不 `/reload` 不生效。
describe("config hot reload", () => {
	function countingCache(startMtime: number) {
		const state = { clock: 1_000_000, mtime: startMtime, loads: 0 };
		const cache = new WriteGuardConfigCache({
			now: () => state.clock,
			mtimeOf: () => state.mtime,
			load: () => {
				state.loads += 1;
				// 每次重载都换一个可观测的值，看调用方拿到的是新旧哪一份。
				return parseGuardConfig({ keepRatio: state.loads === 1 ? 0.5 : 0.9 });
			},
		});
		return { cache, state };
	}

	it("reloads when a config file's mtime moves, at most once per second", () => {
		const { cache, state } = countingCache(1);
		assert.equal(cache.get("/proj").keepRatio, 0.5);
		assert.equal(state.loads, 1);

		// 阴性对照 1：文件改了，但限频窗口内不重载（每秒最多一次）。
		state.mtime = 2;
		state.clock += CONFIG_RELOAD_MIN_INTERVAL_MS - 1;
		assert.equal(cache.get("/proj").keepRatio, 0.5);
		assert.equal(state.loads, 1);

		// 阳性：窗口过去 + mtime 变了 ⇒ 重载。
		state.clock += 1;
		assert.equal(cache.get("/proj").keepRatio, 0.9);
		assert.equal(state.loads, 2);

		// 阴性对照 2：窗口过去但 mtime 没变 ⇒ 不重复解析（静态解析成本不随调用次数增长）。
		state.clock += CONFIG_RELOAD_MIN_INTERVAL_MS * 3;
		assert.equal(cache.get("/proj").keepRatio, 0.9);
		assert.equal(state.loads, 2);
	});

	it("re-parses eagerly on invalidate (session_start / tree / compact)", () => {
		const { cache, state } = countingCache(1);
		assert.equal(cache.get("/proj").keepRatio, 0.5);
		cache.invalidate();
		assert.equal(cache.get("/proj").keepRatio, 0.9);
		assert.equal(state.loads, 2);
	});

	it("reloads when only the global config file changes", () => {
		// 全局那份是唯一带 extensions/ 段的配置路径；只动它的 mtime 也要触发重载。
		let globalMtime = 10;
		let clock = 0;
		let loads = 0;
		const cache = new WriteGuardConfigCache({
			now: () => clock,
			mtimeOf: (path) => (path.includes("extensions") ? globalMtime : undefined),
			load: () => {
				loads += 1;
				return parseGuardConfig(null);
			},
		});
		assert.equal(cache.get("/proj").keepRatio, DEFAULT_GUARD_CONFIG.keepRatio);
		globalMtime = 11;
		clock += CONFIG_RELOAD_MIN_INTERVAL_MS;
		assert.equal(cache.get("/proj").keepRatio, DEFAULT_GUARD_CONFIG.keepRatio);
		assert.equal(loads, 2);
	});
});
