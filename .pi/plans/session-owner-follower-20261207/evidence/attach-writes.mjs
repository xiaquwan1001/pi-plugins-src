/**
 * 证据脚本：**光 attach 就会写会话文件**（不喂任何输入）。
 *
 * 做法：用 pi 自己的 SessionManager 造一份「没有任何 thinking_level_change 记录」的会话，
 * 再起一个真正的 `pi --mode rpc --session <file>`（stdin 立刻 EOF，不发提示），
 * 8 秒后退出，比较字节数和最后一条条目。
 *
 * 退出码：0 = 复现（attach 追加了条目）；1 = 没复现（上游行为变了，PLAN 的立论要重审）。
 */
import { SessionManager } from "/home/xuqianhui/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
