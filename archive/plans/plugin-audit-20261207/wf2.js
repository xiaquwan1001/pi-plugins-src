// plugin-audit-20261207 收口 workflow #2：
// contract 发布面 → gates（门禁/仓库/CHANGELOG）→ types（typecheck 门）→ 独立复核
// 背景：第一轮 workflow 的 mailbox/lockfollow 两个 lane 代码已完成（各自 gate 实测 rc=0），
// 但 subagent 的 acceptance gate 默认超时 ~2min，被 pi-session-lock 的两进程用例（2m8s）拖超时，
// 整个 workflow 因此中止（gates/types/reviewer 没跑）。本轮所有 gate 都用对象形式显式给 timeoutMs。
const REPO = "/home/xuqianhui/pi-plugins";
const PLAN = ".pi/plans/plugin-audit-20261207/PLAN.md";
const GATE = "bash .pi/plans/plugin-audit-20261207/gate.sh";
const MODEL = "custom.ustc-pool/ustc-dsf";
const gate = (lane, ms) => ({ command: GATE + " --lane " + lane, timeoutMs: ms });

const common =
  "仓库 " + REPO + "（npm workspace monorepo，Node 22.19，无构建步骤）。先读 " + PLAN + " 与 " + GATE + "。\n" +
  "硬纪律：只改本任务列出的文件；不 git add/commit/stash；不 npm install（除任务明确要求的一次 --package-lock-only）；" +
  "不跑仓级全量测试（除验收命令）；不 bump version、不发布；不碰别的 lane 的文件。\n" +
  "验收命令在仓库根跑；gate 用 `--lane <name>`。最终回答 = LANE.md 正文（≤60 行）：边界 / 改动 file:line / 验收读数 / 未做与风险。";

const contract = await runs.run("contract-mjs", {
  label: "mailbox contract 纯 mjs 化",
  agent: "worker",
  model: MODEL,
  output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/contract-mjs/LANE.md",
  gate: gate("mailbox", 900000),
  options: { timeoutMs: 60 * 60 * 1000 },
  task:
    common + "\n\n" +
    "你的边界：pi-mailbox/**（contract 相关与 package.json/bin/test），pi-mailbox/bin/contract-check.mjs 的 C1/C3 路径。\n" +
    "问题（L0 复核发现，PLAN「L0 追加待办」有原文）：`pi-mailbox/src/contract.ts` 及其依赖的 paths.ts/presence.ts/log.ts 都是 .ts，" +
    "`bin/mailbox-send` 直接 import `../src/contract.ts`，`pi-session-lock/core.mjs` 与 `pi-session-follow/lib/mailbox.js` import " +
    "`pi-mailbox/contract`。从 npm 装进 node_modules 后 Node 拒绝剥离那里的 .ts（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING）" +
    "⇒ mailbox-send 直接崩、follow/lock 的库面在纯 Node 里也崩。\n" +
    "任务：\n" +
    "1) 把 `src/paths.ts`、`src/presence.ts`、`src/log.ts`、`src/contract.ts` 转成同名 `.mjs`（纯 JS + JSDoc 类型），" +
    "导出名/签名/行为/默认值逐字保持（包括 0o600 原子写、fsync 目录、轮转、env 优先级、`~` 展开）。\n" +
    "2) 给这四个模块各写一个同名 `.d.mts`（手写声明，只覆盖被 TS 消费的面），或在 pi-mailbox/tsconfig.json 用 allowJs 推导；二选一，" +
    "要求 types lane 的 `npm run typecheck` 能过。\n" +
    "3) 更新 importers：`index.ts`、`src/delivery.ts`、`src/gc.ts` 改 `.mjs`；`bin/mailbox-send` 改 `../src/contract.mjs`；" +
    "`package.json` 的 `exports` 的 contract 键 指向 `./src/contract.mjs`；contract-check C1/C3 的模块路径跟着改（行为断言不变）。\n" +
    "4) 新增 `test/npm-install.test.mjs`（照 pi-wechat-gateway/test/npm-install.test.mjs 的做法，含离线回退）：" +
    "`npm pack -w pi-mailbox` → 解包/安装到临时目录 → `node <pkg>/bin/mailbox-send --list`（临时 HOME + PI_MAILBOX_DIR）" +
    "断言 rc=0 且 stderr 无 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`；再加一条断言 installed `package.json` 的 exports 指向 .mjs。\n" +
    "5) CHANGELOG 的 Unreleased 补一句（gates lane 也会改 CHANGELOG，别冲突：只改 pi-mailbox/CHANGELOG.md 你负责的那一行）。\n" +
    "验收：`npm test -w pi-mailbox`、`npm test -w pi-session-follow`、`npm test -w pi-session-lock`、`node pi-mailbox/bin/contract-check.mjs`、`" +
    GATE + " --lane mailbox`（M8/M9/M10 现在会红，做到绿）。注意 lock 测试要 ~2m10s。",
});

const gates = await runs.run("gates", {
  label: "门禁/仓库收口",
  agent: "worker",
  model: MODEL,
  output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/gates/LANE.md",
  gate: gate("gates", 1800000),
  options: { timeoutMs: 120 * 60 * 1000 },
  task:
    common + "\n\n" +
    "你是收口 lane：6 个功能 lane 已完成（LANE.md 在 .pi/plans/plugin-audit-20261207/lanes/*/），contract-mjs 也已完成。你只做门禁/仓库面/跨包最小收口，不改产品语义。\n" +
    "边界：根 package.json / package-lock.json / .github/** / README.md / registry.tsv / sessions.md /" +
    ".pi/plans/monorepo-20261206/gate.sh / 各包 CHANGELOG.md；为让门变绿所需的最小跨包修复（写进 LANE.md）。\n" +
    "任务：\n" +
    "1) monorepo 门基线：当前会报的『丢失文件』全部是本批**故意删除/搬迁**：\n" +
    "   - pi-agent-handoff：`bin/pi-agent-handoff-patch`、`test/patch.test.mjs`\n" +
    "   - pi-file-write-guard：`vitest.config.ts`\n" +
    "   - pi-mailbox：`src/contract.ts`（→ contract.mjs，属重命名）、`bin/__pycache__` 若在快照里\n" +
    "   - pi-session-lock：`lib/fork.mjs`（→ pi-session-follow/fork.js）、`test/fork.test.mjs`（→ follow）\n" +
    "   - pi-auto：1.0/2.0 已删的服务侧文件（上一轮就红）\n" +
    "   把这些加入 gate.sh 的 `DELIBERATELY_REMOVED`（或按包的白名单），注释写清原因/去向；A:blob 对 pi-auto/pi-mailbox 的 package.json 漂移给出同样的显式白名单与理由。" +
    "不要重建快照掩盖历史。\n" +
    "2) `.github/workflows/ci.yml` 加一步 `bash .pi/plans/monorepo-20261206/gate.sh --fast`（CI 无快照时应 SKIP 而非 FAIL，验证一次）。\n" +
    "3) lock 同步：`npm install --package-lock-only --ignore-scripts --no-audit --no-fund`（唯一允许的 install），" +
    "确认 jiti 仍按 web-search 的声明、pi-mailbox 成为 follow/lock 的依赖、vitest 从 write-guard 移除。\n" +
    "4) 清理：`pi-file-write-guard/node_modules`、`pi-mailbox/bin/__pycache__`（若在）、`/tmp/wsleak`。\n" +
    "5) CHANGELOG：9 包各有一个 `## Unreleased`（前序 lane 已写部分），补齐本批其余条目，特别是：" +
    "pi-auto/handoff/lock 的 **sendUserMessage 必须带 deliverAs** 修复（pi 在 streaming 时缺 streamingBehavior 会抛 " +
    "`Agent is already processing...`；pi-auto 的 timer/bg 唤醒此前被静默吞掉）、wechat 单元模板化/退出码、web 的 .ts specifier/keyring 异步、mailbox contract .mjs/Node bin、context 文案、guard vitest→node:test、lock 的 fork 归位。不 bump version。\n" +
    "6) registry/README：`pi-plugins refresh` 后 `pi-plugins check` 无漂移；手工修描述漂移（wechat 安装/linger、lock 的 fork 归属、mailbox contract 出口、web jiti 说明、handoff 去补丁）。`docs-health --brief` 修到 0 FAIL。\n" +
    "7) 全量记录：`node pi-mailbox/bin/contract-check.mjs`、`bash .pi/plans/monorepo-20261206/gate.sh`、" +
    "`" + GATE + " --lane all`（types lane 未做完，typecheck 一项允许此时红，LANE.md 里明确列成唯一剩余红项）。" +
    "发现前序 lane 的明确 bug 做最小修复并记录。\n" +
    "注意：mailbox/lockfollow 两个 lane 的失败原因是 subagent acceptance gate 默认超时（~2min）撞上 lock 两进程用例 2m8s，" +
    "不是判据红；不要因此改测试时长或放宽断言。",
});

const types = await runs.run("types", {
  label: "typecheck 门与修类型",
  agent: "worker",
  model: MODEL,
  output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/types/LANE.md",
  gate: gate("types", 1800000),
  options: { timeoutMs: 120 * 60 * 1000 },
  task:
    common + "\n\n" +
    "你的边界：根 tsconfig.json（新建）、各包 tsconfig.json、根与各包 package.json 的 scripts 行、.github/workflows/ci.yml、" +
    "为消除类型错误所需的最小源码类型修复（不改运行时行为、不加 `as any`）。\n" +
    "任务：\n" +
    "1) 根 `tsconfig.json`：nodenext / target es2023 / strict / skipLibCheck / allowImportingTsExtensions / noEmit / types:[\"node\"]；" +
    "include 覆盖 TS 包（pi-agent-handoff、context-meter、pi-mailbox、pi-auto、web-search、pi-wechat-gateway、pi-session-lock 的 .ts）。" +
    "pi-mailbox 在 contract-mjs lane 之后有 .mjs + .d.mts（或 allowJs），确保 TS 能解析；pi-session-follow 的 lib/*.js 不纳入。" +
    "每包 `tsconfig.json` extends 根 + 自己的 include；pi-file-write-guard 已有更严的 tsconfig，保留其选项并确保仍过。\n" +
    "2) 根 package.json 加 `typecheck`（`tsc --noEmit -p tsconfig.json`）；需要时每包加同名 script。\n" +
    "3) 修所有类型错误（约 30 处，方向：工具 execute 缺 `details` 就补；pi 类型缺口用 `as unknown as X` + 注释；不放宽 schema）。\n" +
    "4) CI 在 packages job 的 install 之后加一步 `npm run typecheck`。\n" +
    "验收：`npm run typecheck` rc=0；`" + GATE + " --lane all` rc=0（gates 已绿，除非你的改动引入回归）。",
});

const review = await runs.run("review", {
  label: "独立复核整改结果",
  agent: "reviewer",
  model: "custom.ustc-pool/ustc-dsf2",
  output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/review/REVIEW.md",
  options: { timeoutMs: 60 * 60 * 1000 },
  task:
    "只读复核者（fresh context）。仓库 " + REPO + "，工作树是未提交改动。禁止改文件 / git add / commit / stash / npm install。\n" +
    "先读 " + PLAN + "、.pi/plans/plugin-audit-20261207/REPORT.md、gate.sh、全部 lanes/*/LANE.md。\n" +
    "核对：\n" +
    "1) `" + GATE + " --lane all` rc=0；`node pi-mailbox/bin/contract-check.mjs` fail=0；`bash .pi/plans/monorepo-20261206/gate.sh` rc=0；`npm run typecheck` rc=0。\n" +
    "2) 边界：`git status --porcelain` 全部落在 PLAN lane 表允许范围；根文件只由 gates/types 动。\n" +
    "3) 逐条对 REPORT 的 4 P1 / 11 P2 / 6 P3 判定：真修 / 只改注释 / 未动。特别核查：wechat 单元渲染+linger；handoff 无 python/无 dist 补丁/无 env 写入；" +
    "web 无 `.js`→`.ts` 隐式依赖（bin 除外）且 config.ts 无同步子进程；mailbox contract 是纯 .mjs 且 npm 安装态 bin 用例真跑（看用例是否只 SKIP 假绿）；" +
    "follow/lock 真复用 contract；fork 真移出 lock；context 无本机规则号；guard 未删用例；pi-auto 孤儿/轮转有机检用例；" +
    "monorepo 门是白名单而非掩盖；typecheck 真绿且 CI 有步骤；**sendUserMessage 全部带 deliverAs**（含 pi-auto waker 的回归用例）。\n" +
    "4) 反作弊：删测试/放宽断言/`as any`/bump version/新 systemd 单元/未声明依赖/`shell:true`/把 lock 测试改短绕过超时。\n" +
    "输出 ≤40 行：`verdict: pass|blocked`（有 P0/P1 必须 blocked）+ findings 按 P0/P1/P2（证据+修法）+ 可提交/不可提交结论。",
});

return {
  contract: { ok: contract.ok, output: contract.outputReference },
  gates: { ok: gates.ok, output: gates.outputReference },
  types: { ok: types.ok, output: types.outputReference },
  review: { ok: review.ok, output: review.outputReference },
};
