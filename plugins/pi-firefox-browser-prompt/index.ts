/**
 * firefox-browser-prompt — 本机唯一的浏览器栈是 Firefox（WebDriver BiDi），无 Chromium / 无 agent-browser CLI。
 *
 * 2026-12-05：改成**分段懒加载**。原来整段 4 条塞进 system prompt（约 500 字），每个会话每轮都付这个成本，
 * 而其中「有头渲染 / 登录态 / 脚本直驱」多数会话整场都用不上。现在：
 *   - 常驻只留 2 行判据（本机只有 Firefox + 什么时候才需要 `provider="browser"`）；
 *   - 详细操作写进同目录 `browser-details.md`，正文给出**绝对路径**，模型真要用时 `read` 一次即可。
 * 路径按 `import.meta.url` 现算，所以软链加载（~/.pi/agent/extensions/...）和 npm 安装都对。
 *
 * 背景：2026-10-18 决策「移除 Chromium 线，全部改用 Firefox，必要时发起真实渲染」。
 * 渲染后端：web-search 扩展的 `bin/browserfetch.mjs`（无头默认，`touch ~/pi-firefox/headed` 切有头）。
 * 卸载：删除本目录即可。
 */
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DETAILS_PATH = fileURLToPath(new URL("./browser-details.md", import.meta.url));

/** 常驻部分：只回答「本机有什么」和「什么时候要真机渲染」。细节见 DETAILS_PATH。 */
export function baseSection(detailsPath = DETAILS_PATH): string {
	return [
		"浏览器（本机仅 Firefox，无 Chromium/agent-browser/playwright）：`web_fetch` 读网页、`web_search` 搜索；",
		"`provider=\"browser\"` 才走本地 Firefox 渲染（WAF/必须 JS 时）。",
		`有头渲染、复用登录态、脚本直驱、超时与排障：需要时读 \`${detailsPath}\`。`,
	].join("\n");
}

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event) => {
		if (!event.systemPromptOptions) {
			(event as unknown as { systemPromptOptions: { sections: Record<string, string> } })
				.systemPromptOptions = { sections: {} };
		}
		if (!event.systemPromptOptions.sections) {
			event.systemPromptOptions.sections = {};
		}
		event.systemPromptOptions.sections.firefox_browser = baseSection();
	});
}
