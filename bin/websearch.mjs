#!/usr/bin/env node
/**
 * Standalone CLI for the web-search provider registry.
 *
 *   websearch providers
 *   websearch test [provider]
 *   websearch search "query" [--provider firecrawl] [--limit 5] [--no-content]
 *   websearch fetch https://example.com/article [--provider exa]
 *
 * It reuses the exact same provider adapters as the pi extension (curl based).
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..");

function resolveJiti() {
	try {
		return require.resolve("jiti");
	} catch {
		/* fall through */
	}
	try {
		const piPkg = require.resolve("@earendil-works/pi-coding-agent/package.json");
		return require.resolve("jiti", { paths: [dirname(piPkg)] });
	} catch {
		return undefined;
	}
}

const jitiPath = resolveJiti();
if (!jitiPath) {
	console.error("jiti is required to run the CLI. Install it with: npm install jiti");
	process.exit(1);
}
const { createJiti } = require(jitiPath);
const jiti = createJiti(import.meta.url);

const { getProvider, providers } = await jiti.import(join(SRC, "providers.ts"));
const { loadConfig, resolveRuntime, saveCredential, setDefaultProvider, GLOBAL_CONFIG_PATH, GLOBAL_ENV_PATH } = await jiti.import(join(SRC, "config.ts"));
const { fetchCandidates, fetchOnce, formatHits, providerSummary, searchCandidates, searchOnce, truncate } = await jiti.import(join(SRC, "client.ts"));

function exec(command, args, options = {}) {
	return new Promise((resolve) => {
		const proc = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let killed = false;
		let timer;
		const kill = () => {
			if (!killed) {
				killed = true;
				proc.kill("SIGTERM");
			}
		};
		if (options.signal) {
			if (options.signal.aborted) kill();
			else options.signal.addEventListener("abort", kill, { once: true });
		}
		if (options.timeout) timer = setTimeout(kill, options.timeout);
		proc.stdout.on("data", (d) => (stdout += d));
		proc.stderr.on("data", (d) => (stderr += d));
		proc.on("close", (code) => {
			if (timer) clearTimeout(timer);
			resolve({ stdout, stderr, code: code ?? 0, killed });
		});
	});
}

function parseArgs(argv) {
	const positional = [];
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg.startsWith("--")) {
			const key = arg.slice(2);
			if (key === "no-content") flags.content = false;
			else if (key === "help") flags.help = true;
			else {
				flags[key] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
			}
		} else {
			positional.push(arg);
		}
	}
	return { positional, flags };
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const command = (positional[0] ?? "providers").toLowerCase();
const config = loadConfig(process.cwd());
const timeoutMs = config.timeoutMs ?? 60_000;
const maxContentChars = config.maxContentChars ?? 20_000;

/** 退出码约定（与 mailbox-send 同风格）：0 成功；1 运行期失败（网络/凭据/全部后端失败）；2 用法错误。 */
const EXIT_ERROR = 1;
const EXIT_USAGE = 2;

function printProviders() {
	for (const provider of providers) console.log(providerSummary(provider, resolveRuntime(provider.id, config)));
	console.log(`\ndefault:  ${config.defaultProvider ?? "auto"}\nenv file: ${GLOBAL_ENV_PATH}\njson:     ${GLOBAL_CONFIG_PATH}`);
}

async function runTest(only) {
	const targets = only ? providers.filter((p) => p.id === only) : providers;
	if (targets.length === 0) {
		console.error(`Unknown provider "${only}".`);
		process.exit(EXIT_USAGE);
	}
	for (const provider of targets) {
		const runtime = resolveRuntime(provider.id, config);
		if (!provider.configured(runtime)) {
			console.log(`✗ ${provider.id}: not configured — needs ${provider.requirement(runtime) ?? "credentials"}`);
			continue;
		}
		if (!provider.capabilities.search) {
			console.log(`• ${provider.id}: configured (no search capability to test)`);
			continue;
		}
		try {
			const parsed = await searchOnce(exec, provider, runtime, "hello world", 1, false, timeoutMs);
			console.log(`✓ ${provider.id}: OK in ${parsed.ms}ms (${parsed.hits.length} hit)`);
		} catch (error) {
			console.log(`✗ ${provider.id}: ${error.message}`);
		}
	}
}

async function runSearch(query, flags) {
	const limit = Math.max(1, Math.min(Number(flags.limit ?? 5) || 5, 25));
	const includeContent = flags.content !== false;
	const requested = String(flags.provider ?? config.defaultProvider ?? "auto").toLowerCase();

	let candidates;
	if (requested !== "auto") {
		const provider = getProvider(requested);
		if (!provider) {
			console.error(`Unknown provider "${requested}".`);
			process.exit(EXIT_USAGE);
		}
		candidates = [{ provider, runtime: resolveRuntime(provider.id, config) }];
	} else {
		candidates = searchCandidates(config);
	}
	if (candidates.length === 0) {
		console.error(`No provider configured. Set a key in ${GLOBAL_CONFIG_PATH} or use env vars.`);
		process.exit(EXIT_ERROR);
	}

	const attempts = [];
	for (const candidate of candidates) {
		try {
			const parsed = await searchOnce(exec, candidate.provider, candidate.runtime, query, limit, includeContent, timeoutMs);
			attempts.push(`${parsed.label}: ${parsed.hits.length} result(s) in ${parsed.ms}ms`);
			if (parsed.hits.length === 0 && candidates.length > 1) continue;
			console.log(`Provider: ${parsed.label} | query: ${JSON.stringify(query)} | ${parsed.hits.length} result(s) | ${parsed.ms}ms`);
			if (parsed.note) console.log(`Note: ${parsed.note}`);
			console.log("");
			console.log(formatHits(parsed.hits, maxContentChars));
			if (attempts.length > 1) console.log(`\nattempts: ${attempts.join(" | ")}`);
			return;
		} catch (error) {
			attempts.push(`${candidate.provider.id}✗ ${error.message}`);
		}
	}
	console.error(`All providers failed:\n${attempts.map((a) => `- ${a}`).join("\n")}`);
	process.exit(EXIT_ERROR);
}

async function runFetch(url, flags) {
	if (!/^https?:\/\//i.test(url)) {
		console.error(`fetch expects an absolute http(s) URL, got: ${url}`);
		process.exit(EXIT_ERROR);
	}
	const requested = String(flags.provider ?? config.defaultProvider ?? "auto").toLowerCase();
	let candidates;
	if (requested !== "auto") {
		const provider = getProvider(requested);
		if (!provider) {
			console.error(`Unknown provider "${requested}".`);
			process.exit(EXIT_USAGE);
		}
		if (!provider.capabilities.fetch) {
			console.error(`${provider.label} does not support content extraction.`);
			process.exit(EXIT_ERROR);
		}
		candidates = [{ provider, runtime: resolveRuntime(provider.id, config) }];
	} else {
		candidates = fetchCandidates(config);
	}
	if (candidates.length === 0) {
		console.error("No provider with extraction support is configured.");
		process.exit(EXIT_ERROR);
	}
	const attempts = [];
	for (const candidate of candidates) {
		try {
			const parsed = await fetchOnce(exec, candidate.provider, candidate.runtime, url, timeoutMs);
			attempts.push(`${parsed.label}: ${parsed.ms}ms`);
			console.log(`Provider: ${parsed.label} | ${parsed.url || url}${parsed.title ? `\nTitle: ${parsed.title}` : ""}\n`);
			console.log(truncate(parsed.content, maxContentChars));
			if (attempts.length > 1) console.log(`\nattempts: ${attempts.join(" | ")}`);
			return;
		} catch (error) {
			attempts.push(`${candidate.provider.id}✗ ${error.message}`);
		}
	}
	console.error(`All providers failed to fetch ${url}:\n${attempts.map((a) => `- ${a}`).join("\n")}`);
	process.exit(EXIT_ERROR);
}

function help() {
	console.log(`websearch — thin multi-provider web search / fetch (curl based)

Usage:
  websearch providers
  websearch test [provider]
  websearch search "query" [--provider <id>] [--limit <n>] [--no-content]
  websearch fetch <url> [--provider <id>]
  websearch key <provider> <key>     (system keyring; falls back to ${GLOBAL_ENV_PATH})
  websearch default <provider|auto>

Providers: ${providers.map((p) => p.id).join(", ")}
Env file:  ${GLOBAL_ENV_PATH}
JSON:      ${GLOBAL_CONFIG_PATH}
Env keys:  FIRECRAWL_API_KEY, BRAVE_API_KEY, EXA_API_KEY, TAVILY_API_KEY, BRIGHTDATA_API_KEY+BRIGHTDATA_ZONE, ANYSEARCH_API_KEY

Exit codes: 0 ok / 1 runtime failure (network, credentials, all providers failed) / 2 usage error`);
}

if (command === "providers") printProviders();
else if (command === "test") await runTest(positional[1]?.toLowerCase());
else if (command === "search") {
	if (!positional[1]) {
		console.error('Usage: websearch search "query"');
		process.exit(EXIT_USAGE);
	}
	await runSearch(positional.slice(1).join(" "), flags);
} else if (command === "fetch") {
	if (!positional[1]) {
		console.error("Usage: websearch fetch <url>");
		process.exit(EXIT_USAGE);
	}
	await runFetch(positional[1], flags);
} else if (command === "key") {
	const providerId = positional[1]?.toLowerCase();
	const key = positional[2];
	if (!providerId || !key) {
		console.error("Usage: websearch key <provider> <key>");
		process.exit(EXIT_USAGE);
	}
	const saved = saveCredential(providerId, "key", key);
	console.log(`Saved ${saved.varName} to ${saved.path}`);
} else if (command === "default") {
	const providerId = positional[1]?.toLowerCase();
	if (!providerId) {
		console.error("Usage: websearch default <provider|auto>");
		process.exit(EXIT_USAGE);
	}
	console.log(`Default set to ${providerId} (${setDefaultProvider(providerId)})`);
} else if (command === "help" || flags.help) help();
else {
	console.error(`Unknown command "${command}".`);
	help();
	process.exit(EXIT_USAGE);
}
