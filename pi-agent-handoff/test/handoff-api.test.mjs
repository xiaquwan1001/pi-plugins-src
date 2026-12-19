// `handoff-api` 是别的包（pi-auto）判断「能不能交棒 / 这份 brief 收不收」的唯一入口。
//
// 钉的是三件事：
//   1. 结构性的门（child / not-tui）与时间窗（debounce / same-session）**分开报**，前者不带 retryAt；
//   2. `reason` 词表与 `audit.log` 的 `refuse.reason` 同名（跨包读审计不用翻译）；
//   3. brief 的门（no-brief / too-short / too-large）先于能力判定报出来，调用方不用撞两次。
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import { MAX_BRIEF_BYTES } from "../src/brief.ts";
import { capability, submit } from "../src/handoff-api.ts";

const BRIEF =
	"Hand the release notes to a fresh session: read /home/me/pi-agent-handoff/CHANGELOG.md, add the 0.2.0 section, " +
	"then verify with `npm run validate` and report the exit code.";

const facts = (over = {}) => ({
	mode: "tui",
	child: false,
	sessionId: "sess-1",
	cwd: "/tmp/proj",
	now: 1_000_000,
	minBriefChars: 40,
	lastHandoffAt: 0,
	...over,
});

test("能力：TUI 会话可用，并报出 brief 上下限与去抖余量", () => {
	const cap = capability(facts());
	assert.equal(cap.available, true);
	assert.equal(cap.mode, "tui");
	assert.equal(cap.maxBriefBytes, MAX_BRIEF_BYTES);
	assert.equal(cap.minBriefChars, 40);
	assert.equal(cap.debounceRemainingMs, 0);
});

test("能力：非 TUI 是结构性不可用（无 retryAt，重试无用）", () => {
	for (const mode of ["rpc", "print", "json"]) {
		const cap = capability(facts({ mode }));
		assert.equal(cap.available, false);
		assert.equal(cap.reason, "not-tui");
		assert.match(cap.message, new RegExp(`mode=${mode}`));
		assert.equal(cap.retryAt, undefined, "换模式才解决，不是等一会儿");
	}
});

test("能力：子进程优先于模式判定（子 agent 不许换父会话）", () => {
	const cap = capability(facts({ child: true, mode: "rpc" }));
	assert.equal(cap.reason, "child-process");
});

test("能力：去抖窗内不可用，给出 retryAt；过窗后可用（边界值）", () => {
	const last = 990_000;
	const blocked = capability(facts({ lastHandoffAt: last, now: last + 14_999 }));
	assert.equal(blocked.reason, "debounce");
	assert.equal(blocked.retryAt, last + 15_000);
	const open = capability(facts({ lastHandoffAt: last, now: last + 15_000 }));
	assert.equal(open.available, true, "满 15 s 就放行（>= 窗口）");
});

test("能力：同会话窗命中报 same-session（带 retryAt 提示，语义仍是「别等」）", () => {
	const cap = capability(facts({ sameSessionAt: 500_000 }));
	assert.equal(cap.reason, "same-session");
	assert.equal(cap.retryAt, 500_000 + 30 * 60_000);
});

test("submit：brief 三门先于能力判定（rpc 会话里坏 brief 也先报 brief）", () => {
	const rpc = facts({ mode: "rpc" });
	assert.equal(submit(rpc, { brief: "   " }).reason, "no-brief");
	assert.equal(submit(rpc, { brief: "too short" }).reason, "brief-too-short");
	const huge = "x".repeat(MAX_BRIEF_BYTES + 1);
	assert.equal(submit(rpc, { brief: huge }).reason, "brief-too-large");
	// brief 合法时才轮到 not-tui
	assert.equal(submit(rpc, { brief: BRIEF }).reason, "not-tui");
});

test("submit：`used-this-run` 只在 tool 路径传，命令/自动派发不受影响", () => {
	assert.equal(submit(facts({ usedThisRun: true }), { brief: BRIEF }).reason, "used-this-run");
	const ok = submit(facts(), { brief: BRIEF });
	assert.equal(ok.ok, true);
	assert.equal(ok.briefBytes, Buffer.byteLength(BRIEF, "utf8"));
});

test("reason 词表与 audit.log 的 refuse.reason 同名（跨包读审计不翻译）", () => {
	// 这里列的是本层会产出的全集；换手阶段的 switch-cancelled/timeout/error 不属于本层。
	const ours = new Set([
		submit(facts({ child: true }), { brief: BRIEF }).reason,
		submit(facts({ mode: "rpc" }), { brief: BRIEF }).reason,
		submit(facts(), { brief: "" }).reason,
		submit(facts(), { brief: "short" }).reason,
		submit(facts(), { brief: "x".repeat(MAX_BRIEF_BYTES + 1) }).reason,
		submit(facts({ lastHandoffAt: 999_990 }), { brief: BRIEF }).reason,
		submit(facts({ sameSessionAt: 900_000 }), { brief: BRIEF }).reason,
		submit(facts({ usedThisRun: true }), { brief: BRIEF }).reason,
	]);
	assert.deepEqual(
		[...ours].sort(),
		["brief-too-large", "brief-too-short", "child-process", "debounce", "no-brief", "not-tui", "same-session", "used-this-run"],
	);
});

test("漂移闸：入口 + parts 仍写同一批 reason 字面量（两边词表不许分叉）", () => {
	// P1 阶段入口还没改调 API（只加不改）。这条文本对拍保证：将来任何一侧改了词表，
	// 另一侧不会静默漂移 —— 等 P2 把入口改成调 `submit()` 之后，这条用例自然失效再删。
	// 入口已拆 parts（extensions/parts/*.ts），命令面在 parts/commands.ts：读取面 = 入口 + parts 拼接。
	const partsDir = new URL("../extensions/parts/", import.meta.url);
	const parts = readdirSync(partsDir)
		.filter((name) => name.endsWith(".ts"))
		.sort()
		.map((name) => readFileSync(new URL(name, partsDir), "utf8"));
	const source = [readFileSync(new URL("../extensions/pi-agent-handoff.ts", import.meta.url), "utf8"), ...parts].join("\n");
	for (const reason of ["no-brief", "brief-too-short", "brief-too-large", "debounce", "same-session", "not-tui"]) {
		assert.match(source, new RegExp(`"${reason}"`), `入口/parts 缺少 reason=${reason}（词表已分叉）`);
	}
});
