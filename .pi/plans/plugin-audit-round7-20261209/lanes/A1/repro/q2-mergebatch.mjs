// A1 / Q2 复跑：kit.mergeBatch 的 5 个语义边界（同源键 / dedupe 只留最新 / followUp 污染 / 单条 / 混合源）。
// 用法（任意目录）：node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q2-mergebatch.mjs
// 相对本文件解析（不写死家目录/checkout 位置）。
import { mergeBatch } from "../../../../../../pi-plugin-kit/index.mjs";

const show = (label, r) => {
	console.log(`\n### ${label}`);
	console.log("  batch:", (r.batch ?? []).map((x) => x.id ?? x.file));
	console.log("  singles:", r.singles.map((x) => x.id ?? x.file));
	console.log("  dropped:", r.dropped.map((d) => [d.item.id ?? d.item.file, d.reason]));
	console.log("  merged:", r.merged && { count: r.merged.count, deliverAs: r.merged.deliverAs });
};
// 与 pi-mailbox/src/delivery.ts:109-116 同一套字段口径
const inbox = (file, message) => ({ file, message });
const opts = {
	isSource: (it) => it.message.from === "pi-auto",
	keyOf: (it) => it.message.dedupeKey,
	tsOf: (it) => it.message.ts,
	textOf: (it) => it.message.text,
	orderOf: (it) => it.file,
	deliverAsOf: (it) => it.message.deliverAs,
};

// B1：同 dedupeKey、ts 可比 ⇒ 只留最新；落选件的 expiresAt/attachments 不进任何结果（只有 file+reason）
show(
	"B1 同 key 只留最新（落选件的 attachments/expiresAt 丢失）",
	mergeBatch(
		[
			inbox("100.json", { from: "pi-auto", dedupeKey: "timer:/w", ts: "2026-12-09T10:00:00Z", text: "旧", expiresAt: "2026-12-09T09:00:00Z", attachments: [{ path: "/tmp/a.png" }] }),
			inbox("200.json", { from: "pi-auto", dedupeKey: "timer:/w", ts: "2026-12-09T11:00:00Z", text: "新", expiresAt: "2026-12-20T09:00:00Z" }),
		],
		opts,
	),
);

// B2：ts 缺失/解析不出 ⇒ 退回 orderOf（mailbox 传文件名，字符串比较）
show(
	"B2 无 ts ⇒ orderOf 字符串比较（2.json 胜过 10.json）",
	mergeBatch(
		[
			inbox("2.json", { from: "pi-auto", dedupeKey: "k", text: "先写" }),
			inbox("10.json", { from: "pi-auto", dedupeKey: "k", text: "后写" }),
		],
		opts,
	),
);

// B3：批里一条 followUp ⇒ 整批 followUp（只影响 merged 的 deliverAs）
show(
	"B3 followUp 污染整批",
	mergeBatch(
		[
			inbox("1.json", { from: "pi-auto", text: "timer", deliverAs: "steer" }),
			inbox("2.json", { from: "pi-auto", text: "handoff", deliverAs: "followUp" }),
			inbox("3.json", { from: "pi-auto", text: "bg", deliverAs: "steer" }),
		],
		opts,
	),
);

// B4：混合来源 ⇒ 非 pi-auto 逐条、顺序不变；pi-auto 进 merged
show(
	"B4 混合来源（singles 保持入参相对顺序）",
	mergeBatch(
		[
			inbox("1.json", { from: "wechat", text: "W1" }),
			inbox("2.json", { from: "pi-auto", text: "A1", dedupeKey: "x" }),
			inbox("3.json", { from: "wechat", text: "W2" }),
			inbox("4.json", { from: "pi-auto", text: "A2", dedupeKey: "x" }),
		],
		opts,
	),
);

// B5：同一个对象引用出现两次（当前调用方不可触发）⇒ merged 里出现两次，同时进 dropped
const dup = inbox("5.json", { from: "pi-auto", dedupeKey: "y", text: "DUP" });
show(
	"B5 同一对象引用出现两次（计数虚高）",
	mergeBatch([dup, dup, inbox("6.json", { from: "pi-auto", text: "OTHER" })], opts),
);
