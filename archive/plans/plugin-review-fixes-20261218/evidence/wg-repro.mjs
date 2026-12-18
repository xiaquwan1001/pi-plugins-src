import fs from "node:fs";
import path from "node:path";
import { detectBashMutation, maskQuoted } from "/home/xuqianhui/pi-plugins/pi-file-write-guard/src/bashgate.ts";

const ROOT = process.env.HOME + "/.pi/agent/sessions";
const DAY_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
const NOW = Date.parse("2026-12-18T14:02:00+08:00");
const REPORT_TS = Date.parse("2026-12-18T13:57:25+08:00");
const FIX = Date.parse("2026-12-18T13:06:35+08:00"); // commit 612a412
const dayOf = (ts) => DAY_FMT.format(new Date(ts));
const days = (n) => new Set(Array.from({ length: n }, (_, i) => dayOf(NOW - i * 86400000)));
const d30 = days(30), d7 = days(7);
const sortObj = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]));
const count = (arr, fn = (r) => r.code) => sortObj(arr.reduce((o, r) => ((o[fn(r)] = (o[fn(r)] || 0) + 1), o), {}));

function classify(text) {
	if (/was never read in this session|has not been read in this session/.test(text)) return "not_read";
	if (/changed after you read it|has changed since it was read|changed since/.test(text)) return "modified_since_read";
	const m = text.match(/mutates a file outside the gated tools \(([a-z_]+):/);
	if (m) return `bash_mutation:${m[1]}`;
	if (/truncat/i.test(text)) return "truncated_write";
	if (text.startsWith("write blocked by write-guard")) return "write_other";
	if (text.startsWith("write-guard: this bash command")) return "bash_other";
	return null;
}

const files = [];
(function walk(dir) {
	let entries;
	try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
	for (const e of entries) {
		if (e.isDirectory()) { if (e.name !== "subagent-artifacts") walk(path.join(dir, e.name)); }
		else if (e.isFile() && e.name.endsWith(".jsonl")) {
			const p = path.join(dir, e.name);
			let st; try { st = fs.statSync(p); } catch { continue; }
			if (st.mtimeMs >= Date.parse("2026-11-10T00:00:00Z")) files.push(p);
		}
	}
})(ROOT);

const recs = [];
for (const p of files) {
	let text; try { text = fs.readFileSync(p, "utf8"); } catch { continue; }
	if (!text.includes("write blocked by write-guard") && !text.includes("write-guard: this bash command")) continue;
	const lines = text.split("\n"), blocks = [], ids = new Set();
	for (const raw of lines) {
		if (!raw || raw.length < 20 || !raw.includes('"role":"toolResult"')) continue;
		if (!raw.includes("write blocked by write-guard") && !raw.includes("write-guard: this bash command")) continue;
		let o; try { o = JSON.parse(raw); } catch { continue; }
		const msg = o.message || o;
		if (msg.role !== "toolResult") continue;
		const t = (msg.content || []).map((b) => (typeof b === "string" ? b : b?.text || "")).join("");
		if (!(t.startsWith("write blocked by write-guard") || t.startsWith("write-guard: this bash command"))) continue;
		const code = classify(t);
		if (!code) continue;
		const ts = o.timestamp || new Date(msg.timestamp).toISOString();
		blocks.push({ file: p, ts, day: dayOf(Date.parse(ts)), code, text: t, toolCallId: msg.toolCallId || null, toolName: msg.toolName || null });
		if (msg.toolCallId) ids.add(msg.toolCallId);
	}
	if (!blocks.length) continue;
	const cmds = new Map();
	for (const raw of lines) {
		if (!raw.includes('"type":"toolCall"')) continue;
		let hit = false; for (const id of ids) if (raw.includes(id)) { hit = true; break; }
		if (!hit) continue;
		let o; try { o = JSON.parse(raw); } catch { continue; }
		const msg = o.message || o;
		for (const c of Array.isArray(msg.content) ? msg.content : []) {
			if (c && c.type === "toolCall" && ids.has(c.id)) cmds.set(c.id, c);
		}
	}
	for (const b of blocks) {
		const c = b.toolCallId ? cmds.get(b.toolCallId) : null;
		b.command = c && c.name === "bash" ? c.arguments?.command ?? null : null;
		recs.push(b);
	}
}

const w30 = recs.filter((r) => d30.has(r.day));
const w7 = recs.filter((r) => d7.has(r.day));
const pre = w30.filter((r) => Date.parse(r.ts) < FIX);
const post = w30.filter((r) => Date.parse(r.ts) >= FIX);
const w30AtReport = w30.filter((r) => Date.parse(r.ts) <= REPORT_TS);
console.log("30d@report:", w30AtReport.length, count(w30AtReport));
console.log("30d:", w30.length, count(w30));
console.log("7d:", w7.length, count(w7));
console.log("pre-0.4.5:", pre.length, count(pre));
console.log("post-0.4.5:", post.length, count(post));

const sed = w30.filter((r) => r.code === "bash_mutation:sed_inplace");
let still = 0, gone = 0;
const trig = {};
for (const r of sed) {
	if (!r.command) continue;
	const v = detectBashMutation(r.command);
	if (v && (v.kind === "sed_inplace" || v.kind === "perl_inplace")) still++;
	else {
		gone++;
		const toks = maskQuoted(r.command).split(/\s+/).filter(Boolean);
		const hit = toks.find((t) => t === "-i" || t === "--in-place" || (t.startsWith("-i") && t.length > 2)) ?? "?";
		trig[hit] = (trig[hit] || 0) + 1;
	}
}
console.log("sed_inplace 30d:", sed.length, "still-true:", still, "gone-fp:", gone, "fp-trigger:", sortObj(trig));
console.log("post sed_inplace:", post.filter((r) => r.code === "bash_mutation:sed_inplace").length);
const nr = w30.filter((r) => r.code === "not_read");
console.log("not_read toolName:", count(nr, (r) => r.toolName), "templates:", {
	neverRead: nr.filter((r) => /was never read in this session/.test(r.text)).length,
	hasNotBeenRead: nr.filter((r) => /has not been read in this session/.test(r.text)).length,
});
console.log("redirect:", w30.filter((r) => r.code === "bash_mutation:redirect").length,
	"append:", w30.filter((r) => r.code === "bash_mutation:append_redirect").length,
	"tee:", w30.filter((r) => r.code === "bash_mutation:tee").length);
