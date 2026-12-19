/**
 * 同批唤醒的合并抬头（`pi-mailbox` 的 `planDelivery()` 与 pi-auto 的 `mergeWakes()` 历史上是同一条文案）。
 * 抬头自己带来源标签 `【pi:batch】`（合并是 kit 层的事，不属于某个插件的语义），条数写在人话里。
 * @param {number} count
 * @returns {string}
 */
function mergeBatchHeader(count) {
	return `【pi:batch】同批 ${count} 条（同一轮到点的几条），按序处理：`;
}

/**
 * 同批合并 / 同 key 去重 / 批级投递时机 —— 纯函数（不改入参、不碰盘、不读 env、零宿主依赖）。
 *
 * 规则（两条消费方的现状口径，S1 单点化；语义以现状为准，不新增能力）：
 *   1. **同来源**：只有 `isSource(item)` 为真的条目参与合并与去重；其余条目原样逐条（`singles`）。
 *   2. **同 key 只留最新**：来源条目且 `keyOf(item)` 非空时，同 key 多条目只留一条 ——
 *      先比 `tsOf()` 解析出的时刻（大的更新），**相等或解析不出**时比 `orderOf()`（大的更新；
 *      mailbox 传文件名（毫秒前缀 ⇒ 字典序=时间序），pi-auto 传队列下标）。落选者进 `dropped`，
 *      带 `dedupe:<key>` 理由（与 mailbox 的 `logs/dropped.log` 口径一字不差）。
 *   3. **整批时机取保守口径**：批里只要有一条 `deliverAsOf(item) === "followUp"`，整批 `followUp`；
 *      全 `steer` 才 `steer`。按「最后一条」定会把 pi-auto `handoff` 的「等本轮收尾」抬成「插进当前轮」。
 *   4. **至少两条才合并**：批里只剩一条时不包装（原文直投），`merged` 为 `null`。
 *
 * 返回的 `batch` / `singles` 都保持入参里的相对顺序（去重只删条目、不改顺序）。
 *
 * @template T
 * @param {T[]} items
 * @param {{
 *   source?: string,
 *   fromOf?: (item: T) => string | null | undefined,
 *   isSource?: (item: T) => boolean,
 *   keyOf?: (item: T) => string | null | undefined,
 *   tsOf?: (item: T) => string | null | undefined,
 *   textOf?: (item: T) => string | null | undefined,
 *   deliverAsOf?: (item: T) => string | null | undefined,
 *   orderOf?: (item: T, index: number) => number | string,
 * }} [opts] `source` 默认 `"pi-auto"`（配合默认 `fromOf` = `item.from`）；给了 `isSource` 就用它
 * @returns {{
 *   batch: T[],
 *   merged: { text: string, deliverAs: "steer" | "followUp", items: T[], count: number } | null,
 *   singles: T[],
 *   dropped: { item: T, reason: string }[],
 * }}
 */
export function mergeBatch(items, opts = {}) {
	const list = Array.isArray(items) ? items : [];
	const source = typeof opts.source === "string" && opts.source ? opts.source : "pi-auto";
	const fromOf = opts.fromOf ?? ((item) => item?.from);
	const isSource = opts.isSource ?? ((item) => fromOf(item) === source);
	const keyOf = opts.keyOf ?? ((item) => item?.dedupeKey);
	const tsOf = opts.tsOf ?? ((item) => item?.ts);
	const textOf = opts.textOf ?? ((item) => item?.text);
	const deliverAsOf = opts.deliverAsOf ?? ((item) => item?.deliverAs);
	const orderOf = opts.orderOf ?? ((_item, index) => index);
	const indexOf = new Map();
	list.forEach((item, index) => {
		if (!indexOf.has(item)) indexOf.set(item, index);
	});
	const keyOfItem = (item) => String(keyOf(item) ?? "");
	const isNewer = (x, y) => {
		const tx = Date.parse(String(tsOf(x) ?? ""));
		const ty = Date.parse(String(tsOf(y) ?? ""));
		if (Number.isFinite(tx) && Number.isFinite(ty) && tx !== ty) return tx > ty;
		return orderOf(x, indexOf.get(x) ?? 0) > orderOf(y, indexOf.get(y) ?? 0);
	};

	const newest = new Map();
	const dropped = [];
	for (const item of list) {
		if (!isSource(item)) continue;
		const key = keyOfItem(item);
		if (!key) continue;
		const prev = newest.get(key);
		if (!prev) {
			newest.set(key, item);
			continue;
		}
		if (isNewer(item, prev)) {
			newest.set(key, item);
			dropped.push({ item: prev, reason: `dedupe:${key}` });
		} else {
			dropped.push({ item, reason: `dedupe:${key}` });
		}
	}

	const survivors = new Set(newest.values());
	const kept = list.filter((item) => !isSource(item) || !keyOfItem(item) || survivors.has(item));
	const batch = kept.filter(isSource);
	const merged =
		batch.length >= 2
			? {
					text: `${mergeBatchHeader(batch.length)}\n${batch
						.map((item, i) => `${i + 1}) ${String(textOf(item) ?? "").trim()}`)
						.join("\n")}`,
					deliverAs: batch.some((item) => deliverAsOf(item) === "followUp") ? "followUp" : "steer",
					items: batch,
					count: batch.length,
			  }
			: null;
	const mergedItems = new Set(batch);
	return {
		batch,
		merged,
		singles: merged ? kept.filter((item) => !mergedItems.has(item)) : kept,
		dropped,
	};
}

/* ─────────────────────────── 消息来源标签（notify tag） ─────────────────────────── */

/**
 * 插件注入消息（唤醒/提醒/投递/交接 kickoff）的统一来源标签，用来**机械区分**：
 *   1) 用户自己敲的话（**没有**标签）；
 *   2) 哪个插件/子系统、因哪件事注入的话（`source` + `kind`）。
 *
 * 语法（冻结，机检正则 `NOTIFY_TAG_RE`）：
 *
 *     【pi:<source>】<正文>          只有来源
 *     【pi:<source>:<kind>】<正文>   来源 + 事件类别
 *
 * - `source`/`kind` 一律 **小写 ASCII** `[a-z0-9][a-z0-9-]*`，冒号分隔、位置固定、必须在文本开头；
 * - 标签后面是否带空格自由（人读时建议一个空格），解析只看标签本身；
 * - `kind:"in"` 是约定：**带标签但内容是人的话**（微信/其他通道转进来的用户输入），
 *   这样 `source !== undefined && kind !== "in"` 才是「插件自己产生的话」。
 *
 * 为什么用这套而不是 `pi.sendMessage` 的 custom message：唤醒类消息必须以 user message 投递
 * （要起一轮、要进上下文），跨进程通道（mailbox/微信/hub）又只搬字符串，所以标签只能写在文本里。
 */
export const NOTIFY_TAG_RE = /^【pi:([a-z0-9][a-z0-9-]*)(?::([a-z0-9][a-z0-9-]*))?】/;

const TAG_PART_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * 造一个来源标签。参数不合法直接抛（这是编程错误，不是 IO 失败，不该被静默吞掉）。
 *
 * @param {string} source 插件/子系统名（不带 `pi-` 前缀）：`auto` / `mailbox` / `handoff` / `wechat` / `hub`
 * @param {string} [kind] 事件类别：`idle` / `timer` / `bg` / `handoff` / `boot` / `nightly` / `in` …
 * @returns {string} `【pi:auto:timer】`
 */
export function notifyTag(source, kind) {
	const s = String(source ?? "").trim();
	if (!TAG_PART_RE.test(s)) throw new Error(`notifyTag: bad source ${JSON.stringify(source)}（要求小写 ASCII [a-z0-9-]）`);
	if (kind === undefined || kind === null || String(kind).trim() === "") return `【pi:${s}】`;
	const k = String(kind).trim();
	if (!TAG_PART_RE.test(k)) throw new Error(`notifyTag: bad kind ${JSON.stringify(kind)}（要求小写 ASCII [a-z0-9-]）`);
	return `【pi:${s}:${k}】`;
}

/**
 * 解析来源标签（只认文本开头的那一个）。没有标签 ⇒ `undefined`（= 用户自己输入的文本）。
 *
 * @param {unknown} text
 * @returns {{ source: string, kind?: string, tag: string } | undefined}
 */
export function parseNotifyTag(text) {
	if (typeof text !== "string") return undefined;
	const m = NOTIFY_TAG_RE.exec(text);
	if (!m) return undefined;
	return m[2] ? { source: m[1], kind: m[2], tag: m[0] } : { source: m[1], tag: m[0] };
}

/**
 * 给一段文本打标签（**幂等**：已经带合法标签就原样返回，避免 `【pi:mailbox】 【pi:auto:timer】…` 套娃）。
 *
 * @param {string} text
 * @param {string} source
 * @param {string} [kind]
 * @returns {string}
 */
export function tagMessage(text, source, kind) {
	const body = String(text ?? "");
	return parseNotifyTag(body) ? body : `${notifyTag(source, kind)} ${body}`;
}
