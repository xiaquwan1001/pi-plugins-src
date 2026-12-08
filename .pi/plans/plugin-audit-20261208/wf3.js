// 第 6 轮整改 · 追加批（wf3）：reload 后自唤醒 + 复核 P2 清理
// 背景：用户观察到 y700 会话在 `auto_switch on` + `reload_runtime` 之后不动了。根因已核实：
//   pi-auto 的 armIdle 只在 settle 里调，而 reload 是 terminate:true ⇒ 重载后没有 settle ⇒ 永不排 idle。
// wave 内两条 lane 文件互斥；跑完一个 reviewer 复核，再由 L0 统一 commit。

const REPO = "/home/xuqianhui/pi-plugins";
const PLAN = ".pi/plans/plugin-audit-20261208/PLAN.md";
const GATE = "bash .pi/plans/plugin-audit-20261208/gate.sh";
const MODEL = "custom.ustc-pool/ustc-dsf";
const out = (lane) => REPO + "/.pi/plans/plugin-audit-20261208/lanes/" + lane + "/LANE.md";

const common =
  "仓库 " + REPO + "（npm workspace monorepo）。先读 " + PLAN + " 与 " + GATE + "（lane 表与判据口径）。\n" +
  "硬纪律：只改本任务列出的文件；不 git add/commit/stash；不 bump version；不发布；不跑仓级全量测试；不碰别人的 lane 文件。\n" +
  "验收：`" + GATE + " --lane LANE_NAME --fast` 与不带 --fast 各跑一次都要 rc=0（在仓库根跑）。\n" +
  "阴性控制：新增判据必须演示「改坏 → 红 → 还原 → 绿」，命令与两次退出码进 LANE.md。\n" +
  "最终回答 = LANE.md 正文（≤40 行）：① 边界 ② 改动 file:line ③ 验收读数 ④ 跨 lane/风险。";

const wave = await runs.all([
  {
    key: "autowake",
    label: "reload 后自唤醒 + on=接上",
    agent: "worker",
    model: MODEL,
    output: out("autowake"),
    gate: GATE + " --lane autowake",
    options: { timeoutMs: 75 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "autowake") + "\n\n" +
      "你的边界：pi-auto/**（含 test/）、pi-reload-queue/**。**不要**改 registry.tsv/README.md/sessions.md（p2fix lane 的）。\n" +
      "现象（已核实，别重查）：y700 会话 agent 调 `auto_switch on` 后调 `reload_runtime`（它需要新装/改过的扩展生效，这是对的），" +
      "之后 `session-start resumed=true`，状态 `phase=start, keepAlive=true, idleDueAt=null`，然后零事件 —— 因为 " +
      "`extensions/pi-auto.ts:88` 的 `session_start` 只有 `rt.clearIdle()`，而 `armIdle()` 只在 `units/session/settle.ts:156` 被调；" +
      "reload_runtime 是 `terminate:true`（本轮回合已结束）⇒ 没有 settle ⇒ 永不排 idle。`auto_switch on` 也只改 keepAlive，不唤醒。\n" +
      "任务：\n" +
      "1) `session_start` 之后重排（新增函数名必须含 `rearmAfterStart`，gate 按这个名字查）：在 `timer.reconcile()` / `bg.refresh()` 之后调用：" +
      "若 `!state.keepAlive` ⇒ 只 audit（kind=skip reason=off-after-start）；若还有等待件（timers/jobs）⇒ audit kind=timer-wait（带 timers/jobs/next，口径与 settle 一致）不排程；" +
      "否则 `armIdle(rt.touch(ctx,{phase:\"idle-wait\"}))` 并 audit `kind=idle-rearm-after-start`（带 reason=event.reason、attempt=0）。" +
      "注意别重复排（先 clearIdle）、别在子代理进程里跑（入口已有 inChildProcess 早退）。\n" +
      "2) `auto_switch({action:\"on\"})` 语义：keepAlive=true 之外——**若 `ctx.isIdle()` 就立即接上一轮**（走 rt.wake，kind=\"idle\"，" +
      "deliverAs=\"steer\"，文案写明「开关已开（agent 自唤）：接着上一条线索继续；只做编排+复核，收工 auto_switch off」）；" +
      "若在回合中则只置位（settle 会排程）。工具返回文本必须说清走了哪一支（否则 agent 无法判断「到底醒没醒」）。" +
      "`off` 语义不变（清场 + 不唤醒）。\n" +
      "3) `reload_runtime` 契约文案（`pi-reload-queue/extensions/pi-reload-queue.ts` 的 description + README + CHANGELOG）：" +
      "写清「本轮结束；重载后若 auto_switch 是 on，pi-auto 会在 session_start 重新排程（会话空闲就立即续一轮），不需要人再敲一句」；" +
      "不要再让读者以为 reload 之后必须人肉叫醒。\n" +
      "4) 用例（新文件 `pi-auto/test/auto-wake.test.mjs`，沿用 test/helpers.mjs 的假宿主）：" +
      "(a) session_start + keepAlive + 无等待件 ⇒ 排程了 + audit idle-rearm-after-start；(b) 有计时器 ⇒ 不排程 + audit timer-wait；" +
      "(c) keepAlive=false ⇒ 不排程；(d) `on` 且 idle ⇒ wake 一次（文案/target 对）；(e) `on` 且 busy ⇒ 不 wake；" +
      "(f) `off` 不 wake。gate 会把这些用例名与 package 测试一起跑。\n" +
      "5) 文档：`pi-auto/README.md` 补「/reload 与 /new 后自动重排；`auto_switch on` 在空闲会话里等于立即接上」，" +
      "`pi-auto/CHANGELOG.md` 与 `pi-reload-queue/CHANGELOG.md` 的 `## Unreleased` 各记一条（写清这是对 y700 那次「on+reload 后不动」的修复）。",
  },
  {
    key: "p2fix",
    label: "复核 P2 清理 + 注册表刷新",
    agent: "worker",
    model: MODEL,
    output: out("p2fix"),
    gate: GATE + " --lane docs",
    options: { timeoutMs: 60 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "p2fix") + "\n\n" +
      "你的边界：context-meter/package.json、`.pi/plans/monorepo-20261206/pkgjson-expected/context-meter.json`、" +
      "pi-undo/extensions/undo.ts、pi-agent-handoff/extensions/pi-agent-handoff.ts（仅模块头）、registry.tsv、README.md、sessions.md、" +
      "pi-plugin-kit/README.md（如需要）、各包 CHANGELOG.md。**不要**改 gate.sh（L0 已改）、不要改 pi-auto/**、不要改 pi-reload-queue/**。\n" +
      "任务（逐条来自 `.pi/plans/plugin-audit-20261208/lanes/review/REVIEW.md` 的 Finding P2，全部要落地或明确否决并写理由）：\n" +
      "1) `context-meter/package.json` 的 description 仍写「auto-injected factual notices at 40/60/80%」，但该能力已删 ⇒ 改成纯读数口径（工具 + /context + 底栏），" +
      "并同步 `pkgjson-expected/context-meter.json`（只改 description 一行，其余字段别动）。\n" +
      "2) `registry.tsv` 里 pi-plugin-kit 那行断言「原子 JSON 写只在这里出现（gate 机检防回流）」不成立（pi-auto 的 bg/timer store、pi-session-integrity/src/paths.mjs 仍自写 tmp+rename）⇒ " +
      "措辞收窄为「`/proc` stat 解析只在 kit（gate 机检）」，**不要**顺手迁移那 3 处调用（本批不再扩范围，写进 CHANGELOG 的「后续可做」）。\n" +
      "3) `pi-agent-handoff/extensions/pi-agent-handoff.ts:39` 模块头仍写「…the release the option ships in is still pending」⇒ 删掉这半句（D3 已生效）。\n" +
      "4) `pi-undo/extensions/undo.ts` 的 `sidOf(ctx as unknown as ExtensionCommandContext)` 三处 ⇒ 形参换结构化类型 `{sessionManager:{getSessionId():string|null}}`，去掉逃逸。\n" +
      "5) 跑 `pi-plugins refresh` 重建 README.md/sessions.md（registry 改了必须重建），`python3 build.py --check` 必须 rc=0；" +
      "`docs-health --brief` 必须 0 FAIL。\n" +
      "6) 全量复核：`" + GATE + " --lane all --fast` rc=0、`MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh --fast` rc=0、" +
      "`node pi-mailbox/bin/contract-check.mjs` fail=0、`npm run typecheck` rc=0。\n" +
      "验收：`" + GATE + " --lane docs` 全量跑一次 rc=0（不带 --fast），把 SUMMARY 写进 LANE.md。",
  },
]);

const review = await runs.run("review2", {
  label: "复核追加批",
  agent: "reviewer",
  model: "custom.ustc-pool/ustc-dsf2",
  output: REPO + "/.pi/plans/plugin-audit-20261208/lanes/review2/REVIEW.md",
  options: { timeoutMs: 45 * 60 * 1000 },
  task:
    "只读复核（fresh context）。仓库 " + REPO + "。先读 .pi/plans/plugin-audit-20261208/{PLAN.md,gate.sh}、lanes/autowake/LANE.md、lanes/p2fix/LANE.md、" +
    "以及 lanes/review/REVIEW.md（上一轮的 6 条 P2）。禁止修改任何文件、禁止 git add/commit/stash、禁止 npm install。\n" +
    "核对：\n" +
    "1) `" + GATE + " --lane autowake`、`--lane docs`、`--lane all --fast` 逐个 rc=0（自己跑，别信 LANE.md）。\n" +
    "2) 行为正确性（读代码 + 跑测试，别只看文案）：`session_start` 之后在 keepAlive 且无等待件时真的排了 idle（不是只写了 audit）；有计时器时不排；" +
    "`auto_switch on` 空闲时真的 wake、忙时真的不 wake、off 不清掉 keepAlive 之外的语义；`reload_runtime` 的 description 与实现一致。\n" +
    "3) 上一轮 6 条 P2：逐条给「已修/未修/明确否决」+ 证据 file:line。\n" +
    "4) 反作弊：有没有为了让 gate 变绿改判据、删用例、`as any`、bump version。\n" +
    "输出 ≤25 行：`verdict: pass|blocked` + findings（P0/P1/P2）+ 可提交/不可提交。",
});

return {
  wave: wave.map((r) => ({ key: r.key, ok: r.ok, output: r.outputReference })),
  review2: { ok: review.ok, output: review.outputReference },
};
