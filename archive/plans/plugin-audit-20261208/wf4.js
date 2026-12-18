// 第 6 轮整改 · 收尾批（wf4）：review2 的 P1 + P2a-d 修复
const REPO = "/home/xuqianhui/pi-plugins";
const GATE = "bash .pi/plans/plugin-audit-20261208/gate.sh";
const MODEL = "custom.ustc-pool/ustc-dsf";
const out = (lane) => REPO + "/.pi/plans/plugin-audit-20261208/lanes/" + lane + "/LANE.md";

const common =
  "仓库 " + REPO + "。先读 .pi/plans/plugin-audit-20261208/{PLAN.md,gate.sh} 与 lanes/review2/REVIEW.md（本轮要修的就是它的 P1 + P2a-d）。\n" +
  "硬纪律：只改本任务列出的文件；不 git add/commit/stash；不 bump version；不发布；不跑仓级全量测试。\n" +
  "阴性控制：新增/修改的判据必须演示「改坏 → 红 → 还原 → 绿」，命令与两次退出码进 LANE.md。\n" +
  "最终回答 = LANE.md（≤40 行）：① 边界 ② 改动 file:line ③ 验收读数 ④ 跨 lane/风险。";

const fix = await runs.run("p1fix", {
  label: "P1 文档/代码 + P2a-d",
  agent: "worker",
  model: MODEL,
  output: out("p1fix"),
  gate: GATE + " --lane all --fast",
  options: { timeoutMs: 75 * 60 * 1000 },
  task:
    common + "\n\n" +
    "你的边界：pi-agent-handoff/**、pi-reload-queue/**、pi-auto/src/units/session/start.ts + pi-auto/test/**、" +
    ".pi/plans/monorepo-20261206/gate.sh、.pi/plans/plugin-audit-20261208/gate.sh。\n" +
    "0) 先核实事实（别照抄 reviewer 结论）：`~/work/pi-subagents-7db673d4/src/extension/config.ts:17` 的 FAIL_CLOSED_CONFIG_KEYS 与 :307 的 throw 条件、" +
    "以及本机 `~/.pi/agent/extensions/subagent/config.json` 在 strict 模式下的 loadConfig() 结果（已实测 OK，sessionSwitch 读得到）。把这些写进 LANE.md 开头三行。\n" +
    "1) **P1（必须修）** `pi-agent-handoff/README.md` 三处示例仍教用户写 `sessionSwitch.policy`，上游 7db673d4 的 validateSessionSwitchConfig 拒收该键；" +
    "而本机 config 含 modelResponseAliases/checkpointBeforeDeadlineMs ∈ FAIL_CLOSED ⇒ 照 README 改会让 pi-subagents **整份配置抛错**（fail-closed）。" +
    "改成只给 `{\"promptTimeoutMs\": 5000, \"timeoutAnswer\": \"take\"}`，并加一句「`policy` 不是上游键；写了会被校验拒绝」。\n" +
    "2) **P1（代码）** `extensions/pi-subagents-support.ts` 的 `readConfiguredAnswer()`：只有「已装源确实校验 policy」时才把 policy 当答案；" +
    "否则必须 `promptTimeoutMs` 是正整数 **且** `timeoutAnswer ∈ {take,leave,stay}` 才算「配置已生效」。" +
    "`test/support.test.mjs` 里把这条「配了 policy 但不会生效」锁成绿的那条断言改成「判为未生效（needs-config）」。\n" +
    "3) **P1（机检）** `gate.sh` 的 `lane_switch` 增：`notgrep` 查 `pi-agent-handoff/README.md` 不出现 `sessionSwitch` 附近的 `\"policy\"`；" +
    "并 `hasgrep` 要求同一节同时出现 `promptTimeoutMs` 与 `timeoutAnswer`。\n" +
    "4) **P2-a 文案** `pi-reload-queue` 的 description/返回文本/README：「会话空闲就直接续一轮」不实（默认 idle 延迟 5 分钟）⇒ 改成「重排 idle（默认 5 分钟后轻推，当天有界）；要立刻接上就 `auto_switch on`」。\n" +
    "5) **P2-b** `pi-auto/src/units/session/start.ts`：`rearmAfterStart` 只对 `reload|new|resume|fork` 生效；`startup` 只 audit（kind=skip reason=startup-rearm-skip）不排程" +
    "（人刚开的空会话不该 5 分钟后被 steer 一条消息）。补用例；`gate.sh` 的 `lane_autowake` 增 `hasgrep` 查 `startup-rearm-skip`。\n" +
    "6) **P2-c** `.pi/plans/monorepo-20261206/gate.sh`：`retired_pkgs()` 现在是「快照有 .files 且工作树无目录 ⇒ 整包 SKIP」的动态推导，" +
    "误删任一遍绿包会变 SKIP 而不是 FAIL ⇒ 改成**显式常量名单**（pi-session-lock / pi-session-follow，带理由注释），名单外的包缺失必须仍然 FAIL。\n" +
    "7) **P2-d** `pi-agent-handoff/README.md` + `CHANGELOG.md` 写明：换 `settings.packages`（或换 pi-subagents 版本）后**必须重启 pi**，`/reload` 换不掉已加载模块。" +
    "另在 LANE.md 记一条事实：switch lane 重写 config.json 时删掉了 `waitTool`（7db673d4 把它列进 REMOVED_CONFIG_KEYS，删是对的；回退 npm 0.90.0 会拿默认值）。\n" +
    "8) 验收（自己跑）：`" + GATE + " --lane switch`、`--lane autowake`、`--lane all --fast` 全 rc=0；`node pi-mailbox/bin/contract-check.mjs` fail=0；" +
    "`MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh --fast` rc=0；`npm test -w pi-agent-handoff`、`-w pi-auto`、`-w pi-reload-queue` 全绿。" +
    "阴性控制两条：README 片段改回 `policy` ⇒ gate switch 必须红；support.test 的判定改回旧口径 ⇒ 测试必须红。",
});

const review = await runs.run("review3", {
  label: "复核 P1/P2 收尾",
  agent: "reviewer",
  model: "custom.ustc-pool/ustc-dsf2",
  output: REPO + "/.pi/plans/plugin-audit-20261208/lanes/review3/REVIEW.md",
  options: { timeoutMs: 45 * 60 * 1000 },
  task:
    "只读复核（fresh）。仓库 " + REPO + "。读 lanes/review2/REVIEW.md（P1 + P2a-d）与 lanes/p1fix/LANE.md；禁止改文件/提交/装依赖。\n" +
    "核对：\n" +
    "1) 自己跑：`" + GATE + " --lane switch`、`--lane autowake`、`--lane all --fast`、`--lane all`；`node pi-mailbox/bin/contract-check.mjs`；`MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh`。\n" +
    "2) P1 是否真修：README 三处不再有 policy；`readConfiguredAnswer()` 在「只配 policy」时判未生效；support.test 不再锁假绿；gate 能把 README 改回 policy 判红（自己用 /tmp 副本做）。\n" +
    "3) P2a-d 逐条：文案是否与 5 分钟默认一致；startup 是否真的不排 idle（读码 + 用例）；monorepo 门退役名单是否显式且「误删别的包仍 FAIL」（用 /tmp 副本删一个包目录验）；重启说明是否写清。\n" +
    "4) 反作弊：有没有改判据放水、删用例、as any、bump version。\n" +
    "输出 ≤25 行：verdict + findings（P0/P1/P2）+ 可提交/不可提交。",
});

return { fix: { ok: fix.ok, output: fix.outputReference }, review3: { ok: review.ok, output: review.outputReference } };
