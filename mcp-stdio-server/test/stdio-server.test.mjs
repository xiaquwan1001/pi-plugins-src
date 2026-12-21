// mcp-stdio-server 自测：骨架的每条判据各一例 —— 握手版本协商、分发（-32601/-32602/-32603）、
// 分帧（坏 JSON -32700、非 JSON-RPC 2.0 -32600、CRLF、跨 chunk 的汉字边界）、两条通路（stdout 只走协议）。
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import test from "node:test";

import { JSON_RPC_ERROR_CODES, createRequestHandler, serveStdio, textResult } from "../index.mjs";

const TOOLS = [
	{
		name: "echo",
		description: "把 text 原样回显",
		inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	},
];

/** 一份最小 server 配置；callTool/log 按用例覆写。 */
const options = (overrides = {}) => ({
	serverInfo: { name: "test-server", version: "1.2.3" },
	protocolVersions: ["2025-11-25", "2025-06-18"],
	tools: TOOLS,
	callTool: (_name, args) => ({ content: [{ type: "text", text: String(args.text ?? "") }] }),
	...overrides,
});

const request = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, params });

/** 收 stdout 的假管道 + 收诊断的假 log。 */
function harness(overrides = {}) {
	const logs = [];
	const seen = [];
	const output = new Writable({
		write(chunk, _encoding, callback) {
			seen.push(...chunk.toString().split("\n").filter((line) => line.trim()));
			callback();
		},
	});
	const server = options({ ...overrides, log: (message) => logs.push(message) });
	const run = (chunks) => serveStdio({ ...server, input: Readable.from(chunks), output });
	/** 自己持有的 input 流：给「输入流报错」这类要主动 destroy 的用例。 */
	const runStream = (input) => serveStdio({ ...server, input, output });
	const messages = () => seen.map((line) => JSON.parse(line));
	const results = () => messages().filter((m) => m.id !== undefined && m.id !== null);
	return { run, runStream, messages, results, logs, seen };
}

test("错误码表：五个数字是协议事实（断言字面值，不是拿常量跟自己比）", () => {
	assert.deepEqual({ ...JSON_RPC_ERROR_CODES }, { parseError: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internalError: -32603 });
});

test("initialize：客户端认得的版本原样回声，带 capabilities/serverInfo/instructions", async () => {
	const handler = createRequestHandler(options({ instructions: "怎么说" }));
	const response = await handler(request("initialize", { protocolVersion: "2025-06-18" }));
	assert.equal(response.id, 1);
	assert.equal(response.result.protocolVersion, "2025-06-18");
	assert.deepEqual(Object.keys(response.result.capabilities), ["tools"]);
	assert.deepEqual(response.result.serverInfo, { name: "test-server", version: "1.2.3" });
	assert.equal(response.result.instructions, "怎么说");

	const quiet = await createRequestHandler(options())(request("initialize", {}));
	assert.equal(quiet.result.instructions, undefined, "没给 instructions 就不编一个");
});

test("initialize：不认的版本降级到 protocolVersions[0]，不是回一个客户端不支持的版本", async () => {
	const handler = createRequestHandler(options());
	const unknown = await handler(request("initialize", { protocolVersion: "1999-01-01" }));
	assert.equal(unknown.result.protocolVersion, "2025-11-25");
	const missing = await handler(request("initialize", {}));
	assert.equal(missing.result.protocolVersion, "2025-11-25");
});

test("分发：ping 回 {}；未知方法 -32601；通知（无 id）不回包；缺 method -32600", async () => {
	const handler = createRequestHandler(options());
	assert.deepEqual((await handler(request("ping"))).result, {});
	assert.equal((await handler(request("resources/list"))).error.code, -32601, "未知方法必须是 -32601（Method not found）");
	assert.equal(await handler({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
	assert.equal(await handler({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }), null);
	const missing = await handler({ jsonrpc: "2.0", id: 7 });
	assert.equal(missing.error.code, JSON_RPC_ERROR_CODES.invalidRequest);
	assert.equal(missing.id, 7);
});

test("tools/list：原样列出调用方给的 tools 表", async () => {
	const handler = createRequestHandler(options());
	const response = await handler(request("tools/list"));
	assert.deepEqual(response.result.tools, TOOLS);
});

test("tools/call 参数错误 -32602：缺 name / arguments 不是对象", async () => {
	let calls = 0;
	const handler = createRequestHandler(options({ callTool: () => (calls++, { content: [] }) }));
	for (const params of [{}, { name: "" }, { name: 5 }, { name: "echo", arguments: [] }, { name: "echo", arguments: "x" }]) {
		const response = await handler(request("tools/call", params));
		assert.equal(response.error?.code, -32602, `应回 -32602（Invalid params）：${JSON.stringify(params)}`);
	}
	assert.equal(calls, 0, "参数不合法时不该进 callTool");
});

test("tools/call：未知工具交给 callTool（骨架不替 server 定回法）", async () => {
	const handler = createRequestHandler(
		options({ callTool: (name) => ({ content: [{ type: "text", text: `未知工具：${name}` }], isError: true }) }),
	);
	const response = await handler(request("tools/call", { name: "nope", arguments: {} }));
	assert.equal(response.error, undefined);
	assert.equal(response.result.isError, true);
});

test("tools/call：callTool 抛出 = 协议级故障 -32603，且只打 log、不崩进程", async () => {
	const logs = [];
	const handler = createRequestHandler(
		options({
			callTool: () => {
				throw new Error("炸了");
			},
			log: (message) => logs.push(message),
		}),
	);
	const response = await handler(request("tools/call", { name: "echo", arguments: {} }));
	assert.equal(response.error.code, JSON_RPC_ERROR_CODES.internalError);
	assert.equal(response.error.message, "炸了");
	assert.equal(logs.length, 1);
	assert.match(logs[0], /test-server: 工具 echo 抛出异常：炸了/);
});

test("tools/call：_meta.progressToken 与 emit 透给 callTool，进度通知走 stdout", async () => {
	const env = harness({
		callTool: (_name, args, io) => {
			io.emit({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: io.progressToken, progress: 1 } });
			return { content: [{ type: "text", text: String(args.text) }] };
		},
	});
	await env.run([`${JSON.stringify({ ...request("tools/call", { name: "echo", arguments: { text: "hi" }, _meta: { progressToken: "tok" } }, 3) })}\n`]);
	const [notification, response] = env.messages();
	assert.equal(notification.method, "notifications/progress");
	assert.equal(notification.params.progressToken, "tok");
	assert.equal(response.id, 3);
	assert.equal(response.result.content[0].text, "hi");
});

test("notifications/cancelled：命中在途 requestId 就 abort 掉 callTool 的 signal", async () => {
	let seenSignal;
	const env = harness({
		callTool: (_name, args, io) => {
			seenSignal = io.signal;
			return new Promise((resolve) => {
				io.signal.addEventListener("abort", () => resolve({ content: [{ type: "text", text: `aborted:${args.text}` }] }), { once: true });
			});
		},
	});
	await env.run([
		`${JSON.stringify(request("tools/call", { name: "echo", arguments: { text: "慢" } }, 7))}\n`,
		`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } })}\n`,
	]);
	assert.ok(seenSignal instanceof AbortSignal, "callTool 的 io 里必须有 signal");
	assert.equal(seenSignal.aborted, true);
	const [response] = env.results();
	assert.equal(response.id, 7, "取消后仍回一条包，否则客户端那个 id 永远悬着");
	assert.equal(response.result.content[0].text, "aborted:慢");
	assert.deepEqual(env.logs, [], "取消是正常路径，不该进诊断");
});

test("notifications/cancelled：未知 / 缺 requestId 无害（不回包、不报错）", async () => {
	const env = harness();
	await env.run([
		`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } })}\n`,
		`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} })}\n`,
		`${JSON.stringify(request("ping", undefined, 8))}\n`,
	]);
	assert.deepEqual(env.results().map((m) => m.id), [8]);
	assert.deepEqual(env.logs, []);
});

test("正常调用不受取消支持影响：io.signal 在场且未 abort，回包照旧", async () => {
	let observed;
	const env = harness({
		callTool: (_name, args, io) => {
			observed = { isSignal: io.signal instanceof AbortSignal, aborted: io.signal.aborted };
			return { content: [{ type: "text", text: String(args.text) }] };
		},
	});
	await env.run([`${JSON.stringify(request("tools/call", { name: "echo", arguments: { text: "ok" } }, 9))}\n`]);
	assert.deepEqual(observed, { isSignal: true, aborted: false });
	assert.equal(env.results()[0].result.content[0].text, "ok");
});

test("分帧：最后一行没有换行符也要回包（EOF 前那一条不能丢）", async () => {
	const env = harness();
	await env.run([JSON.stringify(request("ping", undefined, 9))]);
	assert.deepEqual(env.results().map((m) => m.id), [9]);
});

test("输入流先 error：serveStdio 不抛，诊断一行，在途请求照样结算", async () => {
	const env = harness({
		callTool: async (_name, args) => {
			await new Promise((resolve) => setTimeout(resolve, 10));
			return { content: [{ type: "text", text: String(args.text) }] };
		},
	});
	const input = new Readable({ read() {} });
	const finished = env.runStream(input);
	input.push(`${JSON.stringify(request("tools/call", { name: "echo", arguments: { text: "在途" } }, 12))}\n`);
	await new Promise((resolve) => setTimeout(resolve, 5));
	input.destroy(new Error("管道断了"));
	await finished; // 不该 reject
	assert.equal(env.results()[0]?.id, 12);
	assert.equal(env.results()[0]?.result.content[0].text, "在途");
	assert.match(env.logs[0] ?? "", /输入流中断：管道断了/);
});

test("分帧：坏 JSON 回 -32700（id 为 null），后续行照常处理", async () => {
	const env = harness();
	await env.run([`{"jsonrpc":"2.0",\n${JSON.stringify(request("ping", undefined, 2))}\n`]);
	const [failure, pong] = env.messages();
	assert.equal(failure.id, null);
	assert.equal(failure.error.code, JSON_RPC_ERROR_CODES.parseError);
	assert.equal(pong.id, 2, "坏行不能吃掉后面的请求");
	assert.deepEqual(pong.result, {});
});

test("分帧：数组/标量/缺 jsonrpc 的帧回 -32600；空行忽略；CRLF 可解析", async () => {
	const env = harness();
	await env.run(
		["[{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}]\n", "42\n", '{"id":9,"method":"ping"}\n', "\n", "   \n", `${JSON.stringify(request("ping", undefined, 5))}\r\n`],
	);
	const replies = env.messages();
	assert.deepEqual(
		replies.map((m) => m.error?.code ?? m.id),
		[JSON_RPC_ERROR_CODES.invalidRequest, JSON_RPC_ERROR_CODES.invalidRequest, JSON_RPC_ERROR_CODES.invalidRequest, 5],
	);
});

test("分帧：跨 chunk 的汉字不被切成替换符（StringDecoder）", async () => {
	let receivedText;
	const env = harness({
		callTool: (_name, args) => {
			receivedText = args.text;
			return { content: [{ type: "text", text: String(args.text) }] };
		},
	});
	const payload = Buffer.from(`${JSON.stringify(request("tools/call", { name: "echo", arguments: { text: "汉字回显" } }, 4))}\n`, "utf8");
	const cut = payload.indexOf(Buffer.from("回", "utf8")) + 1; // 切在「回」的 UTF-8 字节中间
	assert.ok(cut > 1);
	await env.run([payload.subarray(0, cut), payload.subarray(cut)]);
	assert.equal(receivedText, "汉字回显");
	assert.equal(env.results()[0].result.content[0].text, "汉字回显");
});

test("两条通路：所有 stdout 行都是可解析的协议，诊断只进 log；stdin 结束后等完在途请求", async () => {
	const env = harness({
		callTool: async (_name, args) => {
			await new Promise((resolve) => setTimeout(resolve, 10));
			return { content: [{ type: "text", text: String(args.text) }] };
		},
	});
	await env.run([
		`${JSON.stringify(request("initialize", { protocolVersion: "2025-11-25" }, 1))}\n`,
		`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
		`${JSON.stringify(request("tools/list", undefined, 2))}\n`,
		`${JSON.stringify(request("tools/call", { name: "echo", arguments: { text: "慢" } }, 3))}\n`,
	]);
	assert.deepEqual(
		env.results().map((m) => m.id),
		[1, 2, 3],
		"每个请求恰好一条响应；通知不回包；异步 tool 在 stdin 结束后仍等到回包",
	);
	assert.deepEqual(env.logs, [], "正常路径不该有诊断");
	for (const line of env.seen) assert.doesNotThrow(() => JSON.parse(line));
});

test("配置错误：protocolVersions 为空就启动即抛（不把 undefined 当最新版本）", () => {
	assert.throws(() => createRequestHandler(options({ protocolVersions: [] })), /protocolVersions/);
	assert.throws(() => createRequestHandler(options({ protocolVersions: undefined })), /protocolVersions/);
});

test("textResult：content 恒在；structuredContent 只在有值时带；isError 只在 true 时带", () => {
	assert.deepEqual(textResult("ok"), { content: [{ type: "text", text: "ok" }] });
	assert.deepEqual(textResult("ok", { a: 1 }), { content: [{ type: "text", text: "ok" }], structuredContent: { a: 1 } });
	assert.deepEqual(textResult("bad", undefined, true), {
		content: [{ type: "text", text: "bad" }],
		isError: true,
	});
	assert.deepEqual(textResult("bad", { a: 1 }, true), {
		content: [{ type: "text", text: "bad" }],
		structuredContent: { a: 1 },
		isError: true,
	});
	assert.equal("structuredContent" in textResult("ok", undefined, false), false, "undefined/false 不能留空字段");
	assert.equal("isError" in textResult("ok", {}, false), false, "isError=false 不写进结果");
});
