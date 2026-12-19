#!/usr/bin/env node
/**
 * 复算工具：统计各插件注册工具常驻系统提示的 promptSnippet + promptGuidelines 字符数。
 * 只读源码、粗粒度提取字符串字面量（够复算量级；不是编译器）。用法：
 *   node .pi/plans/intrusion-audit-20261219/measure-prompt-surface.mjs
 */
import fs from "node:fs";

const files = [
	"pi-agent-handoff/extensions/parts/tools.ts",
	"pi-auto/src/units/session/switch.ts",
	"pi-auto-bg/src/index.ts",
	"pi-auto-timer/src/index.ts",
	"pi-peer-agent/extensions/pi-peer-agent.ts",
	"context-meter/extensions/pi-context-readout.ts",
	"web-search/src/index.ts",
];

function stringsIn(block) {
	let out = "";
	const re = /(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*")/gs;
	let m;
	while ((m = re.exec(block))) {
		out += m[1].slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\`/g, "`");
	}
	return out;
}

let totalSnippet = 0;
let totalGuidelines = 0;
for (const f of files) {
	const lines = fs.readFileSync(f, "utf8").split("\n");
	let i = 0;
	while (i < lines.length) {
		if (!/promptSnippet:/.test(lines[i])) {
			i++;
			continue;
		}
		let block = lines[i];
		let j = i;
		while (!/,\s*$/.test(block) && j + 1 < lines.length) block += "\n" + lines[++j];
		const snippet = stringsIn(block.replace(/^\s*promptSnippet\s*:\s*/, ""));
		let guidelines = "";
		let k = j + 1;
		while (k < lines.length && !/promptGuidelines:/.test(lines[k]) && k < j + 8) k++;
		if (k < lines.length && /promptGuidelines:/.test(lines[k])) {
			let b = lines[k];
			let depth = 0;
			let started = false;
			for (let e = k; e < lines.length; e++) {
				const ln = lines[e];
				for (const ch of ln) {
					if (ch === "[") {
						depth++;
						started = true;
					} else if (ch === "]") depth--;
				}
				if (e > k) b += "\n" + ln;
				if (started && depth <= 0) break;
			}
			guidelines = stringsIn(b);
		}
		totalSnippet += snippet.length;
		totalGuidelines += guidelines.length;
		console.log(`${f}:${i + 1} snippet=${snippet.length} guidelines=${guidelines.length}`);
		i = j + 1;
	}
}
console.log(`TOTAL snippet=${totalSnippet} guidelines=${totalGuidelines} sum=${totalSnippet + totalGuidelines}`);
