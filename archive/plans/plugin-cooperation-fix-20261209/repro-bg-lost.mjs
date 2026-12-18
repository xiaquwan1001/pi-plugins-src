// 相对本文件解析（不写死家目录/checkout 位置）：文件在 .pi/plans/<batch>/ 下。
const { createHost, sleep } = await import("../../../pi-auto/test/helpers.mjs");
const h = createHost({ cwd: "/tmp/proj-dl", wakeMs: "0", on: true });
await h.boot({ reason: "new" });
await h.callTool("auto_bg", { action: "run", command: "kill -9 $$" });
await sleep(6500);                       // 默认轮询 5s：等它一拍
console.log("bg-lost?", /bg-lost/.test(h.audit()), "| jobs left", (h.audit().match(/"kind":"bg-lost"/g)||[]).length);
h.setPercent(10);
await h.settle("completed"); await h.settled(false);
await sleep(100);
console.log("after settle idleDueAt", h.state().idleDueAt, "phase", h.state().phase);
console.log("wakes", h.woken().map(m=>m.text.slice(0,26)));
h.cleanup();
