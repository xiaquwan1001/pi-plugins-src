#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * Standalone CLI for the web-search provider registry.
 *
 *   websearch providers
 *   websearch test [provider]
 *   websearch search "query" [--provider firecrawl] [--limit 5] [--no-content]
 *   websearch fetch https://example.com/article [--provider exa]
 *   websearch key <provider> <key>
 *   websearch zone <provider> <zone>
 *   websearch default <provider|auto>
 *
 * It reuses the exact same provider adapters as the pi extension (curl based).
 */
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnExec } from "./exec.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..", "src");

/** 统一退出码（与 mailbox-send / wechat 同口径）：0 = 成功（正常返回）。 */
const EXIT_USAGE = 2; // 用法错误：未知命令/provider、缺参数
const EXIT_PRECOND = 3; // 前置不满足：没有可用 provider、缺 key/zone
const EXIT_ENV = 4; // 环境不可用：Node 无内置 TypeScript 支持、网络不可用、全部后端失败
const EXIT_CONFIG = 78; // 配置非法：JSON 配置文件解析失败

/** 本包源码是 .ts：注册「擦类型」loader（见 ts-strip-loader.mjs），之后用原生 import() 载入。 */
try {
	register("./ts-strip-loader.mjs", import.meta.url);
} catch (error) {
	// 有的发行版 Node 编译时关掉了 TypeScript 支持（如 Debian/Ubuntu 的 /usr/bin/node 报 ERR_NO_TYPESCRIPT），
	// 官方二进制与 fnm/pi 自带 Node 都有。这里把原因说清楚，不吞掉退出码。
	if (error?.code === "ERR_NO_TYPESCRIPT" || /TypeScript support/.test(String(error?.message))) {
		console.error(
			"websearch: this Node build has no built-in TypeScript support (ERR_NO_TYPESCRIPT).\n" +
				"Run it with an official Node build (nodejs.org / fnm / pi's bundled node), or point the command at one.\n" +
				`current executable: ${process.execPath} (${process.version})`,
		);
		process.exit(EXIT_ENV);
	}
	console.error(`websearch: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(EXIT_ENV);
}

const loadSource = (name) => import(pathToFileURL(join(SRC, name)).href);

const { getProvider, providers } = await loadSource("providers.ts");
const { loadConfig, resolveRuntime, saveCredential, setDefaultProvider, invalidConfigFiles, GLOBAL_CONFIG_PATH, GLOBAL_ENV_PATH } = await loadSource("config.ts");
const { fetchCandidates, fetchOnce, formatHits, providerSummary, searchCandidates, searchOnce, truncate } = await loadSource("client.ts");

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
const CWD = process.cwd();
const brokenConfig = invalidConfigFiles(CWD);
if (brokenConfig.length > 0) {
	console.error(`websearch: invalid JSON config: ${brokenConfig.join(", ")}\nFix or remove the file; see ${GLOBAL_ENV_PATH} for the env-file alternative.`);
	process.exit(EXIT_CONFIG);
}
const config = loadConfig(CWD);
const timeoutMs = config.timeoutMs ?? 60_000;
const maxContentChars = config.maxContentChars ?? 20_000;

/**
 * 未知 provider 一律在这里挡掉：`saveCredential` 对未知 id 是 `throw`（栈 + 退出码 1），
 * README 的退出码表承诺的是「一行错误 + 2」，而且不能先写文件再发现写错了。
 * `allowAuto` 只给 `default` 用：`auto` 不是 provider，但是合法的默认值。
 */
function requireProvider(providerId, usage, { allowAuto = false } = {}) {
	if (allowAuto && providerId === "auto") return;
	if (!getProvider(providerId)) {
		console.error(`Unknown provider "${providerId}". ${usage}`);
		process.exit(EXIT_USAGE);
	}
}

/** 凭据写入失败（provider 没有该环境变量、磁盘不可写）按用法错误报，不把栈甩给用户。 */
async function saveAndReport(providerId, kind, value) {
	let saved;
	try {
		saved = await saveCredential(providerId, kind, value);
	} catch (error) {
		console.error(`websearch: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(EXIT_USAGE);
	}
	console.log(`Saved ${saved.varName} to ${saved.path}`);
}

async function printProviders() {
	const runtimes = await Promise.all(providers.map((provider) => resolveRuntime(provider.id, config)));
	for (const [index, provider] of providers.entries()) console.log(providerSummary(provider, runtimes[index]));
	console.log(`\ndefault:  ${config.defaultProvider ?? "auto"}\nenv file: ${GLOBAL_ENV_PATH}\njson:     ${GLOBAL_CONFIG_PATH}`);
}

async function runTest(only) {
	const targets = only ? providers.filter((p) => p.id === only) : providers;
	if (targets.length === 0) {
		console.error(`Unknown provider "${only}".`);
		process.exit(EXIT_USAGE);
	}
	for (const provider of targets) {
		const runtime = await resolveRuntime(provider.id, config);
		if (!provider.configured(runtime)) {
			console.log(`✗ ${provider.id}: not configured — needs ${provider.requirement(runtime) ?? "credentials"}`);
			continue;
		}
		if (!provider.capabilities.search) {
			console.log(`• ${provider.id}: configured (no search capability to test)`);
			continue;
		}
		try {
			const parsed = await searchOnce(spawnExec, provider, runtime, "hello world", 1, false, timeoutMs);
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
		candidates = [{ provider, runtime: await resolveRuntime(provider.id, config) }];
	} else {
		candidates = await searchCandidates(config);
	}
	if (candidates.length === 0) {
		console.error(`No provider configured. Set a key in ${GLOBAL_CONFIG_PATH} or use env vars.`);
		process.exit(EXIT_PRECOND);
	}

	const attempts = [];
	for (const candidate of candidates) {
		try {
			const parsed = await searchOnce(spawnExec, candidate.provider, candidate.runtime, query, limit, includeContent, timeoutMs);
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
	process.exit(EXIT_ENV);
}

async function runFetch(url, flags) {
	if (!/^https?:\/\//i.test(url)) {
		console.error(`fetch expects an absolute http(s) URL, got: ${url}`);
		process.exit(EXIT_USAGE);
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
			process.exit(EXIT_USAGE);
		}
		candidates = [{ provider, runtime: await resolveRuntime(provider.id, config) }];
	} else {
		candidates = await fetchCandidates(config);
	}
	if (candidates.length === 0) {
		console.error("No provider with extraction support is configured.");
		process.exit(EXIT_PRECOND);
	}
	const attempts = [];
	for (const candidate of candidates) {
		try {
			const parsed = await fetchOnce(spawnExec, candidate.provider, candidate.runtime, url, timeoutMs);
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
	process.exit(EXIT_ENV);
}

function help() {
	console.log(`websearch — thin multi-provider web search / fetch (curl based)

Usage:
  websearch providers
  websearch test [provider]
  websearch search "query" [--provider <id>] [--limit <n>] [--no-content]
  websearch fetch <url> [--provider <id>]
  websearch key <provider> <key>     (system keyring; falls back to ${GLOBAL_ENV_PATH})
  websearch zone <provider> <zone>   (Bright Data SERP zone; same store as key)
  websearch default <provider|auto>

Providers: ${providers.map((p) => p.id).join(", ")}
Env file:  ${GLOBAL_ENV_PATH}
JSON:      ${GLOBAL_CONFIG_PATH}
Env keys:  FIRECRAWL_API_KEY, BRAVE_API_KEY, EXA_API_KEY, TAVILY_API_KEY, BRIGHTDATA_API_KEY+BRIGHTDATA_ZONE, ANYSEARCH_API_KEY

Exit codes: 0 ok / 2 usage / 3 precondition (no provider or missing key) / 4 environment (network down, all backends failed) / 78 invalid config`);
}

if (command === "providers") await printProviders();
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
} else if (command === "key" || command === "zone") {
	const providerId = positional[1]?.toLowerCase();
	const value = positional[2];
	if (!providerId || !value) {
		console.error(`Usage: websearch ${command} <provider> <${command}>`);
		process.exit(EXIT_USAGE);
	}
	requireProvider(providerId, `Providers: ${providers.map((p) => p.id).join(", ")}`);
	await saveAndReport(providerId, command === "key" ? "key" : "zone", value);
} else if (command === "default") {
	const providerId = positional[1]?.toLowerCase();
	if (!providerId) {
		console.error("Usage: websearch default <provider|auto>");
		process.exit(EXIT_USAGE);
	}
	requireProvider(providerId, `Providers: auto, ${providers.map((p) => p.id).join(", ")}`, { allowAuto: true });
	console.log(`Default set to ${providerId} (${setDefaultProvider(providerId)})`);
} else if (command === "help" || flags.help) help();
else {
	console.error(`Unknown command "${command}".`);
	help();
	process.exit(EXIT_USAGE);
}
