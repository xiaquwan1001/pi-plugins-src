// 分段懒加载门禁：常驻段必须短，细节必须真的能读到（路径存在且内容没丢）。
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import { baseSection, DETAILS_PATH, default as register } from "../index.ts";

test("常驻段只留判据：足够短，且指向细节文件", () => {
	const section = baseSection();
	assert.match(section, /本机仅 Firefox/);
	assert.match(section, /provider="browser"/);
	assert.ok(section.length < 320, `常驻段应远小于原来的 ~500 字，现在 ${section.length}`);
	assert.ok(section.includes(DETAILS_PATH), "必须给出细节文件的绝对路径");
});

test("细节文件存在且关键操作都在（有头标记 / profile / browserfetch）", () => {
	assert.equal(existsSync(DETAILS_PATH), true, `细节文件不见了：${DETAILS_PATH}`);
	const md = readFileSync(DETAILS_PATH, "utf8");
	for (const needle of ["touch ~/pi-firefox/headed", "PI_FIREFOX_PROFILE", "browserfetch.mjs"]) {
		assert.ok(md.includes(needle), `细节文件缺少「${needle}」`);
	}
});

test("扩展只往 systemPromptOptions.sections 塞一段，不塞全部细节", async () => {
	let handler;
	const pi = { on: (event, cb) => ((handler = cb), undefined) };
	register(pi);
	const event = {};
	await handler(event);
	const section = event.systemPromptOptions.sections.firefox_browser;
	assert.ok(section, "必须写入 firefox_browser 段");
	assert.equal(section.includes("## 4. 脚本直驱"), false, "细节不能进常驻段");
});
