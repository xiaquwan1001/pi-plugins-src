import { SessionManager } from "/home/xuqianhui/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pi-mw-"));
const base = join(dir, "s.jsonl");
const mkMsg = (t) => ({ role: "user", content: [{ type: "text", text: t }] });

// seed
const seed = SessionManager.create("/tmp", dir);
const f = seed.getSessionFile() === undefined ? null : seed.getSessionFile();
seed.appendMessage(mkMsg("seed"));
const file = seed.getSessionFile();
console.log("seed file:", file);

const A = SessionManager.open(file);
const B = SessionManager.open(file);
A.appendMessage(mkMsg("A1"));
B.appendMessage(mkMsg("B1"));
A.appendMessage(mkMsg("A2"));
B.appendMessage(mkMsg("B2"));

const lines = readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
console.log("\n== 文件里实际行序（谁先落盘谁在前）==");
for (const e of lines) console.log(e.type, e.id?.slice(0,6), "parent=", (e.parentId||"").slice(0,6), e.message?.content?.[0]?.text ?? "");

const R = SessionManager.open(file);
console.log("\n== 重新 resume 后看到的 ==");
console.log("leaf:", R.getLeafId()?.slice(0,6));
console.log("当前分支:", R.getBranch(R.getLeafId()).map(e => e.message?.content?.[0]?.text ?? e.type).join(" -> "));
const ids = new Set(R.getEntries().map(e=>e.id));
console.log("entries 总数:", ids.size, "/ 文件行数:", lines.length);
const orphan = [];
for (const e of lines) if (e.parentId && !ids.has(e.parentId)) orphan.push(e.id?.slice(0,6)+"(parent 缺失)");
console.log("父节点缺失的孤儿行:", orphan.length ? orphan.join(",") : "无");

// 场景 B: 后开的一方在加载时触发 _rewriteFile（版本迁移 / fork 语义）
const C = SessionManager.open(file);
const D = SessionManager.open(file);
C.appendMessage(mkMsg("C1"));
D.appendMessage(mkMsg("D1"));
D._rewriteFile();      // 私有方法：迁移/重写走的就是它（openSync(file,"w") 全量覆盖）
const after = readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
console.log("\n== D 做了一次 _rewriteFile 之后 ==");
console.log("剩余行:", after.length, "内容:", after.map(e=>e.message?.content?.[0]?.text ?? e.type).join(" | "));
console.log("C1 还在吗:", after.some(e=>e.message?.content?.[0]?.text === "C1"));
