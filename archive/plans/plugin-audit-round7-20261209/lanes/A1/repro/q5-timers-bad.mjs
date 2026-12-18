// A1 / Q5 复跑：坏计时器文件挪成 <pid>.json.bad 之后，与 pruneDeadTimerFiles 的交互。
// 用法（任意目录）：PI_AUTO_AGENT_STATE=/tmp/piauto-a1 node .pi/plans/plugin-audit-round7-20261209/lanes/A1/repro/q5-timers-bad.mjs
import fs from "node:fs";
import path from "node:path";

process.env.PI_AUTO_AGENT_STATE = process.env.PI_AUTO_AGENT_STATE ?? "/tmp/piauto-a1";
// 相对本文件解析（不写死家目录/checkout 位置）：文件在 .pi/plans/<batch>/lanes/A1/repro/ 下。
const { readTimers, timersPath, pruneDeadTimerFiles, timersRoot } = await import(
	"../../../../../../pi-auto/src/units/timer/store.ts"
);

fs.rmSync(timersRoot(), { recursive: true, force: true });
fs.mkdirSync(timersRoot(), { recursive: true });
const f = timersPath(process.pid);

fs.writeFileSync(f, "{ 不是 JSON");
console.log("① 坏件首读:", readTimers(), " 原文件还在:", fs.existsSync(f), " .bad 出现:", fs.existsSync(`${f}.bad`));
console.log("② 坏件再读:", readTimers(), " 根目录:", fs.readdirSync(timersRoot()));

fs.writeFileSync(f, "{ 又坏了");
readTimers();
console.log("③ 第二次坏件后根目录（.bad 同名覆盖 ⇒ 每 pid 至多一份）:", fs.readdirSync(timersRoot()));

fs.writeFileSync(path.join(timersRoot(), "999999.json"), "[]");
fs.writeFileSync(path.join(timersRoot(), "999999.json.bad"), "{}");
console.log("④ pruneDeadTimerFiles(全死):", pruneDeadTimerFiles(() => false));
console.log("⑤ prune 之后（.bad 不在清理正则 ^(\\d+)\\.json$ 里 ⇒ 永久残留）:", fs.readdirSync(timersRoot()));

fs.writeFileSync(f, JSON.stringify({ 不是: "数组" }));
console.log("⑥ 非数组 JSON ⇒", readTimers(), " .bad:", fs.existsSync(`${f}.bad`));
