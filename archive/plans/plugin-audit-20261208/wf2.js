// 第 6 轮整改 · 续跑 workflow（wf2）：kit → [mcp, split-si, split-handoff] → docs → reviewer
// wf.js 的 wave1（gates/undo/small/switch/hub）已完成并复核：gate --lane <l> --fast 全绿（undo 4/0、small 6/0、switch 2/0、hub 4/0）。
// 本次只补未跑的 wave：kit lane 上一轮在网关断连处失败，运行前零改动（已核实无 pi-plugin-kit/、无相关脏文件）。

// 第 6 轮插件审计整改 workflow（plugin-audit-20261208）
// 5 个 wave 顺序：5 并行 → kit → [mcp, split-si, split-handoff] → docs → reviewer
// 纪律与决策见 .pi/plans/plugin-audit-20261208/PLAN.md（D1..D5 + lane 表）

const REPO = "/home/xuqianhui/pi-plugins";
const PLAN = ".pi/plans/plugin-audit-20261208/PLAN.md";
const REPORT = ".pi/plans/plugin-audit-20261208/REPORT.md";
const GATE = "bash .pi/plans/plugin-audit-20261208/gate.sh";
const MODEL = "custom.ustc-pool/ustc-dsf";

const common =
  "仓库 " + REPO + "（npm workspace monorepo，Node 22.19，无构建步骤）。\n" +
  "先读 " + PLAN + "（含已定决策 D1..D5，不要重新讨论）与 " + REPORT + " 的对应条目，再读同目录 gate.sh。\n" +
  "硬纪律：只改本任务列出的文件；不 git add/commit/stash；不跑仓级全量测试；不 bump version、不发布；" +
  "不改别人 lane 的文件（跨 lane 发现写进 LANE.md 的「跨 lane」一行）。\n" +
  "验收：`" + GATE + " --lane LANE_NAME` 必须 rc=0（在仓库根跑）。gate 里不属于你范围的红项不要越界改，记进 LANE.md。\n" +
  "阴性控制：凡是你新增的判据，必须现场演示「故意改坏 → 红 → 还原 → 绿」并把命令与两次退出码写进 LANE.md。\n" +
  "最终回答 = LANE.md 正文（≤40 行）：① 边界 ② 改动清单 file:line ③ 验收读数（命令+关键输出）④ 跨 lane/风险。";

const out = (lane) => REPO + "/.pi/plans/plugin-audit-20261208/lanes/" + lane + "/LANE.md";

const kit = await runs.run("kit", {
  label: "抽 pi-plugin-kit 并迁移",
  agent: "worker",
  model: MODEL,
  output: out("kit"),
  gate: GATE + " --lane kit",
  options: { timeoutMs: 90 * 60 * 1000 },
  task:
    common.replace("LANE_NAME", "kit") + "\n\n" +
    "你的边界：新建 pi-plugin-kit/**、根 package.json + package-lock.json（只加 workspace）、" +
    "pi-auto/**、pi-agent-handoff/src/**、pi-file-write-guard/**、pi-session-integrity/**（只替换工具函数，**不要**拆 core.mjs，那是 split-si lane）。\n" +
    "任务（决策 D5.1）：\n" +
    "1) 新包 pi-plugin-kit：零宿主依赖、零状态、纯 Node，`exports` 给 `.`（也可以 `./proc`、`./fs` 子路径）。导出至少：" +
    "agentDir()、readJson()、writeJsonAtomic()、rotateLog()、procStart(pid)、pidAlive(pid, start)、shellQuote()、once(ms,fn)、localDate()。" +
    "每个函数带 JSDoc 说明失败口径（一律不抛、返回 undefined/false）。自带 node:test 用例（含「writeJsonAtomic 不会留下 .tmp」「rotateLog 超阈值只留 .1」）。" +
    "2) 迁移：pi-auto/src/kit/paths.ts（agentDir/writeJsonAtomic/readJson/shellQuote/audit 里的轮转）、pi-auto/src/kit/state.ts 的 procStart、" +
    "pi-agent-handoff（AGENT_DIR 解析 + last-handoff 的原子写）、pi-file-write-guard/src/config.ts 的 agentDir、" +
    "pi-session-integrity 的 resolveAgentDir/procStartTime。各包 dependencies 里精确 pin（`\"pi-plugin-kit\": \"0.1.0\"`，workspace 会链接）。" +
    "**不要**动 pi-mailbox（它的 contract.mjs 是对外发布面）。\n" +
    "3) 保持行为零变化：迁移只换实现来源，不改语义/文案/日志格式；每包测试必须原样全绿（行数减少可接受）。" +
    "gate 会查：kit 之外不再出现 /proc stat 解析、四个包都声明了依赖。\n" +
    "4) CHANGELOG 各包加 `## Unreleased` 一条「内部：工具函数改由 pi-plugin-kit 提供（行为不变）」。\n" +
    "验收：`npm install` 一次（只允许你在这一步跑，套 timeout），之后 `" + GATE + " --lane kit` rc=0。",
});

const wave3 = await runs.all([
  {
    key: "mcp",
    label: "MCP stdio 骨架共用",
    agent: "worker",
    model: MODEL,
    output: out("mcp"),
    gate: GATE + " --lane mcp",
    options: { timeoutMs: 90 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "mcp") + "\n\n" +
      "你的边界：新建 mcp-stdio-server/**、pi-wechat-gateway/src/mcp.ts（+其 test）、web-search/mcp-server.mjs（+其 test）、" +
      "根 package.json + package-lock.json（只加 workspace）。\n" +
      "任务（决策 D5.2）：两个 stdio MCP server 各自手写 JSON-RPC framing、错误码表、initialize/tools/list/tools/call 分发。抽内部包 mcp-stdio-server：" +
      "导出 `serveStdio({serverInfo, protocolVersions, tools, callTool, log})`（newline-delimited JSON-RPC 2.0，stdout 只走协议、诊断走 stderr），" +
      "错误码用常量、协议版本由调用方传入（不从 pi 宿主 import —— standalone bin 里宿主包不可假定存在）。\n" +
      "wechat/src/mcp.ts 与 web-search/mcp-server.mjs 只留：tools 表（名字/描述/参数 schema）+ callTool 派发 + serverInfo；" +
      "协议版本常量仍留在各自文件里（contract-check C18 靠正则读它们，别改名：`export const SUPPORTED_PROTOCOL_VERSIONS = [...]` / `const PROTOCOL_VERSIONS = [...]`）。\n" +
      "测试：骨架包自带用例（initialize 握手版本协商、未知方法 -32601、坏 JSON -32700、tools/call 参数错误 -32602）；" +
      "两边的既有 MCP 用例必须继续全绿（web-search 的 jiti 加载路径别改坏）。\n" +
      "验收：`npm install` 一次后 `" + GATE + " --lane mcp` rc=0 且 `node pi-mailbox/bin/contract-check.mjs` 仍 fail=0（C18 不许红）。",
  },
  {
    key: "split-si",
    label: "session-integrity 拆文件",
    agent: "worker",
    model: MODEL,
    output: out("split-si"),
    gate: GATE + " --lane split-si",
    options: { timeoutMs: 60 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "split-si") + "\n\n" +
      "你的边界：pi-session-integrity/**。\n" +
      "任务（决策 D5.3）：core.mjs 现在 983 行，混了 paths / proc 取证 / claim / owner / conflict 快照 / salvage(zlib) / inspect。" +
      "拆成 src/{paths,proc,claim,owner,inspect,salvage}.mjs，core.mjs 只做 re-export（保持 `exports[\"./core\"]` 与全部导出名逐条不变，" +
      "`CORE_API_VERSION` 仍为 3 —— 它是对外契约，改名/删都在本批禁止）。扩展入口 `extensions/session-guard.ts` 与 " +
      "`bin/pi-session-integrity.mjs` 的 import 路径相应改，但**不改**任何日志/文案/命令语义。\n" +
      "顺手（REPORT §2.2）：README 写清 liveness 只有 owner 指针一份（claims/ 是 0.4 迁移期双轨，给退役条件：0.3.0 进程清零后删读侧），" +
      "mailbox 的 presence 属另一个包、不互相替代。\n" +
      "验收：`" + GATE + " --lane split-si` rc=0（core.mjs < 200 行 + 导出面逐条在）+ `npm test -w pi-session-integrity` 全绿（用例不许改断言）。",
  },
  {
    key: "split-handoff",
    label: "handoff 状态机外移",
    agent: "worker",
    model: MODEL,
    output: out("split-handoff"),
    gate: GATE + " --lane split-handoff",
    options: { timeoutMs: 60 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "split-handoff") + "\n\n" +
      "你的边界：pi-agent-handoff/**（extensions/pi-agent-handoff.ts、新建 src/*）。\n" +
      "任务（决策 D5.4）：入口 555 行里混着配置读写、去抖/同会话窗口状态机、brief 落盘、pi-subagents 桥提示、tool/command/事件。" +
      "拆出 `src/config.ts`（HandoffConfig + readConfig + 默认值）与 `src/last-handoff.ts`（last-handoff.json 的读/写/回滚快照，" +
      "含 debounceBefore 语义：**写盘改原子写**，不再 fs.writeFileSync 半截），入口只装配 + 文案。" +
      "行为必须零变化：15s 去抖、30min 同会话窗口、cwd 判据、失败回滚、brief 尺寸/上限、命令与 tool 的参数校验、pi-subagents 桥提示。" +
      "现有 test/handoff.test.mjs 与 test/support.test.mjs 的断言不许放宽（可新增 last-handoff 的原子写/回滚用例）。\n" +
      "验收：`" + GATE + " --lane split-handoff` rc=0（入口 < 380 行 + 无半截写）+ `npm test -w pi-agent-handoff` 全绿。",
  },
]);

const docs = await runs.run("docs", {
  label: "收口：registry/README/CHANGELOG + 全量门",
  agent: "worker",
  model: MODEL,
  output: out("docs"),
  gate: GATE + " --lane docs",
  options: { timeoutMs: 90 * 60 * 1000 },
  task:
    common.replace("LANE_NAME", "docs") + "\n\n" +
    "你的边界：registry.tsv、README.md、sessions.md、各包 CHANGELOG.md、根 package.json/package-lock.json（仅当 workspace 未同步）。\n" +
    "任务：\n" +
    "1) registry.tsv：把本轮新增的两个内部包登记为「配套工具」组（pi-plugin-kit、mcp-stdio-server，install 列写 workspace 内部依赖）；" +
    "pi-auto 行补「启动面 = pi-hub boot」；pi-context-readout 行改成「纯测量（不催办）」；pi-undo 行改成「/tree 的快捷入口」；" +
    "pi-subagents 那一行若 switch lane 改成了本地 worktree 路径，如实写（含「上游发版后切回 npm」）。改完跑 `pi-plugins refresh` 重新生成 README.md/sessions.md。\n" +
    "2) 各包 CHANGELOG 的 `## Unreleased` 补齐本轮条目（谁改的写什么，不夸大；行为变化单独一节）。\n" +
    "3) 全量门：`" + GATE + " --lane all` rc=0；`bash .pi/plans/monorepo-20261206/gate.sh`（脏树用 MONOREPO_ALLOW_DIRTY=1）rc=0；" +
    "`~/.pi/agent/bin/docs-health --brief` 0 FAIL；`npm run typecheck` 绿。\n" +
    "4) 若某条门红了且属于别人 lane，不要越界改代码，写进 LANE.md 的「跨 lane」并给出建议修法。",
});

const review = await runs.run("review", {
  label: "独立复核整改结果",
  agent: "reviewer",
  model: "custom.ustc-pool/ustc-dsf2",
  output: REPO + "/.pi/plans/plugin-audit-20261208/lanes/review/REVIEW.md",
  options: { timeoutMs: 90 * 60 * 1000 },
  task:
    "你是只读复核者（fresh context）。仓库 " + REPO + "。先读 .pi/plans/plugin-audit-20261208/{PLAN.md,REPORT.md,gate.sh} 与全部 lanes/*/LANE.md。\n" +
    "工作树是未提交改动（父代理还没 commit）。禁止修改任何文件、禁止 git add/commit/stash、禁止 npm install。\n" +
    "逐项核对（每条给证据 file:line 或命令输出）：\n" +
    "1) 10 个 lane 的 gate：`" + GATE + " --lane <lane>` 逐个 rc=0（gates 那条允许用 MONOREPO_ALLOW_DIRTY=1），再 `--lane all` rc=0。\n" +
    "2) 用户四条裁定是否真的落实：/undo 仍在且**没有**任何 ReadonlySessionManager 之外的接口（无 resetLeaf、无 sessionManager as unknown as）；" +
    "context-meter 不再注入任何催办消息（工具/命令/底栏仍在）；pi-subagents 换会话策略真的生效（config.json + 已装源码 + 回归用例 + `pi -p` 冒烟）；" +
    "其余按 REPORT 推荐处理（门基线、hub 显式依赖、kit/mcp/两个拆分）。\n" +
    "3) 反作弊：有没有删测试/放宽断言/`as any`/bump version/新增未声明依赖/为让门变绿而放宽判据（`git diff` 逐个看 gate.sh 与 contract-check 的判据行）。\n" +
    "4) 阴性控制：每条新增判据是否真的能红（抽 2-3 条自己改坏再还原，把命令与两次退出码写进 REVIEW.md；不许改工作树，用 `git stash` 之外的临时副本或 env 开关）。\n" +
    "输出 ≤40 行：`verdict: pass|blocked`（有 P0/P1 必须 blocked）+ findings 按 P0/P1/P2 列出（证据 + 修法）+ 『可提交/不可提交』结论。",
});

return {
  kit: { ok: kit.ok, output: kit.outputReference },
  wave3: wave3.map((r) => ({ key: r.key, ok: r.ok, output: r.outputReference })),
  docs: { ok: docs.ok, output: docs.outputReference },
  review: { ok: review.ok, output: review.outputReference, structured: review.structuredOutput },
};
