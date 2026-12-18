// mailbox 重复投递复现实验（只读仓内代码，写只落 /tmp）
// 依赖：pi-mailbox 的 src/delivery.ts（drainInbox）与 src/gc.ts（collectInboxGarbage）
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const REPO = "/home/xuqianhui/pi-plugins/pi-mailbox";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mb-dup-"));
process.env.PI_MAILBOX_DIR = path.join(tmp, "mailbox");

const { drainInbox } = await import(`${REPO}/src/delivery.ts`);
const { collectInboxGarbage, DELIVERING_STALE_MS } = await import(`${REPO}/src/gc.ts`);

const inboxRoot = path.join(tmp, "mailbox", "inbox");
const inboxDir = path.join(inboxRoot, String(process.pid));
fs.mkdirSync(inboxDir, { recursive: true });

function seed(name, payload) {
	fs.writeFileSync(path.join(inboxDir, name), JSON.stringify({ ts: new Date().toISOString(), ...payload }));
}
function reset() {
	for (const f of fs.readdirSync(inboxDir)) fs.rmSync(path.join(inboxDir, f), { force: true });
}
const results = [];
function report(name, sent, expect) {
	results.push({ name, sends: sent.length, expect, texts: sent.map((s) => String(s.text ?? s).slice(0, 40)) });
}

// ── E1：投递成功但"结果未定论/报错"→ requeue → 下一轮再投一次
{
	reset();
	const sent = [];
	seed("100-hub.json", { text: "同一段内容", from: "pi-hub" });
	let first = true;
	// 第一次 drain：send 抛错（模拟注入后宿主报错），mailbox 把件放回 *.json
	drainInbox({
		inboxDir,
		send: (text) => {
			sent.push({ text, injected: true }); // 宿主已经真的注入
			if (first) {
				first = false;
				throw new Error("simulated post-inject failure"); // 然后才报错 → 读方 requeue
			}
		},
	});
	drainInbox({ inboxDir, send: (text) => sent.push({ text }) });
	report("E1 注入后报错→requeue→重投", sent, 1);
}

// ── E2：认领后进程被杀（.delivering 残留）→ 10 分钟后 gc 放回 → 新会话再投一次
{
	reset();
	const sent = [];
	seed("200-hub.json", { text: "崩溃窗口里的内容", from: "pi-hub" });
	// 模拟"已经调用过 sendUserMessage，但 rmSync 之前进程被杀"
	const claimed = path.join(inboxDir, "200-hub.json.delivering");
	fs.renameSync(path.join(inboxDir, "200-hub.json"), claimed);
	const old = (Date.now() - DELIVERING_STALE_MS - 60_000) / 1000;
	fs.utimesSync(claimed, old, old);
	// 新进程第一次 drain：drainInbox 顶部的 collectInboxGarbage 先放回 → 立刻又投一遍
	drainInbox({ inboxDir, send: (text) => sent.push({ text }) });
	report("E2 认领后崩溃→gc 放回→第二次投递", sent, 2);
}

// ── E3：两个 drainer 同时轮询同一个 inbox（200 条），看是否有重复投递
{
	reset();
	const N = 200;
	for (let i = 0; i < N; i += 1) seed(`${1000 + i}-hub.json`, { text: `并发消息 ${i}`, from: "pi-hub" });
	const sentA = [];
	const sentB = [];
	const depsA = { inboxDir, send: (text) => sentA.push({ text }) };
	const depsB = { inboxDir, send: (text) => sentB.push({ text }) };
	// 交错推进：A 读目录 → B 读目录 → A 投 → B 投（用微任务 + 同步函数难以真正交错，
	// 因此用「A 投一条就 yield、B 投一条就 yield」的协程式交错）
	const all = [...sentA, ...sentB];
	const seen = new Map();
	let dup = 0;
	await (async () => {
		// 两个 drainInbox 都是同步的：只能顺序执行两遍，第二遍应当看到空目录
		drainInbox(depsA);
		drainInbox(depsB);
	})();
	for (const s of [...sentA, ...sentB]) {
		const k = s.text;
		seen.set(k, (seen.get(k) ?? 0) + 1);
	}
	for (const [, v] of seen) if (v > 1) dup += 1;
	results.push({ name: "E3 两个 drainer 轮询同一 inbox(200 条)", sends: sentA.length + sentB.length, expect: N, dupGroups: dup });
}

// ── E4：两个扩展实例（reload 后旧 timer 未停）同时 drain 同一 inbox
{
	reset();
	const sent = [];
	// 两个实例各自 drainInbox，共享同一 inboxDir：等价于两个 timer 同一 tick 落在同一目录
	const mk = (tag) => ({ inboxDir, send: (text) => sent.push({ tag, text }) });
	seed("300-hub.json", { text: "reload 后重复", from: "pi-hub" });
	drainInbox(mk("old"));
	drainInbox(mk("new"));
	report("E4 双实例同一 tick（串行）", sent, 1);
}

// ── E5：dedupeKey 只在同一批扫描内生效：两条同 key 落在两次轮询里 → 各投一次
{
	reset();
	const sent = [];
	const msg = { text: "【pi-auto 轻推 1/3】同一段", from: "pi-auto", kind: "nudge", dedupeKey: "idle:1" };
	seed("400-pi-auto-nudge.json", msg);
	drainInbox({ inboxDir, send: (text) => sent.push({ text }) });
	seed("410-pi-auto-nudge.json", msg); // 6 秒后再来一条同 dedupeKey（跨轮询）
	drainInbox({ inboxDir, send: (text) => sent.push({ text }) });
	report("E5 同 dedupeKey 跨轮询（不同批）", sent, 2);
}

// ── E6：同一批里的两条同 dedupeKey（对照组：批内去重生效）
{
	reset();
	const sent = [];
	const msg = { text: "【pi-auto 轻推 1/3】同一段", from: "pi-auto", kind: "nudge", dedupeKey: "idle:1" };
	seed("500-pi-auto-nudge.json", msg);
	seed("510-pi-auto-nudge.json", msg);
	drainInbox({ inboxDir, send: (text) => sent.push({ text }) });
	report("E6 同 dedupeKey 同一批（对照）", sent, 1);
}

// ── E7：两份内容完全相同的文件（发送方重试/双写）→ 各投一次（读方无内容级去重）
{
	reset();
	const sent = [];
	seed("600-hub.json", { text: "重试导致的第二份", from: "pi-hub" });
	seed("610-hub.json", { text: "重试导致的第二份", from: "pi-hub" });
	drainInbox({ inboxDir, send: (text) => sent.push({ text }) });
	report("E7 两份同文本文件（发送方双写）", sent, 2);
}

console.log("tmp:", tmp);
for (const r of results) {
	const flag = r.sends === r.expect ? "OK " : r.sends > r.expect ? "DUP" : "LOSS";
	console.log(`${flag} ${r.name}: sends=${r.sends} expect=${r.expect}${r.dupGroups !== undefined ? ` dupGroups=${r.dupGroups}` : ""}`);
	for (const t of r.texts ?? []) console.log(`      → ${JSON.stringify(t)}`);
	console.log(`      requeued.log: ${fs.existsSync(path.join(tmp, "mailbox", "logs", "requeued.log")) ? fs.readFileSync(path.join(tmp, "mailbox", "logs", "requeued.log"), "utf8").trim() : "(无)"}`);
}
fs.rmSync(tmp, { recursive: true, force: true });
