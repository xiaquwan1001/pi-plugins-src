// pi-pool-signal 门禁：取数通道（CLI 为主/文件兜底）、过期降级、本地 unknown fail-open、摘要渲染、工具注册面。
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	DEFAULT_CLI_TIMEOUT_MS,
	MAX_AGE_S,
	SCHEMA,
	STATES,
	collectSignal,
	formatSummary,
	parseSignal,
	payloadAgeSeconds,
	renderSignal,
	resolveBinPath,
	resolveContractFile,
	validateSignal,
} from "../src/signal.ts";
import registerExtension from "../extensions/pi-pool-signal.ts";

const NOW = 1797750477;

function payload(state, extra = {}) {
	return {
		schema: SCHEMA,
		ts: NOW,
		state,
		severity: state === "healthy" ? "info" : state === "quota_cooldown" ? "critical" : "warn",
		confidence: "authoritative",
		summary: `pool ${state}: fixture summary`,
		retry: {
			meaningful: state !== "quota_cooldown",
			after_s: state === "rpm_throttled" ? 12 : 0,
			until: state === "quota_cooldown" ? 1797782400 : null,
			until_in_s: state === "quota_cooldown" ? 31923 : null,
			reason: state === "quota_cooldown" ? "quota-reset" : state === "rpm_throttled" ? "rpm" : "none",
		},
		signal: {
			quota: {
				binding: "none",
				pool_pct: { "3h": 9.4, "12h": 43.0, "24h": 56.1 },
				exhausted_keys: [],
				cooling_keys: {},
				next_reset_in_s: 10322,
				rotation: { hot: ["k1"], reason: null },
			},
			rpm: { limit: 20, window_s: 60, saturated: state === "rpm_throttled", saturated_keys: [], available_keys: 6, last_shed: null },
			upstream: {
				groups: {},
				degraded_groups: state === "upstream_blocked" ? ["default"] : [],
				active_fallbacks: {},
				last_group_switch: null,
				inflight: 4,
			},
			noise: { window_s: 900, http: { "200": 104 }, events: {}, level: "normal" },
		},
		data_sources: { budget_age_s: 1.5, health_age_s: 1.3, sched_log_age_s: 0.2 },
		...extra,
	};
}

function tmp() {
	return mkdtempSync(join(tmpdir(), "pi-pool-signal-"));
}

function fakeCli(dir, body) {
	const file = join(dir, "pool-signal");
	writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
	chmodSync(file, 0o755);
	return file;
}

test("SCHEMA/STATES 是冻结契约面", () => {
	assert.equal(SCHEMA, "pool-signal/1");
	assert.deepEqual([...STATES], ["healthy", "flaky", "rpm_throttled", "quota_cooldown", "upstream_blocked", "unknown"]);
	assert.equal(MAX_AGE_S, 60);
});

test("路径解析：env 覆盖 > HOME 默认；支持 ~ 展开", () => {
	assert.equal(resolveBinPath({ HOME: "/h" }), "/h/bin/pool-signal");
	assert.equal(resolveBinPath({ HOME: "/h", PI_POOL_SIGNAL_BIN: "~/x/pool" }), "/h/x/pool");
	assert.equal(resolveContractFile({ HOME: "/h" }), "/h/.local/state/pool-signal/signal.json");
	assert.equal(resolveContractFile({ HOME: "/h", PI_POOL_SIGNAL_FILE: "/tmp/s.json" }), "/tmp/s.json");
});

test("解析与校验：坏 JSON / 错 schema / 未知 state / 缺 signal 都被拒", () => {
	assert.deepEqual(parseSignal("not json: private fixture"), { ok: false, error: "invalid JSON" });
	assert.equal(validateSignal({ ...payload("healthy"), schema: "pool-signal/2" }).ok, false);
	assert.equal(validateSignal({ ...payload("healthy"), state: "weird" }).ok, false);
	assert.equal(validateSignal({ ...payload("healthy"), signal: null }).ok, false);
	assert.equal(validateSignal({ ...payload("healthy"), ts: "x" }).ok, false);
	// unknown 允许 signal/retry 为 null（fail-open 口径）
	assert.equal(validateSignal({ ...payload("unknown"), signal: null, retry: null }).ok, true);
});

test("formatSummary：六态都是固定 k=v 行 + summary 一行，≤6 行，无 ANSI", () => {
	for (const state of STATES) {
		const text = formatSummary(payload(state));
		const lines = text.split("\n");
		assert.ok(lines.length <= 6, `${state}: ${lines.length} lines`);
		assert.match(lines[0], new RegExp(`^state=${state} severity=\\S+ confidence=\\S+$`));
		assert.match(
			lines[1],
			/^retry\.meaningful=(true|false) retry\.after_s=\d+ retry\.until=(null|\d+)( retry\.until_in_s=\d+)? retry\.reason=\S+$/,
		);
		assert.match(lines.at(-1), /^summary: /);
		assert.equal(/\x1b\[/.test(text), false);
	}
});

test("CLI 成功：source=cli，--group 透传，full 返回完整 JSON", async () => {
	const dir = tmp();
	try {
		const bin = fakeCli(
			dir,
			`const args = process.argv.slice(2);
if (args[0] !== "signal" || args[1] !== "--json") { console.error("bad args"); process.exit(2); }
const p = ${JSON.stringify(payload("rpm_throttled"))};
if (args.includes("--group")) {
  const g = args[args.indexOf("--group") + 1];
  p.signal.upstream.groups = { [g]: { ok: true, latency_ms: 430.2, error: null, age_s: 12.1 } };
}
process.stdout.write(JSON.stringify(p));`,
		);
		const r = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_BIN: bin, HOME: dir },
			now: NOW + 2,
			group: "default",
		});
		assert.equal(r.meta.source, "cli");
		assert.equal(r.meta.group, "default");
		assert.equal(r.meta.age_s, 2);
		assert.equal(r.payload.state, "rpm_throttled");
		assert.ok(r.payload.signal.upstream.groups["default"]);
		const full = renderSignal(r, "full");
		assert.deepEqual(JSON.parse(full), r.payload);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("CLI 非零 → 兜底契约文件；CLI 缺失 → 同样兜底", async () => {
	const dir = tmp();
	try {
		const file = join(dir, "pool-signal.json");
		writeFileSync(file, JSON.stringify(payload("flaky")));
		const badBin = fakeCli(dir, `console.error("boom"); process.exit(3);`);
		const r1 = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_BIN: badBin, PI_POOL_SIGNAL_FILE: file },
			now: NOW + 1,
		});
		assert.equal(r1.meta.source, "file");
		assert.equal(r1.payload.state, "flaky");
		const r2 = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_BIN: join(dir, "missing"), PI_POOL_SIGNAL_FILE: file },
			now: NOW + 1,
		});
		assert.equal(r2.meta.source, "file");
		assert.equal(r2.payload.state, "flaky");
		assert.equal(r2.meta.error, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("CLI 和直读文件同样移除顶层 keys，保留聚合计数和扩展字段", async (t) => {
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const data = payload("healthy", { data_sources: { keys: 2 }, extra: 7 });
	const raw = JSON.stringify({ ...data, keys: [{ name: "fixture", last_error: "per-key detail" }] });
	writeFileSync(join(dir, "signal.json"), raw);
	const bin = fakeCli(dir, 'process.stdout.write(process.env.SAMPLE);');
	const env = { HOME: dir, PATH: process.env.PATH, POOL_SIGNAL_STATE_DIR: dir, PI_POOL_SIGNAL_BIN: bin, SAMPLE: raw };
	const cli = await collectSignal({ env, now: NOW });
	assert.equal(cli.meta.source, "cli");
	assert.deepEqual(cli.payload, data);
	const file = await collectSignal({ env: { ...env, PI_POOL_SIGNAL_BIN: join(dir, "missing") }, now: NOW });
	assert.equal(file.meta.source, "file");
	assert.deepEqual(JSON.parse(renderSignal(file, "full")), data);
	assert.equal(resolveContractFile({ ...env, PI_POOL_SIGNAL_FILE: "/override" }), "/override");
});

test("CLI 有时间完成自身 1.5 s 回退，指定组时超时或坏输出不再读池级文件", async (t) => {
	assert.ok(DEFAULT_CLI_TIMEOUT_MS > 1500);
	const dir = tmp();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "signal.json");
	writeFileSync(file, JSON.stringify(payload("healthy")));
	for (const body of ['setTimeout(() => {}, 5000);', 'console.log("not json");']) {
		const env = { ...process.env, PI_POOL_SIGNAL_BIN: fakeCli(dir, body), PI_POOL_SIGNAL_FILE: file };
		const r = await collectSignal({ env, now: NOW, group: "default", timeoutMs: 250 });
		assert.equal(r.payload.state, "unknown");
		assert.equal(r.meta.source, "none");
		assert.equal(r.meta.group, "default");
	}
});

test("CLI 超时（timeoutMs=100）→ 本地 unknown/degraded，不抛", async () => {
	const dir = tmp();
	try {
		const bin = fakeCli(dir, `setTimeout(() => { process.stdout.write("{}"); }, 5000);`);
		const r = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_BIN: bin, PI_POOL_SIGNAL_FILE: join(dir, "nope.json") },
			now: NOW,
			timeoutMs: 100,
		});
		assert.equal(r.payload.state, "unknown");
		assert.equal(r.payload.confidence, "degraded");
		assert.equal(r.payload.retry.meaningful, true);
		assert.match(r.meta.error, /timeout|ETIMEDOUT/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("文件坏 JSON / 缺失 → 本地 unknown/degraded（不编造 quota/rpm）", async () => {
	const dir = tmp();
	try {
		const file = join(dir, "pool-signal.json");
		writeFileSync(file, "{bad");
		const r = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_FILE: file },
			preferFile: true,
			now: NOW,
		});
		assert.equal(r.payload.state, "unknown");
		assert.equal(r.payload.signal, null);
		assert.equal(r.meta.source, "file");
		const missing = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_FILE: join(dir, "nope.json") },
			preferFile: true,
			now: NOW,
		});
		assert.equal(missing.payload.state, "unknown");
		assert.equal(missing.payload.signal, null);
		assert.equal(missing.meta.source, "none");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("读数过期（>MAX_AGE_S）→ unknown/degraded + stale 元数据，保留 original_state", async () => {
	const dir = tmp();
	try {
		const file = join(dir, "pool-signal.json");
		writeFileSync(file, JSON.stringify(payload("healthy")));
		const r = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_FILE: file },
			preferFile: true,
			now: NOW + MAX_AGE_S + 5,
		});
		assert.equal(r.payload.state, "unknown");
		assert.equal(r.meta.stale, true);
		assert.equal(r.meta.original_state, "healthy");
		assert.ok(r.meta.age_s > MAX_AGE_S);
		assert.match(r.payload.summary, /signal stale/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("上游 ts 单位为毫秒（now*1000）→ unknown/degraded + stale，不当作 healthy/永不过期", async () => {
	const dir = tmp();
	try {
		const file = join(dir, "pool-signal.json");
		writeFileSync(file, JSON.stringify(payload("healthy", { ts: NOW * 1000 })));
		const r = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_FILE: file },
			preferFile: true,
			now: NOW,
		});
		assert.equal(r.payload.state, "unknown");
		assert.equal(r.payload.confidence, "degraded");
		assert.equal(r.meta.stale, true);
		assert.equal(r.meta.original_state, "healthy");
		assert.equal(r.meta.age_s, null);
		assert.equal(r.payload.retry.reason, "ts-unit");
		// 合成 unknown 的 ts 仍是秒级（≈now）
		assert.ok(Math.abs(r.payload.ts - NOW) <= 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("未来 ts 小幅超过容忍 → unknown/degraded，负 age 保留不被抹成 0", async () => {
	const dir = tmp();
	try {
		const file = join(dir, "pool-signal.json");
		writeFileSync(file, JSON.stringify(payload("quota_cooldown", { ts: NOW + 10 })));
		const r = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_FILE: file },
			preferFile: true,
			now: NOW,
		});
		assert.equal(r.payload.state, "unknown");
		assert.equal(r.payload.confidence, "degraded");
		assert.equal(r.meta.stale, true);
		assert.equal(r.meta.original_state, "quota_cooldown");
		assert.equal(r.meta.age_s, -10);
		assert.equal(r.payload.retry.reason, "future-ts");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("正常秒级 ts 仍 healthy 且 age_s 正确；容忍内小负 age 不静默当 0", async () => {
	const dir = tmp();
	try {
		const file = join(dir, "pool-signal.json");
		writeFileSync(file, JSON.stringify(payload("healthy")));
		const fresh = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_FILE: file },
			preferFile: true,
			now: NOW + 7,
		});
		assert.equal(fresh.payload.state, "healthy");
		assert.equal(fresh.meta.stale, false);
		assert.equal(fresh.meta.age_s, 7);
		assert.equal(payloadAgeSeconds(fresh.payload, NOW + 7), 7);

		const slightFuture = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_FILE: file },
			preferFile: true,
			now: NOW - 2,
		});
		assert.equal(slightFuture.payload.state, "healthy");
		assert.equal(slightFuture.meta.age_s, -2);
		assert.equal(payloadAgeSeconds(slightFuture.payload, NOW - 2), -2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("CLI exit 2（未知 group）→ unknown/degraded，不回退成池级文件答案", async () => {
	const dir = tmp();
	try {
		const file = join(dir, "pool-signal.json");
		writeFileSync(file, JSON.stringify(payload("healthy")));
		const bin = fakeCli(dir, `console.error("unknown group: private fixture"); process.exit(2);`);
		const r = await collectSignal({
			env: { ...process.env, PI_POOL_SIGNAL_BIN: bin, PI_POOL_SIGNAL_FILE: file },
			now: NOW,
			group: "nope",
		});
		assert.equal(r.payload.state, "unknown");
		assert.match(r.meta.error, /unknown group/);
		assert.doesNotMatch(JSON.stringify(r), /private fixture/);
		assert.equal(r.meta.source, "cli");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("扩展注册面：deferred + 只读 annotations + namespace；execute 走真实 CLI 并返回 details", async () => {
	const dir = tmp();
	const prevBin = process.env.PI_POOL_SIGNAL_BIN;
	try {
		const data = payload("quota_cooldown", { ts: Math.floor(Date.now() / 1000), keys: [{ name: "fixture" }] });
		const bin = fakeCli(dir, `process.stdout.write(${JSON.stringify(JSON.stringify(data))});`);
		process.env.PI_POOL_SIGNAL_BIN = bin;
		let tool;
		const pi = {
			registerTool(t) {
				tool = t;
			},
		};
		registerExtension(pi);
		assert.equal(tool.name, "pool_signal");
		assert.equal(tool.exposure, "deferred");
		assert.equal(tool.namespace.name, "pool");
		assert.equal(tool.annotations.readOnlyHint, true);
		assert.equal(tool.annotations.destructiveHint, false);
		assert.equal(tool.parameters.properties.detail.enum.includes("full"), true);
		assert.equal(tool.parameters.additionalProperties, false);

		const out = await tool.execute("id", { detail: "summary" });
		assert.match(out.content[0].text, /^state=quota_cooldown /);
		assert.match(out.content[0].text, /retry\.meaningful=false/);
		assert.equal(out.details.state, "quota_cooldown");
		assert.equal(out.details._meta.source, "cli");
		assert.ok(!Object.hasOwn(out.details, "keys"));

		const full = await tool.execute("id", { detail: "full" });
		assert.equal(JSON.parse(full.content[0].text).state, "quota_cooldown");
		assert.ok(!Object.hasOwn(JSON.parse(full.content[0].text), "keys"));
	} finally {
		if (prevBin === undefined) delete process.env.PI_POOL_SIGNAL_BIN;
		else process.env.PI_POOL_SIGNAL_BIN = prevBin;
		rmSync(dir, { recursive: true, force: true });
	}
});
