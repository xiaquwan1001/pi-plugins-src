// 换绑后的游标门禁：复用「属于旧 bot」的 getUpdates buf 会让网关静默收不到任何消息（ret=0、游标不动）。
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { botOfCursor, cursorBelongsToBot } from "../src/migrate.ts";
import { resolveState } from "../src/gateway.ts";
import { gwPaths } from "../src/config.ts";

// 按线上结构复刻的假样本：两条 base64 的 proto buf，正文里各带一个 12 hex 的 bot 账号（不是真账号）
const OLD_BUF =
	"ChAIAhCDscSHpDQYz7DEh6Q0EjpkZWFkYmVlZjAwMDFAaW0uYm90OjA2MDAwMDVkNGI4NWQ5OTczNmIyOTNiMmZmMmE3ZTY5NzU4MTIy";
const NEW_BUF =
	"ChAIAhCDscSHpDQYz7DEh6Q0EjpmZWUxZGVhZDAwMDJAaW0uYm90OjA2MDAwMDlhMWM3ZjNlNWIwZDg0YzZhMTllMmY1YjdjM2Q4MDQxMjI=";
const OLD_BOT = "deadbeef0001@im.bot";
const NEW_BOT = "fee1dead0002@im.bot";

test("botOfCursor：从 base64 游标里认出 bot 账号", () => {
	assert.equal(botOfCursor(OLD_BUF), "deadbeef0001");
	assert.equal(botOfCursor(NEW_BUF), "fee1dead0002");
	assert.equal(botOfCursor("not-a-cursor"), null);
});

test("cursorBelongsToBot：换绑后旧游标必须判为不属于当前 bot", () => {
	assert.equal(cursorBelongsToBot(OLD_BUF, NEW_BOT), false);
	assert.equal(cursorBelongsToBot(NEW_BUF, NEW_BOT), true);
	// 认不出来 / 没有账号信息 → 不丢（宁可重放，也别把有效游标扔了）
	assert.equal(cursorBelongsToBot("opaque-buf", NEW_BOT), true);
	assert.equal(cursorBelongsToBot(OLD_BUF, ""), true);
	assert.equal(cursorBelongsToBot("", NEW_BOT), true);
});

test("resolveState：自己那份 sync.json 是旧 bot 的 → 清空并记录（否则永远收不到消息）", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-state-"));
	const stateDir = join(root, "state");
	mkdirSync(stateDir, { recursive: true });
	const p = gwPaths(stateDir);
	writeFileSync(p.sync, JSON.stringify({ buf: OLD_BUF }));

	const { state, dropped } = resolveState(p, NEW_BOT);
	assert.equal(state.syncBuf, "");
	assert.deepEqual(dropped, ["sync-cursor"]);

	// 阴性控制：同一个 buf，账号对得上时必须原样保留（证明不是恒丢）
	const keep = resolveState(p, OLD_BOT);
	assert.equal(keep.state.syncBuf, OLD_BUF);
	assert.deepEqual(keep.dropped, []);
	rmSync(root, { recursive: true, force: true });
});

test("resolveState：没有自身状态时才从旧插件接管；换绑则连同旧 context token 一起丢", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-wx-state-"));
	const stateDir = join(root, "state");
	mkdirSync(stateDir, { recursive: true });
	const p = gwPaths(stateDir);
	const legacy = { syncBuf: OLD_BUF, contextTokens: { "u@im.wechat": "stale" } };

	const swapped = resolveState(p, NEW_BOT, legacy);
	assert.equal(swapped.state.syncBuf, "");
	assert.deepEqual(swapped.state.contextTokens, {}, "旧 bot 的会话级 context token 不能用（会 -2）");
	assert.deepEqual(swapped.dropped, ["legacy-cursor", "legacy-context"]);

	const same = resolveState(p, OLD_BOT, legacy);
	assert.equal(same.state.syncBuf, OLD_BUF);
	assert.deepEqual(same.state.contextTokens, { "u@im.wechat": "stale" });
	rmSync(root, { recursive: true, force: true });
});
