// C18 tests installed public entry points, never sibling sources or CI's extracted samples.
import assert from "node:assert/strict";
import fs from "node:fs";
import { findPackageJSON } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PI_MCP = "@earendil-works/pi-mcp";
// MCP-001 migration inputs. Don't let a newer client's defaults silently shrink coverage.
const revisions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

function installedEntry(file, name, variable) {
	assert(path.isAbsolute(file), `${variable} must be an absolute path`);
	const real = fs.realpathSync(file);
	assert(fs.statSync(real).isFile(), `${variable}: not a file`);
	const manifest = findPackageJSON(pathToFileURL(real));
	const suffix = path.join(path.sep, "node_modules", name, "package.json");
	assert(manifest?.endsWith(suffix), `${variable}: expected installed ${name}`);
	const pkg = JSON.parse(fs.readFileSync(manifest, "utf8"));
	assert.equal(pkg.name, name, `${variable}: wrong package`);
	assert(pkg.version, `${variable}: missing package version`);
	const entry = name === PI_MCP ? (pkg.exports?.["."]?.import ?? pkg.main) : pkg.bin?.["wechat-gateway"];
	assert(entry && path.resolve(path.dirname(manifest), entry) === real, `${variable}: not the public entry of ${name}`);
	fs.accessSync(real, name === PI_MCP ? fs.constants.R_OK : fs.constants.X_OK);
	return { file, version: pkg.version };
}

function clientEntry(override) {
	if (override !== undefined) return override;
	try {
		return fileURLToPath(import.meta.resolve(PI_MCP));
	} catch (error) {
		if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
	}
}

function gatewayBin(root, env) {
	if (env.WECHAT_MCP_TEST_BIN !== undefined) return env.WECHAT_MCP_TEST_BIN;
	const dirs = [path.join(root, "node_modules/.bin"), ...(env.PATH ?? "").split(path.delimiter)];
	return dirs.filter(path.isAbsolute).map(dir => path.join(dir, "wechat-gateway"))
		.find(file => fs.lstatSync(file, { throwIfNoEntry: false }));
}

async function exercise(client, transport, state, requested) {
	const slug = "c18";
	const now = new Date();
	const queue = path.join(state, "inbox-queue", slug);
	const file = `${now.getTime()}-1.json`;
	fs.mkdirSync(queue, { recursive: true });
	fs.writeFileSync(path.join(queue, file), JSON.stringify({ slug, text: "c18-probe", sentAt: now, arrivedAt: now }));

	const hello = await client.connect(transport);
	// Pi can accept a different supported version. That is not evidence for the requested one.
	if (requested) assert.equal(hello.protocolVersion, requested, `negotiated ${hello.protocolVersion}`);
	assert(hello.capabilities.tools, "server did not advertise tools");
	const options = { signal: AbortSignal.timeout(10_000) };
	const tools = await client.listTools(options);
	const inputs = {
		wechat_pull: ["limit", "slug"],
		wechat_send: ["file", "files", "pid", "priority", "reply", "slug", "text"],
		wechat_status: [],
	};
	assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(inputs));
	for (const { name, inputSchema } of tools) {
		assert.equal(inputSchema.type, "object", name);
		assert.deepEqual(Object.keys(inputSchema.properties).sort(), inputs[name], name);
	}
	assert(fs.existsSync(path.join(queue, file)), "discovery claimed the message");

	// A schema-valid but empty message must be a business error, not an enqueue or disconnect.
	const invalid = await client.callTool("wechat_send", { slug, text: " " }, options);
	assert.equal(invalid.isError, true, "empty send did not return isError");
	assert.equal(invalid.content[0]?.type, "text");
	assert.match(invalid.content[0].text, /text/);
	const outbox = path.join(state, "outbox");
	assert(!fs.existsSync(outbox) || !fs.readdirSync(outbox).length, "unexpected outbox entry");

	const pull = await client.callTool("wechat_pull", { slug, limit: 1 }, options);
	assert(!pull.isError, "wechat_pull failed after business error");
	assert.equal(pull.content[0]?.type, "text");
	assert.match(pull.content[0].text, /c18-probe/);
	const { pulled, remaining, messages } = pull.structuredContent;
	assert.equal(pulled, 1);
	assert.equal(remaining, 0);
	assert.equal(messages.length, 1);
	assert.equal(messages[0].slug, slug);
	assert.match(messages[0].text, /c18-probe/);
	assert.deepEqual(messages[0].attachments, []);
	assert(!fs.existsSync(path.join(queue, file)) && fs.existsSync(path.join(state, "inbox-queue-read", slug, file)), "message not claimed");
	return hello.protocolVersion;
}

async function session({ McpClient, StdioTransport }, bin, requested) {
	const client = new McpClient({
		name: "pi-plugins-c18", version: "1.0.0", requestTimeoutMs: 5_000,
		...(requested ? { protocolVersion: requested } : {}),
	});
	const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "contract-c18-"));
	const state = path.join(home, "state");
	try {
		const transport = new StdioTransport({
			command: bin, args: ["mcp"], cwd: home, inheritEnv: false,
			env: {
				HOME: home, TMPDIR: home, PATH: path.dirname(process.execPath),
				WECHAT_GATEWAY_STATE: state, WECHAT_GATEWAY_SYSTEMD: "off",
			},
		});
		let protocolError;
		client.onError(error => { protocolError ??= error; });
		try {
			const selected = await exercise(client, transport, state, requested);
			if (protocolError) throw protocolError;
			return selected;
		} finally {
			await client.close();
		}
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
}

export async function probeWechatMcp(root, env = process.env) {
	const bin = gatewayBin(root, env);
	const gateway = bin === undefined ? undefined : installedEntry(bin, "wechat-gateway-cli", "WECHAT_MCP_TEST_BIN");
	const entry = clientEntry(env.PI_MCP_TEST_ENTRY);
	if (entry === undefined) return { missing: "PI_MCP_TEST_ENTRY" };
	const pi = installedEntry(entry, PI_MCP, "PI_MCP_TEST_ENTRY");
	const api = await import(pathToFileURL(pi.file).href);
	assert(typeof api.McpClient === "function" && typeof api.StdioTransport === "function", "invalid Pi MCP entry");
	if (!gateway) return { missing: "WECHAT_MCP_TEST_BIN" };

	const results = [];
	for (const requested of [undefined, ...revisions]) {
		try {
			const selected = await session(api, gateway.file, requested);
			results.push(requested ? selected : `default→${selected}`);
		} catch (error) {
			throw new Error(`${requested ?? "default"}: ${error.message}`, { cause: error });
		}
	}
	return { evidence: `pi-mcp@${pi.version} → wechat-gateway-cli@${gateway.version} [${results.join(", ")}] tools=3 send:isError pull=1` };
}
