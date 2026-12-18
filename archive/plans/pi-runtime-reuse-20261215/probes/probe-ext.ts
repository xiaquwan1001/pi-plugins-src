// 探针扩展：模块级计数 vs 工厂级计数，验证「同进程两会话是否各有一份扩展示例」
let moduleLoads = (globalThis.__probeModuleLoads = (globalThis.__probeModuleLoads ?? 0) + 1);

export default function probe(api) {
  const factoryCall = (globalThis.__probeFactoryCalls = (globalThis.__probeFactoryCalls ?? 0) + 1);
  const mine = { starts: 0, tools: 0 };
  api.on("session_start", (_e, ctx) => {
    mine.starts++;
    console.log(
      JSON.stringify({
        ev: "session_start",
        moduleLoads,
        factoryCall,
        factoryStarts: mine.starts,
        file: ctx.sessionManager?.getSessionFile?.() ?? null,
        pid: process.pid,
      }),
    );
  });
  api.registerTool({
    name: "probe_echo",
    description: "probe",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
  });
}
