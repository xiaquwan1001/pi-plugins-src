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

const wave1 = await runs.all([
  {
    key: "gates",
    label: "monorepo 门基线 + C19",
    agent: "worker",
    model: MODEL,
    output: out("gates"),
    gate: GATE + " --lane gates",
    options: { timeoutMs: 60 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "gates") + "\n\n" +
      "你的边界：.pi/plans/monorepo-20261206/**、.github/workflows/ci.yml、pi-mailbox/bin/contract-check.mjs、pi-mailbox/test/**。\n" +
      "任务：\n" +
      "1) REPORT §1.1：monorepo gate 现在 pass=27 fail=13，其中 12 条是陈旧基线。把退役的 pi-session-lock / pi-session-follow " +
      "从 PKGS 与快照比对里移出（用脚本已有的 deliberately_removed() 机制，写清理由注释），" +
      "把 pi-wechat-gateway 的 src/mailbox.ts 登记进 deliberately_removed（0.5.0 按设计删除），" +
      "补 pi-auto.files 新快照（照着其它包快照的生成方式；快照缺失的那条必须消失）。" +
      "验收：干净提交树上 `bash .pi/plans/monorepo-20261206/gate.sh` rc=0；再故意删一个快照文件 → rc=1（阴性控制）。" +
      "注意：现在工作树是脏的（本批 lane 正在改），跑的时候用 `MONOREPO_ALLOW_DIRTY=1`，D:clean 由 L0 commit 后再验。\n" +
      "2) REPORT §4 缺失项：contract-check 增 C19「systemd 单元模板可渲染」，至少三条断言：" +
      "用假节点路径/假包根跑 pi-wechat-gateway 的 renderUnit()（import 其导出，不要 spawn systemd）→ 渲染结果里没有 `@…@` 残留、" +
      "ExecStart 指向包内 bin 且文件名以 .mjs 结尾、`RestartPreventExitStatus` 含 3 与 78；" +
      "再断言仓库模板本身只含占位符（不含 /home/ 或 7890）。阴性控制：把模板某个占位符改错，C19 必须红。\n" +
      "3) CI：.github/workflows/ci.yml 增一步 `bash .pi/plans/plugin-audit-20261208/gate.sh --lane gates --fast`（或 monorepo gate --fast，二者取一，注释写原因），" +
      "保证 workflow 仍能被 `node -e \"new (require('yaml').YAML)…\"` 解析（monorepo gate 的 D:ci 会检查）。\n" +
      "4) 顺手把 contract-check 的 SUMMARY 里 C 编号连续（C1..C19），并在文件头注释列出新增检查。",
  },
  {
    key: "undo",
    label: "undo 只走原生树导航",
    agent: "worker",
    model: MODEL,
    output: out("undo"),
    gate: GATE + " --lane undo",
    options: { timeoutMs: 45 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "undo") + "\n\n" +
      "你的边界：pi-undo/**。\n" +
      "用户裁定：`/undo` 必须留着（不能删功能），实现方式就是「用已有的 /tree」，不再摸 ReadonlySessionManager 之外的东西。\n" +
      "决策 D1（PLAN.md）已给出机制：宿主 navigateTree 选中 user 条目时返回 newLeafId=parentId，" +
      "parentId 为 null 时宿主自己 resetLeaf + _refreshFinalizedContext + _restoreToolsFromTranscript + 发 session_tree。" +
      "请自己在已装宿主里复核这一点（`~/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js` 的 " +
      "resolveTreeNavigationTarget 与 navigateTree），复核结论写进 LANE.md。\n" +
      "任务：\n" +
      "1) pi-undo/extensions/undo.ts 删掉 `reset-root` 分支与 `(ctx.sessionManager as unknown as {resetLeaf})` 逃逸；" +
      "`src/undo.ts` 的 resolveUndoStep() 折叠成「targetId = 该 user 条目 id」（保留函数与类型，便于测试与以后的语义扩展），" +
      "并说明为什么不需要「目标恰是 leaf」的特判（宿主 no-op 判定是 `targetId===leaf && newLeafId===targetId`，user 条目的 newLeafId=parentId 永不等于自身）。\n" +
      "2) 保留并复核：哨兵 `pi.appendEntry(\"pi-undo-pin\", …)`（防 resume 复活）、草稿守卫（filledByUndo）、栈式连按、" +
      "`/undo` + alt+u 委托命令管道、执行中先 abort 再 waitForIdle、队列有待发文本时让用户用 alt+up。\n" +
      "3) 测试（node:test，现有 test/undo.test.mjs 扩）：正常撤销 / 连按两级 / 首条消息（断言 target 是该 user 条目、leaf 走 null 路径后不再复活）/ " +
      "文件末条正是该 user 消息（崩溃 resume）/ 有草稿时拦截 / 哨兵只在真正移动后写。测试用假 ctx（navigateTree 桩按宿主语义实现：user 目标 → parentId，null → 根）。\n" +
      "4) package.json 加 `exports`（同 pi-reload-queue 的写法：`{\".\":\"./extensions/undo.ts\",\"./package.json\":\"./package.json\"}`；" +
      "确认 pi 仍能按 pi.extensions 加载），README/CHANGELOG 改成「/tree 的快捷入口：同一套原生导航」并把首条消息的行为写清。\n" +
      "验收：`" + GATE + " --lane undo` rc=0（含 notgrep resetLeaf / sessionManager as unknown as）。",
  },
  {
    key: "small",
    label: "context-meter 纯测量 + reload-queue 类型",
    agent: "worker",
    model: MODEL,
    output: out("small"),
    gate: GATE + " --lane small",
    options: { timeoutMs: 45 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "small") + "\n\n" +
      "你的边界：context-meter/**、pi-reload-queue/**。\n" +
      "用户裁定：context meter 只做测量（催办交给 pi-auto）。\n" +
      "任务：\n" +
      "1) 决策 D2：删除 context-meter 的自动注入路径——`turn_end` / `agent_before_settle` 两个钩子、`notice()`、`checkAndInject()`、" +
      "`PI_CONTEXT_READOUT_ADVICE`/`parseAdvice()`/`Advice` 类型、`fired`/`rearm`/`claim`/`observe` 状态（这些只服务注入）。" +
      "保留：`context_usage` 工具、`/context` 命令、底栏状态段（可保留「已过哪条阈值」的静态标记，不再靠 fired 集合；" +
      "若保留需要状态文件/内存，就用纯读数 `s.percent >= t` 现算，不注入任何消息）。阈值常量与 `verdict()/report()` 保留导出给测试。\n" +
      "2) README/CHANGELOG：把「40/60/80% 自动注入」改成「只测不催：数字由 context_usage / /context / 底栏给，催办归 pi-auto」，" +
      "并说明为什么（两套阈值会给模型互相矛盾的口径）。测试相应删改（不许留恒绿的空用例，也不许删掉工具/命令的用例）。\n" +
      "3) pi-reload-queue（REPORT §2.9）：把快捷键字符串收进 `src/queue.ts` 导出常量（gate 查 `SHORTCUT` 在 src 里），" +
      "入口用常量；给 `as never` 补一句理由注释（宿主编排层类型未导出 Keybinding）；README 说明「内置 /reload 忙时会丢掉命令文本，本包是它的排队壳」。\n" +
      "验收：`" + GATE + " --lane small` rc=0；`npm test -w context-meter` 与 `npm test -w pi-reload-queue` 全绿。",
  },
  {
    key: "switch",
    label: "pi-subagents 换会话策略回归",
    agent: "worker",
    model: MODEL,
    output: out("switch"),
    gate: GATE + " --lane switch",
    options: { timeoutMs: 90 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "switch") + "\n\n" +
      "你的边界：pi-agent-handoff/extensions/pi-subagents-support.ts、pi-agent-handoff/test/**、" +
      "新建 ~/work/pi-subagents-7db673d4（git worktree）、~/.pi/agent/settings.json 的 packages 里 pi-subagents 那一行、" +
      "~/.pi/agent/extensions/subagent/config.json。**不要**改 pi-agent-handoff 的其它源码（split-handoff lane 后面会拆）。\n" +
      "背景（已核实，写进 LANE.md 即可，别再重查）：本机 pi-subagents 0.90.0 不读 sessionSwitch；上游 7db673d4（PR #3383）才加，" +
      "且只支持 promptTimeoutMs / timeoutAnswer（没有 policy 键）；旧本地补丁打在 bundle/chunk-*.js，而当前 index.js 加载 src/extension/*，" +
      "所以那个补丁早就没生效 —— 这就是用户看到的「回归」。\n" +
      "任务（决策 D3 首选路径）：\n" +
      "1) `git -C ~/work/pi-subagents worktree add ~/work/pi-subagents-7db673d4 7db673d4`（不联网）；在该 worktree 里装运行依赖：" +
      "优先 `npm install --omit=dev --no-audit --no-fund`（走默认代理，命令套 `timeout -k 60 600`；失败就用已装 0.90.0 的 node_modules 里同名依赖软链，" +
      "但必须在 LANE.md 写清用了哪条路）。\n" +
      "2) 把 ~/.pi/agent/settings.json 的 packages 里 `npm:pi-subagents` 换成 `/home/xuqianhui/work/pi-subagents-7db673d4`（只改这一项，保留顺序）；" +
      "写 config.json：`\"sessionSwitch\": {\"promptTimeoutMs\": 5000, \"timeoutAnswer\": \"take\"}`（保留文件里已有的其它键）。\n" +
      "3) 冒烟（必须做）：`cd /tmp && timeout -k 30 180 pi -p --no-session \"只回 OK\"` 能正常起（证明新包能加载、没有版本校验报错）；" +
      "若起不来，回滚 settings.json 那一行，改用兜底路径（对已装的 `src/extension/session-switch.js` 打显式补丁，sha256 记进 LANE.md 与 gate 注释），" +
      "并在 LANE.md 写明原因。\n" +
      "4) 回归用例：pi-agent-handoff/test/ 新增 `switch-regression.test.mjs`——从已装 pi-subagents 导入 session-switch 实现" +
      "（路径从 package.json 的 exports/main 或 src/extension/session-switch.js 解析，找不到就 SKIP 并写理由），" +
      "用假 deps（活跃 async run 一个）+ 一个「被调用就 throw」的 ctx.ui.select 桩，断言：不弹窗、take 语义成立（工作被带走）；" +
      "再用 timeoutAnswer=\"leave\" 反向断言能改变结果（证明判据有判别力）。\n" +
      "5) `pi-subagents-support.ts`：把提示文案从「上游未发版」改成当前真实状态（已装源支持 / 配置已生效 / 失效怎么办），" +
      "并在检测到配置已生效时**不再**每次 session_start 打印提示。\n" +
      "验收：`" + GATE + " --lane switch` rc=0（它读 config.json + 已装源码，并跑 pi-agent-handoff 的测试）。",
  },
  {
    key: "hub",
    label: "hub 主人指针显式依赖",
    agent: "worker",
    model: MODEL,
    output: out("hub"),
    gate: GATE + " --lane hub",
    options: { timeoutMs: 60 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "hub") + "\n\n" +
      "你的边界：~/pi-hub-suite/pi-hub/src/session-owner.mjs、~/pi-hub-suite/pi-hub/package.json、" +
      "~/pi-hub-suite/pi-hub/test/owner-attach.mjs、~/pi-hub-suite/pi-hub/CHANGELOG.md、pi-auto/README.md（本仓，只加一行启动面）。\n" +
      "任务：\n" +
      "1) 决策 D4：session-owner.mjs 现在整份复制了 pi-session-integrity 的主人指针协议（目录名、sha256(realpath)[:32] key、" +
      "字段表、OWNER_TTL_MS=45_000、/proc starttime 判活）。改成从 `pi-session-integrity/core` 导入" +
      "（sessionKey / readOwner / ownerAlive / tryClaimOwner 按需、OWNER_TTL_MS、STATE_DIRNAME），本文件只保留「hub 视角」的判定与信箱投递；" +
      "调用点校验 `CORE_API_VERSION === 3`，不匹配就 fail-open 到 spawn（保留现有 fail-open 语义）。\n" +
      "2) 解析方式：pi-hub 不在 monorepo 里。优先在 pi-hub/package.json 的 dependencies 写 `\"pi-session-integrity\": \"file:/home/xuqianhui/pi-plugins/pi-session-integrity\"`，" +
      "并在 pi-hub 里 `npm install` 装出链接（套 timeout）；若 file: 装出来会破坏 hub 的部署面（pi-hub 是独立仓、要能装到别的机器），" +
      "改成 `\"pi-session-integrity\": \"^0.5.0\"` + 运行时 `createRequire` 解析，解析不到就走 CLI `pi-session-integrity owner <session> --json` 兜底。" +
      "二选一，理由写进 LANE.md。**不许**再在 hub 里重算 sha256/starttime（gate 会查）。\n" +
      "3) 同步改 test/owner-attach.mjs：夹具改成用插件导出的 key/指针写函数生成指针（不再手写一份「与插件逐字段一致」的 JSON——" +
      "那正是隐式依赖的来源）；保留原有的「坏样本自证」（把判活改坏必须红）。\n" +
      "4) pi-auto/README.md 加一行：开机/常驻启动面 = pi-hub boot（外部项目 ~/pi-hub-suite，boot-sessions.json），本包只驱动自己所在会话。\n" +
      "验收：`" + GATE + " --lane hub` rc=0（含 `cd ~/pi-hub-suite/pi-hub && node test/check-syntax.mjs && node test/owner-attach.mjs`）。",
  },
]);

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
  wave1: wave1.map((r) => ({ key: r.key, ok: r.ok, output: r.outputReference })),
  kit: { ok: kit.ok, output: kit.outputReference },
  wave3: wave3.map((r) => ({ key: r.key, ok: r.ok, output: r.outputReference })),
  docs: { ok: docs.ok, output: docs.outputReference },
  review: { ok: review.ok, output: review.outputReference, structured: review.structuredOutput },
};
