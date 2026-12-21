// pi-bash-timeout 纯策略：§5.5 阳性/阴性核心（未设注入、坏值回落、显式保留、cap、哨兵与引号/heredoc 负例、off 语义）。
import assert from "node:assert/strict";
import test from "node:test";

import { defaultConfig } from "../src/config.ts";
import { detectLongMarker, formatDefaultInjectNotice, formatTimeoutNote, formatVerdictNote, resolvePolicy } from "../src/policy.ts";

function cfg(overrides = {}) {
	return { ...defaultConfig(), ...overrides };
}

test("policy：timeout 未设 ⇒ inject 默认 1800s，不落审计（避免每次 inject 刷日志）", () => {
	const verdict = resolvePolicy({ command: "echo hi", timeout: undefined, env: {}, config: cfg() });
	assert.equal(verdict.action, "inject");
	assert.equal(verdict.effectiveTimeoutSec, 1800);
	assert.equal(verdict.reason, "unset-default");
	assert.deepEqual(verdict.auditEvents, []);
	assert.equal(formatVerdictNote(verdict, cfg()), undefined, "未设 timeout 的普通注入不追加模型可见提示");
	assert.match(formatDefaultInjectNotice(cfg()), /默认注入 1800s/);
});

// 注：这是直接调 resolvePolicy 的防御性口径；真机链路宿主 validator 会先把数字字符串 "300" coerce 成 300（见 README）。
test("policy：timeout 0/-1/NaN/'300'/null ⇒ 视为非法并注入默认（坏值必红，绝不变无上限）", () => {
	for (const bad of [0, -1, Number.NaN, "300", null]) {
		const verdict = resolvePolicy({ command: "echo hi", timeout: bad, env: {}, config: cfg() });
		assert.equal(verdict.action, "inject", `bad=${String(bad)}`);
		assert.equal(verdict.effectiveTimeoutSec, 1800, `bad=${String(bad)}`);
		assert.equal(verdict.invalidInput, bad);
		assert.equal(verdict.auditEvents.length, 1);
		assert.equal(verdict.auditEvents[0].kind, "bash-timeout-invalid");
		assert.equal(verdict.auditEvents[0].source, "input");
		assert.match(formatVerdictNote(verdict, cfg()), /非法 timeout/);
	}
});

test("policy：显式 300 ≤ MAX ⇒ keep 原值、不改不提示、无审计（阴性对照）", () => {
	const verdict = resolvePolicy({ command: "npm test", timeout: 300, env: {}, config: cfg() });
	assert.equal(verdict.action, "keep");
	assert.equal(verdict.effectiveTimeoutSec, 300);
	assert.equal(verdict.requestedTimeoutSec, 300);
	assert.deepEqual(verdict.auditEvents, []);
	assert.equal(formatVerdictNote(verdict, cfg()), undefined);
});

test("policy：显式 999999 > MAX ⇒ cap 到 21600 且审计 bash-timeout-cap", () => {
	const verdict = resolvePolicy({ command: "sleep 30", timeout: 999999, env: {}, config: cfg() });
	assert.equal(verdict.action, "cap");
	assert.equal(verdict.effectiveTimeoutSec, 21600);
	assert.equal(verdict.requestedTimeoutSec, 999999);
	assert.equal(verdict.auditEvents.length, 1);
	assert.equal(verdict.auditEvents[0].kind, "bash-timeout-cap");
	assert.equal(verdict.auditEvents[0].requested, 999999);
	assert.equal(verdict.auditEvents[0].effective, 21600);
	assert.match(formatVerdictNote(verdict, cfg()), /超过硬上限 21600s/);
});

test("policy：#pi:long 前缀 ⇒ long 档 14400s + 审计 bash-timeout-long", () => {
	const verdict = resolvePolicy({
		command: "#pi:long\nnpm run build",
		timeout: undefined,
		env: {},
		config: cfg(),
	});
	assert.equal(verdict.action, "long");
	assert.equal(verdict.effectiveTimeoutSec, 14400);
	assert.equal(verdict.marker, "cli");
	assert.equal(verdict.auditEvents.length, 1);
	assert.equal(verdict.auditEvents[0].kind, "bash-timeout-long");
	assert.match(formatVerdictNote(verdict, cfg()), /#pi:long/);

	const sameLine = resolvePolicy({
		command: "  #pi:long npm run build",
		timeout: undefined,
		env: {},
		config: cfg(),
	});
	assert.equal(sameLine.action, "long");
});

test("policy：env PI_BASH_LONG=1 ⇒ long 档（marker=env）", () => {
	const verdict = resolvePolicy({
		command: "npm run build",
		timeout: undefined,
		env: { PI_BASH_LONG: "1" },
		config: cfg(),
	});
	assert.equal(verdict.action, "long");
	assert.equal(verdict.effectiveTimeoutSec, 14400);
	assert.equal(verdict.marker, "env");
	assert.match(formatVerdictNote(verdict, cfg()), /PI_BASH_LONG=1/);
});

test("policy：#pi:long 只在命令位置算，引号/注释/heredoc 里的不算（阴性对照）", () => {
	assert.equal(detectLongMarker("#pi:long\necho hi"), true);
	assert.equal(detectLongMarker("echo \"#pi:long\""), false);
	assert.equal(detectLongMarker("echo '#pi:long'"), false);
	assert.equal(detectLongMarker("echo hi #pi:long"), false);
	assert.equal(detectLongMarker("echo hi # #pi:long"), false);
	assert.equal(detectLongMarker("cat <<'EOF'\n#pi:long\nEOF"), false);
	assert.equal(detectLongMarker("cat <<EOF\n#pi:long\nEOF"), false);
	assert.equal(detectLongMarker("#pi:longish\necho hi"), false);
	assert.equal(detectLongMarker("# 普通注释\necho hi"), false);
	for (const command of ["echo \"#pi:long\"", "echo hi #pi:long", "cat <<EOF\n#pi:long\nEOF"]) {
		const verdict = resolvePolicy({ command, timeout: undefined, env: {}, config: cfg() });
		assert.equal(verdict.action, "inject", `不应被豁免：${command}`);
		assert.equal(verdict.marker, undefined);
	}
});

test("policy：显式 timeout 优先于哨兵，仍受 MAX 上限约束", () => {
	const keep = resolvePolicy({
		command: "#pi:long\nnpm run build",
		timeout: 300,
		env: {},
		config: cfg(),
	});
	assert.equal(keep.action, "keep");
	assert.equal(keep.effectiveTimeoutSec, 300);
	assert.equal(keep.marker, "cli");

	const cap = resolvePolicy({
		command: "#pi:long\nnpm run build",
		timeout: 999999,
		env: {},
		config: cfg(),
	});
	assert.equal(cap.action, "cap");
	assert.equal(cap.effectiveTimeoutSec, 21600);
	assert.equal(cap.auditEvents[0].kind, "bash-timeout-cap");
});

test("policy：PI_BASH_TIMEOUT_OFF=1 显式关闭默认注入（未设即无上限），显式仍 cap、哨兵仍 long（契约钉死）", () => {
	const off = cfg({ off: true });
	const unset = resolvePolicy({ command: "echo hi", timeout: undefined, env: {}, config: off });
	assert.equal(unset.action, "keep");
	assert.equal(unset.effectiveTimeoutSec, undefined);
	assert.equal(unset.reason, "off-explicit-exemption");
	assert.equal(formatVerdictNote(unset, off), undefined);

	const explicit = resolvePolicy({ command: "echo hi", timeout: 300, env: {}, config: off });
	assert.equal(explicit.action, "keep");
	assert.equal(explicit.effectiveTimeoutSec, 300);

	const capped = resolvePolicy({ command: "echo hi", timeout: 999999, env: {}, config: off });
	assert.equal(capped.action, "cap");
	assert.equal(capped.effectiveTimeoutSec, 21600);

	const long = resolvePolicy({ command: "#pi:long\necho hi", timeout: undefined, env: {}, config: off });
	assert.equal(long.action, "long");
	assert.equal(long.effectiveTimeoutSec, 14400);

	const invalidOff = resolvePolicy({ command: "echo hi", timeout: 0, env: {}, config: off });
	assert.equal(invalidOff.action, "keep");
	assert.equal(invalidOff.effectiveTimeoutSec, undefined);
	assert.equal(invalidOff.auditEvents[0].kind, "bash-timeout-invalid");
	assert.match(formatVerdictNote(invalidOff, off), /PI_BASH_TIMEOUT_OFF=1/);
});

test("policy：自定义档位生效（default/max/long）", () => {
	const custom = cfg({ defaultSec: 600, maxSec: 1200, longSec: 1000 });
	assert.equal(resolvePolicy({ command: "echo hi", timeout: undefined, env: {}, config: custom }).effectiveTimeoutSec, 600);
	assert.equal(resolvePolicy({ command: "echo hi", timeout: 2000, env: {}, config: custom }).effectiveTimeoutSec, 1200);
	assert.equal(
		resolvePolicy({ command: "#pi:long\necho hi", timeout: undefined, env: {}, config: custom }).effectiveTimeoutSec,
		1000,
	);
});

test("policy：超时提示文案包含恢复路径（不要盲目重跑 / 显式 timeout / #pi:long / auto_bg）", () => {
	const note = formatTimeoutNote({ effectiveTimeoutSec: 1800, config: cfg(), source: "tool" });
	assert.match(note, /1800s 上限终止/);
	assert.match(note, /不要盲目重跑/);
	assert.match(note, /#pi:long/);
	assert.match(note, /auto_bg/);
	assert.match(note, /21600s/);
});
