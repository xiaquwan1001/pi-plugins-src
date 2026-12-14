/**
 * 弃用登记表（Deprecations）—— 「清理 legacy」这条线的唯一真源。
 *
 * 为什么要有这个文件：本包的 legacy 面（旧 env 名、逃生开关、旧文件格式、旧导出名）散在 4 个文件里，
 * 靠注释说明「这是兼容期」既没人看、也没法机检 —— 于是 0.10.x 之前一直「说了要清、一直没清」。
 * 现在每个 legacy 面必须在这里登记一行，登记项同时是**对 npm 用户的不兼容告知**：
 *   - `since`    从哪个版本起算弃用；
 *   - `removeIn` 目标移除版本（写 major 表示「下次不兼容版本」；写成 x.0.0 而不是 x.y.0 是故意的：
 *                y 里移除会悄悄打断滚动升级的旧写方）；
 *   - `replace`  改用什么（人可照做）；
 *   - `impact`   移除/改变时**具体**会发生什么（这是给用户看的判据，不许写「可能不兼容」）。
 *
 * 纪律（机器判据在 `test/deprecations.test.mjs`，不是靠人回顾）：
 *   1) 每个条目的 id 必须在 README「弃用与不兼容预告」表与 CHANGELOG 里逐字出现；
 *   2) 每个条目的触发点必须真的调 `warnDeprecated(id)`（表里登记了、代码里没警告 = 用户看不到）；
 *   3) 警告同进程同 id 只出一条（4s 轮询的读侧不能被刷屏）。
 *
 * 触发点调用示例：`warnDeprecated("env:PI_AUTO_MAILBOX_DIR")`。
 */

/** @typedef {{ id: string, kind: "env-alias"|"kill-switch"|"cli-flag"|"file-format"|"export", since: string, removeIn: string, replace: string, impact: string, trigger: { file: string, needle: string } }} Deprecation */

/** @type {Deprecation[]} */
export const DEPRECATIONS = [
	{
		id: "env:PI_AUTO_MAILBOX_DIR",
		kind: "env-alias",
		since: "0.10.4",
		removeIn: "1.0.0",
		replace: "PI_MAILBOX_DIR",
		impact:
			"移除后只认 PI_MAILBOX_DIR：仍只设 PI_AUTO_MAILBOX_DIR 的机器会退回默认根（<agentDir>/mailbox，`PI_MAILBOX_DIR` 未设时），原来收得到的件全部「发了没反应」。",
		trigger: { file: "src/paths.mjs", needle: 'warnDeprecated("env:PI_AUTO_MAILBOX_DIR")' },
	},
	{
		id: "env:PI_WECHAT_MAILBOX",
		kind: "env-alias",
		since: "0.10.4",
		removeIn: "1.0.0",
		replace: "PI_MAILBOX_DIR",
		impact:
			"同上：只设 PI_WECHAT_MAILBOX 的机器会退回默认根，跨主机投递看起来「投了但对面没收到」。",
		trigger: { file: "src/paths.mjs", needle: 'warnDeprecated("env:PI_WECHAT_MAILBOX")' },
	},
	{
		id: "env:PI_MAILBOX_INSTANCE_GUARD=0",
		kind: "kill-switch",
		since: "0.10.4",
		removeIn: "1.0.0",
		replace: "不用设（默认就校验实例）；要绕过请给发件方 --no-pin（同样已弃用）",
		impact:
			"移除后该 env 无效：原本靠它关掉「收件实例校验」的部署会重新按 pid+sessionId+labels 扣件，/new 之前写进 inbox 的旧件不再投给新实例。",
		trigger: { file: "index.ts", needle: 'warnDeprecated("env:PI_MAILBOX_INSTANCE_GUARD=0")' },
	},
	{
		id: "cli:--no-pin",
		kind: "cli-flag",
		since: "0.10.4",
		removeIn: "1.0.0",
		replace: "不给（默认 --pin）",
		impact:
			"移除后 mailbox-send 一律盖 toPid/toSessionId/toLabel：靠 --no-pin 广播「给谁都行」的脚本会退化成「只给发件时名册里那个实例」，目标会话换过实例就收不到。",
		trigger: { file: "bin/mailbox-send", needle: 'warnDeprecated("cli:--no-pin")' },
	},
	{
		id: "format:delivering-without-pid",
		kind: "file-format",
		since: "0.10.4",
		removeIn: "1.0.0",
		replace: "新认领名 <file>.json.<pid>.delivering（0.10 起写方默认就这样写）",
		impact:
			"移除兼容读后，被仍在跑的旧版写方（≤0.10.2）留在 inbox 里的 <file>.json.delivering 不再被回收：那条件既不会投递、也不会被清走，只能人工删。",
		trigger: { file: "src/gc.ts", needle: 'warnDeprecated("format:delivering-without-pid")' },
	},
	{
		id: "export:pi-mailbox-index-legacy-names",
		kind: "export",
		since: "0.10.4",
		removeIn: "1.0.0",
		replace: 'pi-mailbox/contract（纯 Node 出口：CONTRACT_VERSION / planDelivery / collectInboxGarbage 等都在那儿）',
		impact:
			"移除 index.ts 的兼容 re-export 后，按老名 `import { planDelivery } from \"pi-mailbox\"` 的外部脚本会在运行时拿到 undefined（ESM 取不到导出名会直接报 SyntaxError）。",
		// 导出面没法在运行时探测「你到底用不用老名」（ESM 导出是静态的，挂 getter/Proxy 会改导出语义），
		// 所以它的「触发点」是 JSDoc：@deprecated 让编辑器对使用方划波浪线，发布面另有 README 表格。
		trigger: { file: "index.ts", needle: "@deprecated 弃用 export:pi-mailbox-index-legacy-names" },
	},
];

/** 所有弃用 id（用例/文档对账用）。 */
export const DEPRECATION_IDS = DEPRECATIONS.map((d) => d.id);

/** @type {Set<string>} */
const warned = new Set();

/** 该 id 本进程是否已经警告过（用例断言「只出一条」）。 */
export function deprecationWarned(id) {
	return warned.has(id);
}

/** 清空「已警告」集合（只给用例用，运行期没有调用点）。 */
export function resetDeprecationWarnings() {
	warned.clear();
}

/**
 * 取一条登记的弃用文案（不带副作用）。
 * @param {string} id
 * @returns {string}
 */
export function deprecationText(id) {
	const row = DEPRECATIONS.find((d) => d.id === id);
	if (!row) return `[pi-mailbox] 弃用：${id}（未登记，属实现缺陷）`;
	return `[pi-mailbox] 弃用 ${id}（自 ${row.since} 起，计划 ${row.removeIn} 移除）：改用 ${row.replace}。${row.impact}`;
}

/**
 * 同进程同 id 只警告一次；返回是否真的写了（用例断言用）。
 *
 * 为什么默认写 stderr 而不是 notify：弃用是**给装包的人**看的，不是给 agent 看的 —— 进 agent 的上下文
 * 只会变成一条它无法处理的噪声（本包的历史教训：每次 reload 弹契约漂移窗，最后被当成噪声关掉）。
 * @param {string} id
 * @param {{ write?: (line: string) => void }} [options]
 * @returns {boolean}
 */
export function warnDeprecated(id, options = {}) {
	if (warned.has(id)) return false;
	warned.add(id);
	const write = options.write ?? ((line) => process.stderr.write(`${line}\n`));
	// 未登记的 id 也照出（宁可多一条噪声，也不能悄悄吞掉一个没走登记表的 legacy 面）。
	write(deprecationText(id));
	return true;
}
