// `mergeBatch()` 自测（S1 批合并单点化）：同来源合并 + 同 key 只留最新 + 任一条 followUp ⇒ 整批 followUp。
//
// 两个消费方（`pi-mailbox/src/delivery.ts` 的 `planDelivery()`、`pi-auto/src/kit/wake.ts` 的
// `mergeWakes()`）各自的既有行为用例是**行为回归**；这里钉的是规则本身：边界（空 / 无 key / 同 key 同时刻 /
// followUp 混批 / 非来源原样）+ 一条字面快照 + 随机语料的性质对拍。
import assert from "node:assert/strict";
import test from "node:test";

import { mergeBatch } from "../index.mjs";

/** 合并抬头（kit 层来源标签 `【pi:batch】` + 人话里一遍条数）。 */
const header = (n) => `【pi:batch】同批 ${n} 条（同一轮到点的几条），按序处理：`;

/** 信箱口径的取字段（与 `planDelivery()` 喂给 `mergeBatch()` 的一致）。 */
const mailboxOpts = {
	isSource: (it) => it.message.from === "pi-auto",
	keyOf: (it) => it.message.dedupeKey,
	tsOf: (it) => it.message.ts,
	orderOf: (it) => it.file,
	textOf: (it) => it.message.text,
	deliverAsOf: (it) => it.message.deliverAs,
};

/** 造一条信箱条目（`file` 是文件名，毫秒前缀 ⇒ 字典序=时间序，与 pi-auto 落盘口径一致）。 */
function item(file, message) {
	return { file, message };
}

test("空批：三个空结果，不抛", () => {
	assert.deepEqual(mergeBatch([]), { batch: [], merged: null, singles: [], dropped: [] });
	assert.deepEqual(mergeBatch(undefined), { batch: [], merged: null, singles: [], dropped: [] }, "非数组按空批处理");
});

test("单条来源不合并：留在 singles 里原样单发，merged 为 null", () => {
	const only = item("100-pi-auto.json", { from: "pi-auto", ts: "2026-12-07T00:00:01.000Z", text: "到点看读数" });
	const r = mergeBatch([only], mailboxOpts);
	assert.equal(r.merged, null);
	assert.deepEqual(r.batch, [only]);
	assert.deepEqual(r.singles, [only]);
	assert.deepEqual(r.dropped, []);
});

test("非来源条目原样保留：不被合并、也不参与去重（哪怕带了同 key）", () => {
	const wx1 = item("100-wechat.json", { from: "wechat:x", dedupeKey: "k1", text: "微信 1" });
	const wx2 = item("200-wechat.json", { from: "wechat:x", dedupeKey: "k1", text: "微信 2" });
	const a = item("300-pi-auto.json", { from: "pi-auto", text: "auto A" });
	const b = item("400-pi-auto.json", { from: "pi-auto", text: "auto B" });
	const r = mergeBatch([wx1, a, wx2, b], mailboxOpts);
	assert.equal(r.dropped.length, 0, "非来源件互不同 key、也不与来源件比 key");
	assert.deepEqual(r.singles, [wx1, wx2], "两条微信件顺序不变、逐条单发");
	assert.deepEqual(r.batch, [a, b]);
	assert.equal(r.merged.count, 2);
});

test("无 dedupeKey 的同来源多条：全部保留并合并（key 空 = 不去重）", () => {
	const a = item("100-pi-auto.json", { from: "pi-auto", text: "A", ts: "2026-12-07T00:00:01.000Z" });
	const b = item("200-pi-auto.json", { from: "pi-auto", text: "B", ts: "2026-12-07T00:00:02.000Z" });
	const r = mergeBatch([a, b], mailboxOpts);
	assert.deepEqual(r.batch, [a, b]);
	assert.deepEqual(r.dropped, []);
	assert.equal(r.merged.text, `${header(2)}\n1) A\n2) B`);
});

test("同 key 只留最新：ts 大者胜，落选者带 dedupe:<key> 进 dropped", () => {
	const older = item("100-pi-auto.json", { from: "pi-auto", dedupeKey: "k1", ts: "2026-12-07T00:00:01.000Z", text: "旧" });
	const newer = item("200-pi-auto.json", { from: "pi-auto", dedupeKey: "k1", ts: "2026-12-07T00:00:02.000Z", text: "新" });
	const r = mergeBatch([older, newer], mailboxOpts);
	assert.deepEqual(r.batch, [newer], "同 key 只剩最新一条");
	assert.deepEqual(r.singles, [newer], "只剩一条 ⇒ 不合并，原样单发");
	assert.equal(r.merged, null);
	assert.deepEqual(r.dropped, [{ item: older, reason: "dedupe:k1" }]);

	// 顺序反过来：结论不变（不是「留最后一条」，是「留 ts 最大的」）
	const reversed = mergeBatch([newer, older], mailboxOpts);
	assert.deepEqual(reversed.batch, [newer]);
	assert.deepEqual(reversed.dropped, [{ item: older, reason: "dedupe:k1" }]);
});

test("同 key 且 ts 相同：退回 orderOf（信箱=文件名，毫秒前缀 ⇒ 字典序即时间序）", () => {
	const ts = "2026-12-07T00:00:00.000Z";
	const first = item("1759682400000-pi-auto.json", { from: "pi-auto", dedupeKey: "k1", ts, text: "先写" });
	const second = item("1759682500000-pi-auto.json", { from: "pi-auto", dedupeKey: "k1", ts, text: "后写" });
	const r = mergeBatch([first, second], mailboxOpts);
	assert.deepEqual(r.batch, [second], "ts 相同比文件名，大的（后写的）留");
	assert.deepEqual(r.dropped, [{ item: first, reason: "dedupe:k1" }]);

	// 两个字段都相同（老写方 ts 缺省 / 同一毫秒同一文件名前缀）⇒ 先到者留（现状口径：不替换）
	const sameFile = item("1759682400000-pi-auto.json", { from: "pi-auto", dedupeKey: "k1", text: "同样的落点" });
	const r2 = mergeBatch([first, sameFile], mailboxOpts);
	assert.deepEqual(r2.batch, [first], "既不看 ts 也分不出文件名时，保留先到的那条");
	assert.deepEqual(r2.dropped, [{ item: sameFile, reason: "dedupe:k1" }]);
});

test("followUp 混批：任一条 followUp ⇒ 整批 followUp；全 steer 才 steer（与顺序无关）", () => {
	const handoff = item("100-pi-auto.json", { from: "pi-auto", ts: "2026-12-07T00:00:01.000Z", text: "交接", deliverAs: "followUp" });
	const timer = item("200-pi-auto.json", { from: "pi-auto", ts: "2026-12-07T00:00:02.000Z", text: "计时器" });
	const idle = item("300-pi-auto.json", { from: "pi-auto", ts: "2026-12-07T00:00:03.000Z", text: "空闲" });
	assert.equal(mergeBatch([handoff, timer], mailboxOpts).merged.deliverAs, "followUp");
	assert.equal(mergeBatch([timer, handoff], mailboxOpts).merged.deliverAs, "followUp", "顺序不能改变结论");
	assert.equal(mergeBatch([timer, idle], mailboxOpts).merged.deliverAs, "steer", "全 steer 才 steer");
	assert.equal(mergeBatch([timer, idle, handoff], mailboxOpts).merged.deliverAs, "followUp", "晚到的一条也算");
});

test("字面快照：去重后的合并正文 / 附件口径的 files 顺序 / singles 顺序", () => {
	const a = item("100-pi-auto.json", { from: "pi-auto", dedupeKey: "k1", ts: "2026-12-07T00:00:01.000Z", text: " 计时器 A " });
	const b = item("200-pi-auto.json", { from: "pi-auto", dedupeKey: "k1", ts: "2026-12-07T00:00:02.000Z", text: "计时器 B" });
	const c = item("300-pi-auto.json", { from: "pi-auto", dedupeKey: "k2", ts: "2026-12-07T00:00:03.000Z", text: "交接", deliverAs: "followUp" });
	const wx = item("400-wechat.json", { from: "wechat:x", dedupeKey: "k1", text: "微信" });
	assert.deepEqual(mergeBatch([a, b, wx, c], mailboxOpts), {
		batch: [b, c],
		merged: {
			text: `${header(2)}\n1) 计时器 B\n2) 交接`,
			deliverAs: "followUp",
			items: [b, c],
			count: 2,
		},
		singles: [wx],
		dropped: [{ item: a, reason: "dedupe:k1" }],
	});
});

test("pi-auto 口径（wake 队列）：无 ts / 无 from 时按 orderOf=下标，后进队的赢", () => {
	const opts = { isSource: () => true, keyOf: (m) => m.dedupeKey, textOf: (m) => m.text, deliverAsOf: (m) => m.deliverAs };
	const kk = { text: "同 key 旧", dedupeKey: "timer:/p" };
	const kkNew = { text: "同 key 新", dedupeKey: "timer:/p" };
	const r = mergeBatch([kk, kkNew], opts);
	assert.deepEqual(r.batch, [kkNew]);
	assert.deepEqual(r.dropped, [{ item: kk, reason: "dedupe:timer:/p" }]);
	// 队列里 dedupeKey 已唯一（`createWaker()` 用 Map 就地替换）⇒ 此处的去重是幂等的
	const unique = mergeBatch([{ text: "A", dedupeKey: "k1" }, { text: "B", dedupeKey: "k2" }, { text: "C" }], opts);
	assert.deepEqual(unique.batch.map((m) => m.text), ["A", "B", "C"]);
	assert.deepEqual(unique.dropped, []);
	assert.equal(unique.merged.count, 3);
});

// ---------------------------------------------------------------- 随机语料对拍
// 固定种子的 LCG（不用 Math.random：失败必须可复现）。生成器只产出「合法的信箱输入」——
// 来源只有 pi-auto / wechat:x 两种，key 有无各半，ts 有重复、有缺省，deliverAs 三种（含写错的值）。
function lcg(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x1_0000_0000;
	};
}

const SOURCES = ["pi-auto", "pi-auto", "pi-auto", "wechat:x"];
const KEYS = [undefined, null, "", "k1", "k2", "k3"];
const TXT = ["甲", "乙", "丙", "丁"];
const DELIVER = [undefined, undefined, "steer", "followUp", "follow-up", "写错了"];
const TSS = ["2026-12-07T00:00:01.000Z", "2026-12-07T00:00:02.000Z", "2026-12-07T00:00:02.000Z", undefined, "not-a-date"];

function randomItems(rand, size) {
	const items = [];
	for (let i = 0; i < size; i += 1) {
		const pick = (arr) => arr[Math.floor(rand() * arr.length)];
		items.push(
			item(`${1_759_682_400_000 + Math.floor(rand() * 5)}-${i}.json`, {
				from: pick(SOURCES),
				dedupeKey: pick(KEYS),
				ts: pick(TSS),
				text: pick(TXT),
				deliverAs: pick(DELIVER),
				attachments: rand() < 0.3 ? [{ path: `/tmp/a${i}.png` }] : undefined,
			}),
		);
	}
	return items;
}

/** 现状口径下的「谁更新」：先比 ts（都能解析时），否则比文件名；完全相同 ⇒ 不替换（先到者留）。 */
function strictlyNewer(x, y) {
	const tx = Date.parse(String(x.message.ts ?? ""));
	const ty = Date.parse(String(y.message.ts ?? ""));
	if (Number.isFinite(tx) && Number.isFinite(ty) && tx !== ty) return tx > ty;
	return x.file > y.file;
}

test("随机语料（200 批 × 0–8 条）：性质对拍 —— 每个 key 恰留一条、每个落选者都有更强的新件、顺序是子序列", () => {
	const rand = lcg(20261209);
	for (let round = 0; round < 200; round += 1) {
		const items = randomItems(rand, Math.floor(rand() * 9));
		const r = mergeBatch(items, mailboxOpts);
		const label = `第 ${round} 批：${JSON.stringify(items.map((it) => it.message.from))}`;

		// 1) 每个 key 的存活者恰一条；drop 数 = 带 key 的来源件数 − 不同 key 数
		const keyed = items.filter((it) => it.message.from === "pi-auto" && String(it.message.dedupeKey ?? ""));
		const keys = new Set(keyed.map((it) => it.message.dedupeKey));
		assert.equal(r.dropped.length, keyed.length - keys.size, `${label}：落选者数量`);
		assert.equal(r.batch.length, items.filter((it) => it.message.from === "pi-auto").length - r.dropped.length, `${label}：批大小`);

		// 2) 每个落选者都能被一个「同 key 且严格更新」的存活者解释（这就是「只留最新」的定义）
		for (const drop of r.dropped) {
			assert.equal(drop.item.message.from, "pi-auto", `${label}：只有来源件会被扣`);
			assert.equal(drop.reason, `dedupe:${drop.item.message.dedupeKey}`, `${label}：理由带原 key`);
			const winner = r.batch.find((it) => it.message.dedupeKey === drop.item.message.dedupeKey);
			assert.ok(winner, `${label}：同 key 必须有存活者`);
			assert.ok(strictlyNewer(winner, drop.item), `${label}：存活者必须严格更新`);
		}

		// 3) batch / singles 都是入参的子序列（只删条目、不改顺序），且合起来 = 入参 − dropped
		const isSubsequence = (subset) => {
			let at = 0;
			for (const it of subset) {
				at = items.indexOf(it, at);
				if (at < 0) return false;
				at += 1;
			}
			return true;
		};
		assert.ok(isSubsequence(r.batch), `${label}：batch 保持入参顺序`);
		assert.ok(isSubsequence(r.singles), `${label}：singles 保持入参顺序`);
		// 合并时 batch 的件不再出现在 singles 里；不合并时 batch 就是 singles 的一部分（原样单发）
		assert.equal(r.singles.length + r.dropped.length + (r.merged ? r.batch.length : 0), items.length, `${label}：条目一分不漏`);

		// 4) 合并正文 / 整批时机 / 条目列表
		if (r.merged) {
			const lines = r.batch.map((it, i) => `${i + 1}) ${String(it.message.text ?? "").trim()}`).join("\n");
			assert.equal(r.merged.text, `${header(r.batch.length)}\n${lines}`);
			assert.equal(r.merged.count, r.batch.length);
			assert.deepEqual(r.merged.items, r.batch);
			assert.equal(r.merged.deliverAs, r.batch.some((it) => it.message.deliverAs === "followUp") ? "followUp" : "steer");
			assert.ok(!r.singles.some((it) => it.message.from === "pi-auto"), `${label}：合并后不再有来源件单发`);
		} else {
			assert.ok(r.batch.length < 2, `${label}：不合并 iff 批里不足两条`);
			assert.deepEqual(r.singles.filter((it) => it.message.from === "pi-auto"), r.batch, `${label}：单条来源件原样单发`);
		}
	}
});

test("纯函数：不改入参、不读 env、同一输入两次同结论", () => {
	const items = [
		item("100-pi-auto.json", { from: "pi-auto", dedupeKey: "k1", ts: "2026-12-07T00:00:01.000Z", text: "A", deliverAs: "followUp" }),
		item("200-pi-auto.json", { from: "pi-auto", dedupeKey: "k2", ts: "2026-12-07T00:00:02.000Z", text: "B" }),
		item("300-wechat.json", { from: "wechat:x", text: "W" }),
	];
	const before = JSON.stringify(items);
	const first = mergeBatch(items, mailboxOpts);
	const second = mergeBatch(items, mailboxOpts);
	assert.equal(JSON.stringify(items), before, "入参一个字节都不许改");
	assert.deepEqual(first.batch, second.batch);
	assert.equal(first.merged.text, second.merged.text);

	// 不读 env：`PI_MAILBOX_DELIVER=followUp` 是**读方**的口径（`deliverAsOf` 里解析），函数自己不看 env。
	const wake = [{ text: "A", dedupeKey: "k1" }, { text: "B" }];
	assert.deepEqual(mergeBatch(wake, { isSource: () => true }).merged.deliverAs, "steer");
	process.env.PI_MAILBOX_DELIVER = "followUp";
	try {
		assert.equal(mergeBatch(wake, { isSource: () => true }).merged.deliverAs, "steer", "env 不参与批级时机");
		// 默认 source = "pi-auto"，默认 fromOf 读 item.from：这两条没有 from ⇒ 一条都不算来源件
		assert.deepEqual(mergeBatch(wake).batch, []);
		assert.deepEqual(mergeBatch(wake).singles, wake, "非来源件一律原样逐条");
	} finally {
		delete process.env.PI_MAILBOX_DELIVER;
	}
});

test("合并抬头预算：≤45 字符（注入固定开销，别再写成一句解释）", () => {
	const merged = mergeBatch(
		[item("100-a.json", { text: "A", from: "pi-auto" }), item("200-b.json", { text: "B", from: "pi-auto" })],
		mailboxOpts,
	).merged;
	assert.ok(merged, "两条同来源必须合并");
	const head = merged.text.split("\n")[0];
	assert.ok(head.length <= 45, `抬头现 ${head.length} 字符：${head}`);
	assert.match(head, /^【pi:batch】同批 2 条/);
});
