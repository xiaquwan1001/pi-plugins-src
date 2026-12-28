/**
 * 测试夹：临时 HOME / agentDir / mailbox / hub 配置 + 本地假 hub。
 *
 * 铁律（PLAN §7 验收）：不碰真实 `~/.pi/agent`、不碰真 hub 端口。所有 API 调用都显式传 `deps.env`，
 * CLI 用例把同一份 env 传给子进程；假 hub 一律 `127.0.0.1:0`。
 *
 * 假 hub 默认模拟**旧 hub**（只有 legacy `GET/POST /v1/handoff`）；当前 hub 主路径用例传
 * `{ generic: true }` 走 `GET/POST /v1/sessions` + `POST /v1/sessions/:id/prompt`。
 * 没有 `/v1/spawn`、没有 `DELETE`。
 */
import fs from "node:fs";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENV_KEYS = [
	"HOME",
	"PI_CODING_AGENT_DIR",
	"PI_MAILBOX_DIR",
	"PI_AUTO_AGENT_STATE",
	"PI_AUTO_STATE_DIR",
	"PI_HUB_URL",
	"PI_HUB_TOKEN",
	"PI_HUB_CONFIG_DIR",
	"PI_HUB",
	"PI_SPAWN_ALLOW_FILE",
	"PI_SPAWN_MAX_DEPTH",
	"PI_SPAWN_MAX_PEERS_PER_CWD",
	"PI_SPAWN_MAX_PER_HOUR",
	"PI_SESSION_SPAWN_DEPTH",
	"PI_SESSION_SPAWN",
	"PI_SESSION_SPAWN_SOURCE",
	"PI_SESSION_SPAWN_PARENT",
	"PI_SESSION_SPAWN_GOAL",
	"PI_MAILBOX_LABELS",
	"PI_BOOT",
	"PI_HUB_BOOT",
	"PI_BOOT_SESSION",
	"PI_BOOT_SESSION_ID",
];

/**
 * 起一个隔离根：`<tmp>/{home,agent,mailbox,hubcfg,auto}`，并返回可用作 `deps.env` 的干净 env
 * （显式清掉所有会影响本包的继承变量）。
 * @returns {{root:string, env:Record<string,string>, cleanup:()=>void}}
 */
export function makeIsolation() {
	const root = mkdtempSync(join(tmpdir(), "pi-peer-agent-test-"));
	const home = join(root, "home");
	for (const dir of ["home", "agent", "mailbox", "hubcfg", "auto"]) fs.mkdirSync(join(root, dir), { recursive: true });
	const env = {
		HOME: home,
		PI_CODING_AGENT_DIR: join(root, "agent"),
		PI_MAILBOX_DIR: join(root, "mailbox"),
		PI_AUTO_AGENT_STATE: join(root, "auto"),
		PI_HUB_CONFIG_DIR: join(root, "hubcfg"),
		PATH: process.env.PATH ?? "",
	};
	for (const key of ENV_KEYS) if (!(key in env)) delete env[key];
	return {
		root,
		env,
		cleanup() {
			rmSync(root, { recursive: true, force: true });
		},
	};
}

/**
 * 假 hub：默认旧 hub「hub handoff-r1」形状（`GET/POST /v1/handoff`）；`generic:true` 为当前 hub 通用面。
 *
 * @param {{
 *   probe?: ()=>Promise<{status:number, body:any}>|{status:number, body:any},
 *   handoff?: (body:any, ctx:{count:number})=>{status:number, body:any},
 *   nonJson?: (req:{method:string, path:string})=>{status:number, text:string}|null,
 *   generic?: boolean, // true = 实现通用 /v1/sessions + /v1/sessions/:id/prompt；默认 false 模拟旧 hub（legacy 回退用例显式用）
 * }} [opts]
 * @returns {Promise<{url:string, requests:Array<{method:string, path:string, body:any, auth:string}>, close:()=>Promise<void>}>}
 */
export async function startFakeHub(opts = {}) {
	/** @type {Array<{method:string, path:string, body:any, auth:string}>} */
	const requests = [];
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", async () => {
			let body = null;
			try {
				body = raw ? JSON.parse(raw) : null;
			} catch {
				body = null;
			}
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const path = url.pathname;
			const send = (status, payload) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(payload));
			};
			// 默认旧 hub：通用端点 404（不计入请求记录，保持 legacy 用例的旧请求序列断言不变）
			if (!opts.generic && path.startsWith("/v1/sessions")) {
				return send(404, { error: { code: "not_found", message: `no route ${path}` } });
			}
			requests.push({ method: req.method ?? "", path, body, auth: String(req.headers.authorization ?? "") });
			const plain = opts.nonJson?.({ method: req.method ?? "", path });
			if (plain) {
				res.writeHead(plain.status, { "content-type": "text/html" });
				res.end(plain.text);
				return;
			}
			if (req.method === "GET" && path === "/v1/sessions") {
				const out = opts.list ? await opts.list() : { status: 200, body: { sessions: [], total: 0, truncated: false, live: true } };
				return send(out.status, out.body);
			}
			if (req.method === "POST" && path === "/v1/sessions") {
				const out = opts.create ? await opts.create(body) : { status: 201, body: { session: { id: "sess-1", pid: 4242, cwd: body?.cwd }, boot: false } };
				return send(out.status, out.body);
			}
			if (req.method === "POST" && /^\/v1\/sessions\/[^/]+\/prompt$/.test(path)) {
				const id = decodeURIComponent(path.split("/")[3]);
				const out = opts.prompt ? await opts.prompt(body, { id }) : { status: 200, body: { disposition: "steered", claimed: true } };
				return send(out.status, out.body);
			}
			if (req.method === "POST" && /^\/v1\/sessions\/[^/]+\/abort$/.test(path)) {
				const out = opts.abort ? await opts.abort(body) : { status: 200, body: { ok: true } };
				return send(out.status, out.body);
			}
			if (req.method === "GET" && path === "/v1/handoff") {
				const out = opts.probe ? await opts.probe() : { status: 200, body: { available: true, provider: "hub", mode: "rpc" } };
				return send(out.status, out.body);
			}
			if (req.method === "POST" && path === "/v1/handoff") {
				const count = requests.filter((request) => request.method === "POST" && request.path === "/v1/handoff").length;
				const out = opts.handoff ? await opts.handoff(body, { count }) : { status: 201, body: { id: "sess-1", pid: 4242 } };
				return send(out.status, out.body);
			}
			return send(404, { error: { code: "not_found", message: `no route ${path}` } });
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		async close() {
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

/**
 * 拿一个当前**没有进程监听**的端口（先听再关）：hub 不可达用例用它。
 * @returns {Promise<string>}
 */
export async function closedHubUrl() {
	const server = http.createServer(() => {});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	await new Promise((resolve) => server.close(resolve));
	return `http://127.0.0.1:${port}`;
}

/**
 * 读审计行（JSONL）。
 * @param {Record<string,string>} env
 * @returns {Array<Record<string, any>>}
 */
export function readAudit(env) {
	const file = join(env.PI_CODING_AGENT_DIR, "state", "session-spawn", "audit.log");
	try {
		return fs
			.readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch {
		return [];
	}
}

/**
 * 读 ledger 记录文件。
 * @param {Record<string,string>} env
 * @returns {string[]}
 */
export function ledgerFiles(env) {
	const dir = join(env.PI_CODING_AGENT_DIR, "state", "session-spawn", "spawns");
	try {
		return fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return [];
	}
}

/**
 * 一条够长的 brief（hub handoff 的下限是 40 字符，用例里别到处写重复的长句）。
 * @param {string} [subject]
 * @returns {string}
 */
export function longBrief(subject = "the thing") {
	return `Do ${subject} in this project. Read the plan first, then make the smallest correct change and verify it.`;
}
