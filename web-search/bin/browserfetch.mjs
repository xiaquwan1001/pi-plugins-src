#!/usr/bin/env node
/**
 * browserfetch — standalone headless-Firefox renderer for pi-web-search.
 *
 * Spawned as a LAST-RESORT fallback by the `browser` provider. Speaks WebDriver
 * BiDi directly over a native WebSocket (node >= 22, no geckodriver, no deps),
 * so it also works while the desktop Firefox is running.
 *
 *   browserfetch.mjs fetch  <url>   [--timeout 30000]
 *   browserfetch.mjs search <query> [--timeout 30000] [--limit 8]
 *
 * Prints ONE json object on stdout:
 *   fetch : { url, title, content }
 *   search: { hits: [{ title, url, snippet }] }
 * On failure prints { "error": "..." } and exits non-zero.
 *
 * Env: PI_FIREFOX_BIN (default /usr/bin/firefox), PI_FIREFOX_HEADED=1,
 *      PI_FIREFOX_PROFILE (persistent profile dir, keeps logins),
 *      HTTPS_PROXY/HTTP_PROXY/NO_PROXY (injected into the profile).
 * Flags: --headed / --headless override the env/marker switch.
 *        Marker file <BASE_DIR>/headed forces headed rendering when set.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const BIN = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
const BASE_DIR = path.join(os.homedir(), "pi-firefox");

const argv = process.argv.slice(2);
const mode = argv[0];

/*
 * 显示模式优先级：--headed/--headless 参数 > PI_FIREFOX_HEADED(1/0) > 标记文件
 * <BASE_DIR>/headed 是否存在。标记文件让运行中的 pi 会话不必重启即可切到真实渲染：
 *   touch ~/pi-firefox/headed   # 之后每次抓取都用有头 Firefox
 *   rm -f ~/pi-firefox/headed   # 回到无头
 */
const HEADED = argv.includes("--headed")
	? true
	: argv.includes("--headless")
		? false
		: process.env.PI_FIREFOX_HEADED === "1"
			? true
			: process.env.PI_FIREFOX_HEADED === "0"
				? false
				: fs.existsSync(path.join(BASE_DIR, "headed"));

/*
 * PI_FIREFOX_PROFILE=/path/to/dir 使用持久 profile（保留登录态/cookie），
 * 进程退出时不删除该目录；未设置则用一次性临时 profile。
 */
const CUSTOM_PROFILE = process.env.PI_FIREFOX_PROFILE ? path.resolve(process.env.PI_FIREFOX_PROFILE) : null;

/*
 * 清理 BASE_DIR 下遗留的一次性临时 profile（正常退出会删，但崩溃/被杀会留下）：
 * 只删 `browserfetch-*` 且 mtime 超过 24h 的目录；自定义 PI_FIREFOX_PROFILE 永不触碰。
 */
const STALE_PROFILE_AGE_MS = 24 * 60 * 60_000;
function pruneStaleProfiles() {
	let entries;
	try {
		entries = fs.readdirSync(BASE_DIR, { withFileTypes: true });
	} catch {
		return;
	}
	const now = Date.now();
	for (const entry of entries) {
		if (!entry.isDirectory() || !entry.name.startsWith("browserfetch-")) continue;
		const full = path.join(BASE_DIR, entry.name);
		if (CUSTOM_PROFILE && path.resolve(full) === CUSTOM_PROFILE) continue;
		try {
			if (now - fs.statSync(full).mtimeMs > STALE_PROFILE_AGE_MS) {
				fs.rmSync(full, { recursive: true, force: true });
			}
		} catch {
			/* 并发删除/权限问题：下次启动再试 */
		}
	}
}
function flag(name, fallback) {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}
const timeoutMs = Number(flag("timeout", "30000")) || 30000;
const limit = Math.max(1, Math.min(Number(flag("limit", "8")) || 8, 20));
// drop values consumed by flags
function positional() {
	const out = [];
	for (let i = 1; i < argv.length; i++) {
		if (argv[i].startsWith("--")) { i++; continue; }
		out.push(argv[i]);
	}
	return out;
}
function emit(obj, code = 0) {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
	process.exit(code);
}
function die(message) {
	emit({ error: String(message) }, 1);
}

if (mode !== "fetch" && mode !== "search") die(`usage: browserfetch.mjs <fetch|search> <arg>`);
const subject = positional()[0];
if (!subject) die(`missing ${mode === "fetch" ? "url" : "query"}`);

/* ---------------------------------------------------------------- plumbing */

function freePort() {
	return new Promise((resolve) => {
		const server = net.createServer();
		server.listen(0, "127.0.0.1", () => {
			const port = server.address().port;
			server.close(() => resolve(port));
		});
	});
}

function seedPrefs(profile) {
	const lines = [
		'user_pref("browser.shell.checkDefaultBrowser", false);',
		'user_pref("browser.startup.homepage_override.mstone", "ignore");',
		'user_pref("toolkit.telemetry.enabled", false);',
		'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
		'user_pref("browser.shopping.experience2023.enabled", false);',
		'user_pref("browser.newtabpage.activity-stream.feeds.telemetry", false);',
	];
	const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
	if (proxy) {
		try {
			const u = new URL(proxy);
			const no = (process.env.NO_PROXY || process.env.no_proxy || "localhost,127.0.0.1")
				.split(",").map((s) => s.trim()).filter(Boolean).join(",");
			lines.push(
				'user_pref("network.proxy.type", 1);',
				`user_pref("network.proxy.http", "${u.hostname}");`,
				`user_pref("network.proxy.http_port", ${u.port || 8080});`,
				`user_pref("network.proxy.ssl", "${u.hostname}");`,
				`user_pref("network.proxy.ssl_port", ${u.port || 8080});`,
				`user_pref("network.proxy.no_proxies_on", "${no}");`,
			);
		} catch {
			/* ignore malformed proxy */
		}
	}
	fs.writeFileSync(path.join(profile, "user.js"), `${lines.join("\n")}\n`);
}

/* ------------------------------------------------------------------ BiDi */

const profile = CUSTOM_PROFILE ?? path.join(BASE_DIR, `browserfetch-${process.pid}-${Date.now()}`);
let ff = null;
let cleaned = false;
function cleanup() {
	if (cleaned) return;
	cleaned = true;
	try {
		if (ff && ff.exitCode === null) ff.kill("SIGKILL");
	} catch { /* ignore */ }
	if (!CUSTOM_PROFILE) {
		try {
			fs.rmSync(profile, { recursive: true, force: true });
		} catch { /* ignore */ }
	}
}
process.on("exit", cleanup);
process.on("SIGTERM", () => { cleanup(); process.exit(143); });
process.on("SIGINT", () => { cleanup(); process.exit(130); });

const hardTimer = setTimeout(() => die(`browserfetch timed out after ${timeoutMs}ms`), timeoutMs + 15000);

async function launch() {
	if (!fs.existsSync(BIN)) die(`firefox binary not found: ${BIN} (set PI_FIREFOX_BIN)`);
	fs.mkdirSync(BASE_DIR, { recursive: true });
	pruneStaleProfiles();
	fs.mkdirSync(profile, { recursive: true });
	seedPrefs(profile);

	const port = await freePort();
	const args = ["-no-remote", "-profile", profile, "--remote-debugging-port", String(port)];
	if (!HEADED) args.unshift("-headless");
	ff = spawn(BIN, args, { stdio: ["ignore", "pipe", "pipe"] });

	let printedUrl = null;
	const onOut = (d) => {
		const m = d.toString().match(/ws:\/\/\S+/);
		if (m && !printedUrl) printedUrl = m[0];
	};
	ff.stdout.on("data", onOut);
	ff.stderr.on("data", onOut);

	const started = Date.now();
	while (!printedUrl && Date.now() - started < 20000) {
		await new Promise((r) => setTimeout(r, 150));
		if (ff.exitCode !== null) die(`firefox exited early (code ${ff.exitCode})`);
	}
	if (!printedUrl && !ff.pid) die("firefox did not expose a BiDi endpoint");

	const urls = printedUrl ? [`${printedUrl}/session`, printedUrl] : [`ws://127.0.0.1:${port}/session`];
	let lastError;
	for (const url of urls) {
		try {
			const ws = new WebSocket(url);
			await new Promise((resolve, reject) => {
				ws.addEventListener("open", resolve, { once: true });
				ws.addEventListener("error", () => reject(new Error(`websocket error (${url})`)), { once: true });
			});
			return ws;
		} catch (error) {
			lastError = error;
		}
	}
	die(`could not connect to BiDi: ${lastError?.message ?? "unknown"}`);
}

function makeClient(ws) {
	let nextId = 1;
	const pending = new Map();
	ws.addEventListener("message", (event) => {
		let msg;
		try { msg = JSON.parse(event.data); } catch { return; }
		if (msg.id && pending.has(msg.id)) {
			const p = pending.get(msg.id);
			pending.delete(msg.id);
			if (msg.type === "success") p.resolve(msg.result);
			else p.reject(new Error(`${p.method} failed: ${msg.error}${msg.message ? ` — ${msg.message}` : ""}`));
		}
	});
	const send = (method, params, ms = timeoutMs) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout waiting for ${method}`)); }, ms);
			pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); }, method });
			ws.send(JSON.stringify({ id, method, params }));
		});
	return { send };
}

async function evaluate(send, ctx, expression) {
	const result = await send("script.evaluate", {
		expression,
		target: { context: ctx },
		awaitPromise: true,
		resultOwnership: "none",
	});
	if (result?.type === "exception") {
		throw new Error(result.exceptionDetails?.text ?? "page script exception");
	}
	const value = result?.result?.value;
	if (typeof value === "string") {
		try { return JSON.parse(value); } catch { return value; }
	}
	return value;
}

/* --------------------------------------------------------------- commands */

const CHALLENGE = /just a moment|attention required|checking your browser|verify you are human|enable javascript and cookies|ddos protection/i;
const SEARCH_ENGINE = process.env.BROWSERFETCH_SEARCH_URL || "https://cn.bing.com/search?q=";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Navigate but never block longer than a fraction of the budget (pages with long-polling never 'complete'). */
async function navigate(send, ctx, url) {
	try {
		await send("browsingContext.navigate", { context: ctx, url, wait: "interactive" }, Math.min(timeoutMs, 25000));
	} catch {
		/* slow / partial navigation is fine; waitForContent polls below */
	}
}

async function pageState(send, ctx) {
	return evaluate(
		send,
		ctx,
		`JSON.stringify({url:location.href,title:document.title,ready:document.readyState,len:(document.body?document.body.innerText.length:0)})`,
	);
}

async function waitForContent(send, ctx) {
	let lastLen = -1;
	let stable = 0;
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		let state;
		try { state = await pageState(send, ctx); } catch { state = null; }
		if (state) {
			const challenged = CHALLENGE.test(state.title || "");
			if (state.ready === "complete" && !challenged && state.len > 0 && state.len === lastLen) {
				if (++stable >= 2) return state;
			} else {
				stable = 0;
			}
			lastLen = state.len;
		}
		await sleep(400);
	}
	return pageState(send, ctx).catch(() => ({ url: "", title: "", ready: "", len: 0 }));
}

const EXTRACT = `JSON.stringify((() => {
	const pick = document.querySelector("article") || document.querySelector("main") || document.querySelector('[role="main"]') || document.body;
	const text = pick ? pick.innerText || "" : "";
	return { url: location.href, title: document.title, content: text.replace(/\\n{3,}/g, "\\n\\n").trim() };
})())`;

async function runFetch(send, ctx) {
	await navigate(send, ctx, subject);
	await waitForContent(send, ctx);
	const out = await evaluate(send, ctx, EXTRACT);
	return { url: out?.url || subject, title: out?.title || "", content: out?.content || "" };
}

const SEARCH_JS = `JSON.stringify((() => {
	const items = [];
	const seen = new Set();
	const push = (a, snippet) => {
		if (!a) return;
		const href = a.href || "";
		const title = (a.innerText || a.textContent || "").trim();
		if (!href.startsWith("http") || !title || seen.has(href)) return;
		seen.add(href);
		items.push({ title, url: href, snippet: (snippet || "").replace(/\\s+/g, " ").trim() });
	};
	// Bing (cn.bing.com) result blocks; fall back to any external heading link.
	const rows = document.querySelectorAll("li.b_algo");
	if (rows.length) {
		rows.forEach((row) => {
			const a = row.querySelector("h2 a") || row.querySelector("a[href^='http']");
			const snip = row.querySelector(".b_caption p, .b_lineclamp2, .b_algoSlug, p");
			push(a, snip ? snip.innerText : "");
		});
	} else {
		document.querySelectorAll("h2 a[href^='http'], a.result__a").forEach((a) => push(a, ""));
	}
	return { url: location.href, title: document.title, hits: items };
})())`;

async function runSearch(send, ctx) {
	const url = `${SEARCH_ENGINE}${encodeURIComponent(subject)}`;
	await navigate(send, ctx, url);
	await waitForContent(send, ctx);
	const out = await evaluate(send, ctx, SEARCH_JS);
	let hits = Array.isArray(out?.hits) ? out.hits : [];
	if (!hits.length && CHALLENGE.test(out?.title || "")) {
		die(`search engine returned a bot challenge (${out?.title})`);
	}
	return { hits: hits.slice(0, limit) };
}

/* -------------------------------------------------------------------- main */

try {
	const ws = await launch();
	const { send } = makeClient(ws);
	await send("session.new", { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } }, 60000);
	const tree = await send("browsingContext.getTree", {});
	const ctx = tree?.contexts?.[0]?.context;
	if (!ctx) die("no browsing context");

	const result = mode === "fetch" ? await runFetch(send, ctx) : await runSearch(send, ctx);
	if (mode === "fetch" && !result.content) die(`page rendered but yielded no text (${result.title || result.url})`);
	clearTimeout(hardTimer);
	try { ws.close(); } catch { /* ignore */ }
	cleanup();
	emit(result, 0);
} catch (error) {
	clearTimeout(hardTimer);
	die(error instanceof Error ? error.message : String(error));
}
