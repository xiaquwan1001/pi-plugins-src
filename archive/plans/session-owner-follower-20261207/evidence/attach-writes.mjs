/**
 * 证据脚本：**光 attach 就会写会话文件**（不喂任何输入）。
 *
 * 做法：用 pi 自己的 SessionManager 造一份「没有任何 thinking_level_change 记录」的会话，
 * 再起一个真正的 `pi --mode rpc --session <file>`（stdin 立刻 EOF，不发提示），
 * 8 秒后退出，比较字节数和最后一条条目。
 *
 * 退出码：0 = 复现（attach 追加了条目）；1 = 没复现（上游行为变了，PLAN 的立论要重审）。
 */
// 宿主安装位置从 `PI_CODING_AGENT_DIR || ~/.pi/agent` 解析，版本读 `install/current-version`
// （原来写死 `releases/1.8.0/...` + 家目录：换机器/换版本必炸，第 8 轮 A2-14）。
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");

function hostEntry() {
	const versionFile = join(agentDir, "install", "current-version");
	if (!existsSync(versionFile)) {
		throw new Error(`读不到 ${versionFile}：设 PI_CODING_AGENT_DIR 指向 pi 的 agent 目录（含 install/）后重跑`);
	}
	const version = readFileSync(versionFile, "utf8").trim();
	const entry = join(agentDir, "install", "releases", version, "node_modules",
		"@earendil-works", "pi-coding-agent", "dist", "index.js");
	if (!existsSync(entry)) {
		throw new Error(`读不到 ${entry}（current-version=${version}）：该 release 没装 pi-coding-agent`);
	}
	return pathToFileURL(entry).href;
}

const { SessionManager } = await import(hostEntry());

const dir = mkdtempSync(join(tmpdir(), "attach-writes-"));
const seed = SessionManager.create(dir, dir);
seed.appendMessage({ role: "user", content: [{ type: "text", text: "seed" }] });
const file = seed.getSessionFile();
const before = { size: statSync(file).size, lines: readFileSync(file, "utf8").trim().split("\n").length };

try {
  execFileSync("pi", ["--mode", "rpc", "--session", file], {
    input: "",
    timeout: 20_000,
    killSignal: "SIGKILL",
    stdio: ["pipe", "ignore", "ignore"],
  });
} catch {
  /* 超时/被 kill 都算正常，我们要的是副作用 */
}

const text = readFileSync(file, "utf8").trim();
const lines = text.split("\n");
const after = { size: statSync(file).size, lines: lines.length };
const last = JSON.parse(lines[lines.length - 1]);

console.log(`file=${file}`);
console.log(`before: ${before.size} bytes / ${before.lines} lines`);
console.log(`after : ${after.size} bytes / ${after.lines} lines`);
console.log(`last  : ${JSON.stringify(last).slice(0, 200)}`);

const grew = after.size > before.size;
const isMeta = ["thinking_level_change", "model_change", "session_info", "label"].includes(last.type);
console.log(`结论：attach ${grew ? "写入了" : "未写入"}${grew ? `（${last.type}）` : ""}`);

if (!grew) {
  console.error("没有复现：上游不再在 attach 时追加元数据 → PLAN §1 的「follower 拦不住元数据写」需要重审");
  process.exit(1);
}
if (!isMeta) {
  console.error(`复现了增长，但最后一条是 ${last.type}（非元数据）→ 口径要改`);
  process.exit(1);
}
process.exit(0);
