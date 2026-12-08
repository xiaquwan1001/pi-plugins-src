// 端到端：真 pi RPC 进程里验证扩展命令注册可见（get_commands）。
// 用法：node docs/rpc-commands-check.mjs /abs/path/to/pi-reload-queue/extensions/pi-reload-queue.ts
import { spawn } from "node:child_process";

const extension = process.argv[2];
if (!extension) {
	console.error("usage: node docs/rpc-commands-check.mjs <extension-entry.ts>");
	process.exit(2);
}

const child = spawn(
	"pi",
	["--mode", "rpc", "--no-session", "--no-extensions", "--no-mcp", "--offline", "-e", extension],
	{ stdio: ["pipe", "pipe", "inherit"] },
);

let buffer = "";
let timer;
const finish = (code, note) => {
	clearTimeout(timer);
	if (note) console.error(note);
	try {
		child.kill("SIGTERM");
	} catch {}
	setTimeout(() => process.exit(code), 100);
};

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
	buffer += chunk;
	let index;
	while ((index = buffer.indexOf("\n")) !== -1) {
		const line = buffer.slice(0, index).replace(/\r$/, "");
		buffer = buffer.slice(index + 1);
		if (!line.trim()) continue;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (record.type !== "response" || record.command !== "get_commands") continue;
		if (!record.success) finish(1, `get_commands failed: ${record.error}`);
		const names = (record.data?.commands ?? []).map((c) => c.name);
		const wanted = ["reload-later", "rl"];
		const missing = wanted.filter((name) => !names.includes(name));
		console.log(`commands visible: ${names.length}`);
		console.log(`reload-later/rl: ${missing.length ? `MISSING ${missing.join(",")}` : "both visible"}`);
		finish(missing.length ? 1 : 0);
		return;
	}
});

child.on("error", (error) => finish(1, `spawn failed: ${error.message}`));
timer = setTimeout(() => finish(1, "timeout waiting for get_commands response"), 60_000);
child.stdin.write(`${JSON.stringify({ id: "e2e-1", type: "get_commands" })}\n`);
