#!/usr/bin/env node
// Dedicated headed agent Firefox only. No temporary profiles, preference writes,
// cookie export, remote extraction service or connection to a running browser.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [mode, subject, flag, count, ...extra] = process.argv.slice(2);
const limit = count === undefined ? 8 : Number(count);
const timeoutMs = 30_000;
const profile = path.join(os.homedir(), "pi-firefox", "profile");
const binary = process.env.PI_FIREFOX_BIN || "/usr/bin/firefox";
let ff;

function fail(message) {
	console.log(JSON.stringify({ error: message }));
	process.exit(1);
}

function httpUrl(input) {
	if (!URL.canParse(input)) return false;
	const url = new URL(input);
	return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
}

if (!subject?.trim() || !["fetch", "search"].includes(mode) || extra.length ||
	(flag !== undefined && (mode !== "search" || flag !== "--limit" || !count)) ||
	!Number.isInteger(limit) || limit < 1 || limit > 20) {
	fail("Usage: browserfetch.mjs fetch <url> | search <query> [--limit 1..20]");
}
const target = mode === "fetch" ? subject :
	(process.env.BROWSERFETCH_SEARCH_URL || "https://cn.bing.com/search?q=") + encodeURIComponent(subject);
if (!httpUrl(target)) fail("Expected an HTTP(S) URL without embedded credentials");
if (process.env.PI_FIREFOX_HEADED !== "1" || process.env.PI_FIREFOX_PROFILE !== profile || process.env.MOZ_HEADLESS) {
	fail("Require PI_FIREFOX_HEADED=1 and PI_FIREFOX_PROFILE=$HOME/pi-firefox/profile; no headless fallback");
}
try {
	if (fs.realpathSync(profile) !== profile || !fs.lstatSync(path.join(profile, "prefs.js")).isFile()) {
		fail("Expected an existing dedicated Firefox profile, not a symlink");
	}
	// Firefox is the lock authority. Never remove a lock or substitute a different profile.
	if (fs.readdirSync(profile).some(name => name === "lock" || name === "parent.lock")) {
		fail("Dedicated Firefox profile is busy; retry later");
	}
} catch {
	fail("Dedicated Firefox profile unavailable; initialize ~/pi-firefox/profile first");
}

// Keep proxy routing without rewriting user.js in a persistent profile.
function capabilities() {
	const value = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
	if (!value) return {};
	if (!httpUrl(value)) fail("Firefox requires an HTTP proxy without embedded credentials");
	const { hostname, port, protocol } = new URL(value);
	const endpoint = hostname + ":" + (port || (protocol === "https:" ? "443" : "80"));
	const noProxy = (process.env.NO_PROXY || process.env.no_proxy || "localhost,127.0.0.1")
		.split(",").map(item => item.trim()).filter(Boolean);
	return { alwaysMatch: { proxy: { proxyType: "manual", httpProxy: endpoint, sslProxy: endpoint, noProxy } } };
}

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const port = server.address().port;
			server.close(() => resolve(port));
		});
	});
}

// Only close the child we launched. Firefox owns its profile and lock files.
process.on("exit", () => {
	if (ff?.pid && ff.exitCode === null && ff.signalCode === null) ff.kill("SIGTERM");
});
process.on("SIGTERM", () => process.exit(143));
process.on("SIGINT", () => process.exit(130));
const hardTimer = setTimeout(() => fail("Firefox operation timed out"), timeoutMs);

async function launch() {
	const port = await freePort();
	ff = spawn(binary, ["-no-remote", "-profile", profile, "--remote-debugging-port", String(port)],
		{ stdio: ["ignore", "pipe", "pipe"] });
	ff.once("error", () => fail("Could not start Firefox; check PI_FIREFOX_BIN"));
	let ready = false;
	let banner = "";
	const listen = data => {
		if (ready) return;
		banner = (banner + data.toString()).slice(-2048);
		ready = banner.includes(`ws://127.0.0.1:${port}`) || banner.includes(`ws://localhost:${port}`);
	};
	ff.stdout.on("data", listen);
	ff.stderr.on("data", listen);
	while (!ready) {
		if (ff.exitCode !== null || ff.signalCode !== null) fail("Firefox exited before BiDi was ready");
		await sleep(100);
	}
	const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", reject, { once: true });
	});
	return ws;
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
				if (++stable >= 2 && httpUrl(state.url)) return;
			} else {
				stable = 0;
			}
			lastLen = state.len;
		}
		await sleep(400);
	}
	fail("No stable page; verify the page in the dedicated Firefox profile");
}

const EXTRACT = `JSON.stringify((() => {
	const pick = document.querySelector("article") || document.querySelector("main") || document.querySelector('[role="main"]') || document.body;
	const text = pick ? pick.innerText || "" : "";
	return { url: location.href, title: document.title, content: text.replace(/\\n{3,}/g, "\\n\\n").trim() };
})())`;

const SEARCH_JS = `JSON.stringify((() => {
	const items = [];
	const seen = new Set();
	const push = (a, snippet) => {
		if (!a) return;
		const href = a.href || "";
		const title = (a.innerText || a.textContent || "").trim();
		if (!/^https?:/i.test(href) || !title || seen.has(href)) return;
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

try {
	const options = capabilities();
	const ws = await launch();
	const { send } = makeClient(ws);
	await send("session.new", { capabilities: options });
	// A failed navigation must never extract a restored tab from the persistent profile.
	const { context } = await send("browsingContext.create", { type: "tab" });
	await send("browsingContext.navigate", { context, url: target, wait: "interactive" });
	await waitForContent(send, context);
	const page = await evaluate(send, context, mode === "fetch" ? EXTRACT : SEARCH_JS);
	if (!httpUrl(page?.url) || CHALLENGE.test(page?.title)) fail("Unexpected page; verify in Firefox");
	if (mode === "fetch" && !page.content) fail("Page yielded no text");
	const result = mode === "search" ? { hits: page.hits.filter(hit => httpUrl(hit.url)).slice(0, limit) } : page;
	await send("browsingContext.close", { context });
	await send("browser.close", {}, 1500).catch(() => {});
	ws.close();
	// Wait for large pipe writes; do not wait indefinitely for the browser to exit.
	process.stdout.write(JSON.stringify(result) + "\n", () => {
		clearTimeout(hardTimer);
		process.exit(0);
	});
} catch {
	// Do not echo protocol errors, URL arguments or browser stderr into a session.
	fail("Firefox navigation or extraction failed; check the dedicated profile and page");
}
