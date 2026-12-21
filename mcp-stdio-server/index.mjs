/**
 * mcp-stdio-server —— pi 的两个 stdio MCP server（`pi-wechat-gateway`、`web-search`）共用的骨架：
 * 换行分帧、JSON-RPC 2.0 错误码表、`initialize` / `ping` / `tools/list` / `tools/call` 分发。
 *
 * 为什么单独成包：这套 framing + 错误码 + 分发原先在两个 bin 里各写一遍（两边用例数还不一样，
 * 薄的那边正好是改动最容易漏测的），协议一变就要改两处。
 *
 * **协议版本表不进这里**：它是 MCP 客户端（`@earendil-works/pi-mcp`）的事实，由各 server 自己持有常量、
 * 由 `tests/contracts/contract-check.mjs` 的 C18 与 pi-mcp 对拍。本包零宿主 import —— standalone bin
 * 里宿主包不可假定存在，所以版本由调用方传进来（`protocolVersions`）。
 *
 * 口径：
 *   - 分帧 = 换行分隔的 JSON-RPC 2.0（`dist/transports/lines.js`：按 `\n` 切、容忍 `\r`），不是 LSP 的
 *     `Content-Length` 头；stdout 上除了协议一行都不能有，诊断走 `log`（默认 stderr）。
 *   - 行帧按到达顺序切分，请求**并行**处理（客户端会并行发 tools/call），响应顺序不保证。
 *   - 取消：`notifications/cancelled` 的 `params.requestId` 命中在途请求时 abort 它的 `AbortController`，
 *     `callTool` 的 `io.signal` 就是那个 signal（工具自己决定怎么停）。取消后**仍回一条包**：
 *     客户端已经不等了的话多一条无害，而不回包会让「一个请求恰好一条响应」不成立。
 *   - 输入流报错（客户端崩了 / 管道断了）不往外抛：不再读，但把已收到的帧与在途请求结算完。
 *   - 工具层失败（模型可纠正的）应由 `callTool` 包成 `{ content, isError: true }` 结果 —— 客户端会把它
 *     回给模型；`callTool` 真抛出才是协议级故障 ⇒ `-32603` 加一条 `log`。
 */
import { StringDecoder } from "node:string_decoder";

/**
 * JSON-RPC 2.0 标准错误码 + MCP 实际会用到的内部错误。键名与 `@earendil-works/pi-mcp` 的
 * `JSON_RPC_ERROR_CODES` 同名同值，两边对拍靠 contract-check C18（协议版本）与这里的人工一致。
 */
export const JSON_RPC_ERROR_CODES = Object.freeze({
	parseError: -32700,
	invalidRequest: -32600,
	methodNotFound: -32601,
	invalidParams: -32602,
	internalError: -32603,
});

/** 默认诊断通路：stderr（stdout 归协议）。 */
const stderrLog = (message) => {
	process.stderr.write(`${message}\n`);
};

const describeError = (error) => String(error instanceof Error ? error.message : error);

/**
 * MCP 工具结果：`content` 必填（客户端会拒没有 content 的 result）；`structuredContent` 只在有值时带；
 * `isError` 是工具层结果而不是协议错误（客户端回给模型，不会重连）。
 *
 * @param {string} text
 * @param {Record<string, unknown>} [structuredContent]
 * @param {boolean} [isError]
 * @returns {{ content: { type: "text", text: string }[], structuredContent?: Record<string, unknown>, isError?: true }}
 */
export function textResult(text, structuredContent, isError = false) {
	return {
		content: [{ type: "text", text }],
		...(structuredContent ? { structuredContent } : {}),
		...(isError ? { isError: true } : {}),
	};
}

/**
 * 造一个「一条 JSON-RPC 消息 → 一条响应」的分发器（通知返回 null）。
 *
 * 骨架只按 method 分发，**不认工具名**：未知工具、参数语义校验都归 `callTool`（两个 server 的回法不同，
 * 一个是 `isError` 结果、一个自己抛），骨架只保证 `name` 缺失 / `arguments` 不是对象这两个协议级判据。
 *
 * @param {{
 *   serverInfo: { name: string, version: string },
 *   protocolVersions: readonly string[],
 *   tools: readonly { name: string, description?: string, inputSchema: Record<string, unknown> }[],
 *   callTool: (name: string, args: Record<string, unknown>, io: {
 *     progressToken?: unknown,
 *     emit: (message: Record<string, unknown>) => void,
 *     signal: AbortSignal,
 *   }) => unknown,
 *   instructions?: string,
 *   log?: (message: string) => void,
 * }} options `protocolVersions` 第一项当「最新」（握手降级用）
 * @returns {(message: {
 *   jsonrpc?: "2.0", id?: string | number | null, method?: string, params?: Record<string, unknown>,
 * }, io?: { emit?: (message: Record<string, unknown>) => void }) => Promise<{
 *   jsonrpc: "2.0", id: string | number | null, result?: unknown, error?: { code: number, message: string },
 * } | null>}
 */
export function createRequestHandler(options) {
	const { serverInfo, protocolVersions, tools, callTool, instructions, log = stderrLog } = options;
	if (!Array.isArray(protocolVersions) || protocolVersions.length === 0) {
		throw new TypeError("mcp-stdio-server: protocolVersions 必须是非空数组（第一项当最新版本）");
	}
	const latest = protocolVersions[0];
	// 在途 tools/call 的取消句柄：`notifications/cancelled` 带的是**被取消请求的 id**，
	// 而通知自己没有 id，所以两边只能靠这张表碰头。
	const inflight = new Map();

	return async function handleRequest(message, io = {}) {
		const id = message.id ?? null;
		const method = typeof message.method === "string" ? message.method : "";
		const params = message.params ?? {};
		const reply = (result) => ({ jsonrpc: "2.0", id, result });
		const fail = (code, text) => ({ jsonrpc: "2.0", id, error: { code, message: text } });

		if (!method) return id === null ? null : fail(JSON_RPC_ERROR_CODES.invalidRequest, "缺少 method");

		if (method === "initialize") {
			const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
			return reply({
				// 客户端认得的版本原样回声，不认得就降级到最新：回一个它不认的版本会让握手直接失败
				protocolVersion: protocolVersions.includes(asked) ? asked : latest,
				capabilities: { tools: {} },
				serverInfo,
				...(instructions ? { instructions } : {}),
			});
		}
		if (method === "ping") return reply({});
		if (method === "tools/list") return reply({ tools });
		if (method === "tools/call") {
			const name = typeof params.name === "string" ? params.name : "";
			if (!name) return fail(JSON_RPC_ERROR_CODES.invalidParams, "tools/call 缺少 name");
			const args = params.arguments ?? {};
			if (typeof args !== "object" || args === null || Array.isArray(args)) {
				return fail(JSON_RPC_ERROR_CODES.invalidParams, "tools/call 的 arguments 必须是对象");
			}
			const controller = new AbortController();
			if (id !== null) inflight.set(id, controller);
			try {
				return reply(
					await callTool(name, args, {
						progressToken: params._meta?.progressToken,
						emit: io.emit ?? (() => {}),
						signal: controller.signal,
					}),
				);
			} catch (error) {
				log(`${serverInfo.name}: 工具 ${name} 抛出异常：${describeError(error)}`);
				return fail(JSON_RPC_ERROR_CODES.internalError, describeError(error));
			} finally {
				// 只删自己登记的那一条：同 id 重发时后一条覆盖前一条，不能把新请求的句柄顺手删了
				if (inflight.get(id) === controller) inflight.delete(id);
			}
		}

		if (method === "notifications/cancelled") {
			// 未知 requestId（已经回过包 / 客户端自己编的）就当没收到
			inflight.get(params.requestId)?.abort();
			return null;
		}

		// 通知（无 id，且不是 cancelled）：initialized / progress 回执之类，不需要回包
		if (id === null) return null;
		return fail(JSON_RPC_ERROR_CODES.methodNotFound, `不支持的方法：${method}`);
	};
}

/**
 * 跑 stdio 主循环：按换行读 `input`、按换行写 `output`；resolve 时输入流已结束（正常 EOF 或报错）、
 * 所有在途请求都回过包。
 *
 * @param {Parameters<typeof createRequestHandler>[0] & {
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 * }} options
 * @returns {Promise<void>}
 */
export async function serveStdio(options) {
	const { input = process.stdin, output = process.stdout, log = stderrLog, serverInfo } = options;
	const handleRequest = createRequestHandler(options);
	const send = (message) => {
		output.write(`${JSON.stringify(message)}\n`);
	};

	const inFlight = new Set();
	const dispatch = (line) => {
		if (!line.trim()) return;
		let message;
		try {
			message = JSON.parse(line);
		} catch (error) {
			send({ jsonrpc: "2.0", id: null, error: { code: JSON_RPC_ERROR_CODES.parseError, message: `JSON 解析失败：${describeError(error)}` } });
			return;
		}
		if (typeof message !== "object" || message === null || Array.isArray(message) || message.jsonrpc !== "2.0") {
			// 数组/标量/缺 jsonrpc：MCP stdio 只接单条 JSON-RPC 2.0 对象
			send({ jsonrpc: "2.0", id: message?.id ?? null, error: { code: JSON_RPC_ERROR_CODES.invalidRequest, message: "只接受单条 JSON-RPC 2.0 对象" } });
			return;
		}
		const work = handleRequest(message, { emit: send })
			.then((response) => {
				if (response) send(response);
			})
			.catch((error) => {
				log(`${serverInfo.name}: 分发失败：${describeError(error)}`);
				send({ jsonrpc: "2.0", id: message.id ?? null, error: { code: JSON_RPC_ERROR_CODES.internalError, message: describeError(error) } });
			})
			.finally(() => inFlight.delete(work));
		inFlight.add(work);
	};

	let buffer = "";
	// decoder 而不是 String(chunk)：一个汉字可能被切成两个 chunk，直接 toString 会得到两个替换符
	const decoder = new StringDecoder("utf8");
	try {
		for await (const chunk of input) {
			buffer += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
			for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
				const line = buffer.slice(0, at).replace(/\r$/, "");
				buffer = buffer.slice(at + 1);
				dispatch(line);
			}
		}
	} catch (error) {
		// 输入流报错（客户端崩了 / 管道断了）：不再往里读，但不把异常扔给调用方 ——
		// 已收到的帧跟在途请求还得结算，否则顶层 `await serveStdio()` 会带一个没人接的 rejection 退出。
		log(`${serverInfo.name}: 输入流中断：${describeError(error)}`);
	}
	buffer += decoder.end();
	// 关闭时残留的半条消息按一条消息处理：静默丢弃会让客户端一直等
	if (buffer.trim()) dispatch(buffer);
	await Promise.allSettled([...inFlight]);
}
