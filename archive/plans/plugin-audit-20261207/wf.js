// 第 5 轮插件审计整改 workflow（plugin-audit-20261207）
// 6 个 wave 顺序：3 并行 → 2 并行 → lockfollow → gates → types → reviewer
// 纪律见 .pi/plans/plugin-audit-20261207/PLAN.md（文件互斥、不提交、不 npm install、不碰根文件）

const REPO = "/home/xuqianhui/pi-plugins";
const PLAN = ".pi/plans/plugin-audit-20261207/PLAN.md";
const REPORT = ".pi/plans/plugin-audit-20261207/REPORT.md";
const GATE = "bash .pi/plans/plugin-audit-20261207/gate.sh";
const MODEL = "custom.ustc-pool/ustc-dsf";

const common =
  "仓库 " + REPO + "（npm workspace monorepo，Node 22.19，无构建步骤）。\n" +
  "先读 " + PLAN + " 与 " + REPORT + " 的对应条目，再读同目录 gate.sh。\n" +
  "硬纪律：只改本任务列出的文件；不 git add/commit/stash；不 npm install；不跑仓级全量测试；" +
  "不碰根 package.json / package-lock.json / .github / README.md / registry.tsv；不 bump version、不发布。\n" +
  "验收：`" + GATE + " --lane LANE_NAME` 必须 rc=0（命令在仓库根跑）。若 gate 里某条不是你范围内的红项，" +
  "不要越界改别人文件，写进 LANE.md 的「阻塞/跨 lane」并继续做完自己能做的。\n" +
  "最终回答 = LANE.md 正文（≤60 行）：① 边界 ② 改动清单 file:line ③ 验收读数（命令+关键输出）④ 未做/风险/跨 lane 事项。";

const wave1 = await runs.all([
  {
    key: "wechat",
    label: "wechat systemd 可移植",
    agent: "worker",
    model: MODEL,
    output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/wechat/LANE.md",
    gate: GATE + " --lane wechat",
    options: { timeoutMs: 45 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "wechat") + "\n\n" +
      "你的边界：pi-wechat-gateway/**（可只读参考其他包，不改）。\n" +
      "任务：\n" +
      "1) §1.1 systemd 安装可移植：`src/main.ts` 的 install() 现在 copyFileSync 一个写死本机路径的单元。" +
      "改成『按运行态生成单元』：WorkingDirectory = 包根；ExecStart = <process.execPath> <包根>/bin/pi-wechat-gateway.mjs run" +
      "（不能用 src/main.ts，Node 拒绝剥离 node_modules 下的 .ts）；加 `EnvironmentFile=-%h/.config/pi-wechat-gateway.env`，" +
      "删掉 7890 代理与 ustc/edu 域名硬编码；systemd/pi-wechat-gateway.service 保留为『模板/示例』但不得含本机路径与代理字面量。" +
      "把渲染逻辑抽成纯函数（export，供测试）并加 1 条测试：临时 HOME + 假包根 → 单元里无 `pi-plugins|7890|/home/`，" +
      "ExecStart 指向的文件真实存在。install 成功后再自检一次 ExecStart 目标存在，不存在则报错退出（不要留下坏单元）。\n" +
      "2) 首装引导：install 的输出按 login → start → status 顺序给下一步，并明确 `loginctl enable-linger $USER`" +
      "（不启用时退出登录 systemd --user 会停，网关是单通道，停 = 全仓收不到消息）；README 安装节同步这三步 + linger + 排障一行" +
      "（`systemctl --user status` / `journalctl --user -u pi-wechat-gateway`）。`install` 在 systemctl 不可用时给出 4 号退出码与人话。\n" +
      "3) §2.10 退出码：在 main.ts 用命名常量统一 0 成功 / 2 用法 / 3 前置（无凭据、单元未安装）/ 4 环境（systemd/网络/vendor）/" +
      "78 配置（vendor 探针缺符号或 Node 无类型支持）；README 的退出码表同步；tests 里对应用例跟着改。\n" +
      "4) §2.8：package.json 加 `exports`（CLI 包给 `{\"./cli\":\"./src/main.ts\"}` 或 `{\".\":\"./src/main.ts\"}`，二选一并注释）、" +
      "`repository.url` 改 https://github.com/xiaquwan1001/pi-plugins + `repository.directory: \"pi-wechat-gateway\"`；bugs/homepage 同步。\n" +
      "5) §2.3：`SUPPORTED_PROTOCOL_VERSIONS` 保留但加注释『由 contract-check 对拍 pi-mcp』，并从模块 export（已 export 则确认）。\n" +
      "验收：`npm test -w pi-wechat-gateway` 全绿（含 npm-install 打包门）、`npm pack --dry-run -w pi-wechat-gateway`、`" + GATE + " --lane wechat`。\n" +
      "注意：gates lane 之后会给 pi-mcp 版本对拍加机检；你只需保证常量可读、行为不变。",
  },
  {
    key: "web",
    label: "web-search 接口与依赖",
    agent: "worker",
    model: MODEL,
    output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/web/LANE.md",
    gate: GATE + " --lane web",
    options: { timeoutMs: 45 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "web") + "\n\n" +
      "你的边界：web-search/**。\n" +
      "任务：\n" +
      "1) §2.1 去掉对 pi 私有 loader 的隐式依赖：`index.ts`/`config.ts`/`providers.ts`/`client.ts`/`tools.ts` 里的内部 import" +
      "从 `./x.js` 改成 `./x.ts`（10 处）；删 `test/ts-resolve.mjs`，package.json 的 test 改 `node --test 'test/*.test.mjs'`" +
      "（dev 树不在 node_modules，Node 22.19 可直接剥离 .ts）。\n" +
      "2) `bin/jiti.mjs`：只保留 `require.resolve(\"jiti\")`（本包声明依赖），删掉『搜索 pi 安装树/pi-node/@earendil-works』的回退与相关注释；" +
      "报错时给 `npm i jiti` 的可执行提示。保留 jiti 是必要的：MCP bin 在 node_modules 下，Node 拒绝剥离那里的 .ts。" +
      "`bin/websearch.mjs`、`mcp-server.mjs` 对 .ts 的 import 不要改回 .js。\n" +
      "3) §2.6 keyring 异步：`config.ts` 去掉 `execFileSync`/`spawnSync`；keyring lookup/store 改成注入的异步 runner" +
      "（pi 扩展侧走 `pi.exec`，CLI/MCP 侧走 promise 化 spawn），`resolveRuntime` 变 async 并改 `tools.ts` 调用点；" +
      "保留 miss TTL 30s、可注入时钟与 lookup 的测试语义；超时默认 ≤5s 且可配 `PI_WEBSEARCH_KEYRING_TIMEOUT_MS`。" +
      "若 `secret-tool store` 只在 CLI 用到，可留在 `bin/websearch.mjs`（gate 只禁 config.ts 的同步子进程）。\n" +
      "4) §2.10 退出码：`bin/websearch.mjs` 统一 0/2/3/4/78（3 = 缺 key/zone 等前置，4 = 全后端失败/网络不可用，78 = 配置非法），" +
      "README 与测试同步。\n" +
      "5) §2.8：package.json 加 `exports`（至少 `{\".\":\"./index.ts\",\"./tools\":\"./tools.ts\"}`），" +
      "repository.url 改 https monorepo + `repository.directory: \"web-search\"`，files 去掉已删文件。\n" +
      "验收：`npm test -w web-search` 全绿（无 --import 钩子）、`npm pack --dry-run -w web-search`、`" + GATE + " --lane web`。" +
      "若删除 jiti 回退导致某条测试只能在安装态跑，用 SKIP 注明前提，不要假绿。",
  },
  {
    key: "handoff",
    label: "handoff 去 python 补丁",
    agent: "worker",
    model: MODEL,
    output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/handoff/LANE.md",
    gate: GATE + " --lane handoff",
    options: { timeoutMs: 45 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "handoff") + "\n\n" +
      "你的边界：pi-agent-handoff/**，另外允许只改 pi-mailbox/bin/contract-check.mjs 里的 C11/C12 两条检查（不许动其他检查）。\n" +
      "背景（已核实）：上游 PR nicobailon/pi-subagents#3383 已合入 main（2026-11-27，7db673d），" +
      "新增 config.json 的 `sessionSwitch.policy|promptTimeoutMs|timeoutAnswer`；但 npm 最新 0.90.0 尚未发版、本机 0.90.0 也没有该配置。" +
      "所以：不再 monkey-patch 别人的 bundle，也不再改别人的 env。\n" +
      "任务：\n" +
      "1) 删除 `bin/pi-agent-handoff-patch`（Python）及 package.json 的 bin/files/validate 里所有引用；README 的 pi-subagents bridge 节改写成" +
      "『上游已支持（要求 pi-subagents ≥ 包含 #3383 的版本）；handoff 只探测并提示，不修改别人的安装』；CHANGELOG 加 Unreleased。\n" +
      "2) 新增只读能力探测（建议 `extensions/pi-subagents-support.ts`，无 pi 依赖、可单测）：" +
      "用 `createRequire(import.meta.url).resolve(\"pi-subagents/package.json\")` 定位已装包（失败再试 `~/.pi/agent/npm/node_modules/pi-subagents`），" +
      "读 version，并读其 `src/extension/config.ts` 或 `bundle/*.js` 中是否存在 `sessionSwitch`（只读、不写、缓存一次）。" +
      "返回 `{ found, version, supportsSessionSwitch, configPath, configuredPolicy }`，configPath 按 pi-subagents 的约定（`~/.pi/agent/pi-subagents.json` 或它自己的 config）只读解析。" +
      "3) 行为：`session_start` 时若 `PI_AUTO_HANDOFF=auto` 或本会话曾显式 handoff 而（a）不支持 sessionSwitch → notify 一次「上游已合入待发版；" +
      "有后台子代理时别无人值守交接」；（b）支持但 policy 仍是 ask → notify 一次，给出可复制的 config 片段。提示每进程只一次，落日志。" +
      "删除对 `process.env.PI_SUBAGENTS_SWITCH_*` 的写入与同步；`agent-handoff.json` 的 switchPolicy 仅作为提示依据（或标 deprecated），不要静默丢行为。" +
      "4) 测试：用临时目录造假 pi-subagents（package.json + config.ts 片段）覆盖 不支持/支持未配/支持已配 三种提示 + 断言不写 env、不写文件；" +
      "原有 42 例保持绿；`npm pack --dry-run` 不含 patch 脚本。\n" +
      "5) 更新 contract-check：C11 改「无 bin/pi-agent-handoff-patch、package.json validate 不依赖它、探测器存在且只读」；" +
      "C12 改「validate = test + check + pack:dry（无 patch --check）」。C14/C15 不要动。\n" +
      "验收：`npm test -w pi-agent-handoff`、`npm pack --dry-run -w pi-agent-handoff`、`node pi-mailbox/bin/contract-check.mjs` 里 C11/C12 PASS、" +
      "`" + GATE + " --lane handoff`。",
  },
]);

const wave2 = await runs.all([
  {
    key: "mailbox",
    label: "mailbox 契约收敛",
    agent: "worker",
    model: MODEL,
    output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/mailbox/LANE.md",
    gate: GATE + " --lane mailbox",
    options: { timeoutMs: 60 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "mailbox") + "\n\n" +
      "你的边界：pi-mailbox/**、pi-session-follow/lib/mailbox.js 与 pi-session-follow/package.json（仅依赖/元数据行）、" +
      "pi-session-lock/core.mjs（仅 mailboxRoot/readPresence/sendToMailbox 相关）与 pi-session-lock/package.json（仅依赖/元数据行）、" +
      "contract-check 的 C1/C3 两条。\n" +
      "任务（REPORT §2.2/2.4/2.9/3.2）：\n" +
      "1) pi-mailbox 拆文件：`src/paths.ts`（mailboxRoot/expandHomeTilde/日志目录）、`src/presence.ts`、`src/delivery.ts`（planDelivery/drain）、" +
      "`src/gc.ts`、`src/log.ts`（logLine + 原子轮转）、`src/contract.ts`（对外纯 Node 面：mailboxRoot/expandHomeTilde/writePresenceFile/readPresence/" +
      "writeMessage/atomicWriteJson/rotateLog）；`index.ts` 只留扩展装配与事件，re-export 兼容旧名（CONTRACT_VERSION 等）。" +
      "模块级 `const MAILBOX/PRESENCE_DIR/...` 全部改成函数（每次现取 env），补 1 条测试「import 之后再设 PI_MAILBOX_DIR 仍生效」。" +
      "package.json 加 `exports: {\".\":\"./index.ts\",\"./contract\":\"./src/contract.ts\"}`、files 加 src。" +
      "2) `bin/mailbox-send` 改 Node（保留参数/输出/--list/--pid/--follow-up/-n；退出码 0 成功/2 用法/3 前置），删除 files 里的 `!bin/__pycache__` 与目录。" +
      "3) 复用：follow 的 `lib/mailbox.js` 改为从 `pi-mailbox/contract` import 并 re-export 原导出名（mailboxRoot/readPresence/findPresenceBySession/sendToMailbox），" +
      "package.json 加 `\"pi-mailbox\": \"^0.7.0\"`；lock 的 core.mjs 同样 import + re-export（保持 CORE_API 面与 C1 可导入）。" +
      "三者写消息/原子写统一走 contract 的 `atomicWriteJson`（tmp+rename，rename 后 fsync 目录）。pi-wechat-gateway **不要动**（保持独立实现，由 gate 对拍）。\n" +
      "4) §3.2 轮转原子：`rename(file, file + \".\" + process.pid)` 再清理旧 `.1`，不要 stat→rename 覆盖。\n" +
      "5) follow/lock 的 package.json 元数据（repository https monorepo + directory、exports 已有则保留）；CHANGELOG 各加 Unreleased。\n" +
      "6) contract-check C1 更新为「三份（mailbox 本体、lock 转出、follow 转出）+ wechat 独立实现，行为同式」；C3 适应拆文件。\n" +
      "验收：`npm test -w pi-mailbox`（45 例 + 新例）、`npm test -w pi-session-follow`、`npm test -w pi-session-lock`、" +
      "`node pi-mailbox/bin/contract-check.mjs` 全 PASS、`npm pack --dry-run -w pi-mailbox`、`" + GATE + " --lane mailbox`。" +
      "注意：wave2 与 small lane 并行，它只改 context-meter/guard/pi-auto，契约门里涉及 pi-auto 的检查留到 gates lane 全量跑。",
  },
  {
    key: "small",
    label: "小包清理与拆分",
    agent: "worker",
    model: MODEL,
    output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/small/LANE.md",
    gate: GATE + " --lane small",
    options: { timeoutMs: 60 * 60 * 1000 },
    task:
      common.replace("LANE_NAME", "small") + "\n\n" +
      "你的边界：context-meter/**、pi-file-write-guard/**、pi-auto/**。\n" +
      "任务：\n" +
      "1) §2.7 context-meter：`MEANING`/`verdict`/README 去掉本机「规则 23」措辞（中性：40% 开始准备交接、60% 优先收口、80% 立即收口/交接）；" +
      "新增 `PI_CONTEXT_READOUT_ADVICE`（off 可关；或 JSON 覆盖三段文案）并在 README 说明；测试断言不含「规则 23」、off 时不注入。" +
      "2) §3.4 write-guard：`src/config.ts` 的 `mode`/`requireRead`/`checkStaleness` 三个 legacy 键标 `@deprecated since 0.3.4`，" +
      "读到其中任一键时用 `ctx.ui.notify`（无 UI 静默）提示一次并给替代键；行为不变。" +
      "3) §2.11a write-guard 测试框架：把 vitest 用例 1:1 迁到 `node:test`（测试文件可留 .ts，Node 22.19 直接剥离；用 assert 替 expect）；" +
      "迁完删 vitest 依赖/config、`npm run check` 改成 typecheck + node --test。若某用例依赖 vitest 特性无法 1:1，保留该文件并在 LANE.md 写明理由，**不许删用例**。" +
      "4) §3.1 pi-auto：`session_start` 加清理孤儿 bg（`units/bg`：索引里 pid≤1 或 pid 不存在 → 删条目；对应 `bg/<id>/` 目录保留 1 天后由新逻辑清）；" +
      "加 1 条单测。\n" +
      "5) §3.3 pi-auto audit.log 轮转：`kit/paths.ts` 的 audit() 加 2 MiB 轮转（`audit.log.1`，与 mailbox logLine 同式，注释说明同式但不互相依赖）；" +
      "加 1 条单测（可用临时 PI_AUTO_AGENT_STATE）。\n" +
      "6) 三个包的 package.json 元数据（repository https monorepo + directory；exports 若缺则补最小面）；CHANGELOG 各加 Unreleased。" +
      "context-meter 的 npm 包名是 pi-context-readout、目录是 context-meter，别改错。\n" +
      "验收：`npm test -w context-meter`、`npm test -w pi-auto`、`npm run check -w pi-file-write-guard`、`npm pack --dry-run -w pi-auto`、" +
      "`" + GATE + " --lane small`。wave2 与 mailbox lane 并行，不要碰 pi-mailbox/follow/lock 文件。",
  },
]);

const lockfollow = await runs.run("lockfollow", {
  label: "lock/fork 职责拆分",
  agent: "worker",
  model: MODEL,
  output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/lockfollow/LANE.md",
  gate: GATE + " --lane lockfollow",
  options: { timeoutMs: 60 * 60 * 1000 },
  task:
    common.replace("LANE_NAME", "lockfollow") + "\n\n" +
    "你的边界：pi-session-lock/{extensions,lib,package.json,README.md,CHANGELOG.md,test}、" +
    "pi-session-follow/{fork.js,lib,test,extensions,package.json,README.md,CHANGELOG.md,bin}。\n" +
    "背景：pi-session-lock 的 README 声称『本包只做锁』，但含 fork+重放（lib/fork.mjs、/session-lock-fork）与 paseo 探测。\n" +
    "任务：\n" +
    "1) fork+重放迁移：`pi-session-lock/lib/fork.mjs` → `pi-session-follow/fork.js`（保持 `forkSessionWithReplay` 名称与行为），" +
    "package.json exports 加 `\"./fork\": \"./fork.js\"`；lock 的 `/session-lock-fork` 改为从 `pi-session-follow/fork` import（lock 已依赖 follow）；" +
    "fork 单测迁到 follow/test/fork.test.mjs 并从 lock 删除；lock 的 files/README 表格更新为『fork 实现归 pi-session-follow，本包只做派发』。\n" +
    "2) paseo 抽离：`core.mjs` 里 `detectPaseo`/`paseoManaged` 及仅它们用的 helpers 移到 `lib/integrations/paseo.mjs`，" +
    "core 用 `export * from \"./lib/integrations/paseo.mjs\";` 保持 CORE_API 导出名字不变；README 写清 paseo 是可选集成。" +
    "3) README 口径：开头改「锁 + 冲突转交（follow / fork 实现分别在 pi-session-follow）」；能力表、命令表同步；" +
    "CORE_API_VERSION 若因为文件移动需要升，就升并写 README 冻结面。\n" +
    "4) §3.6 follow bin：README 注明 `bin/pi-session-follow` 需要 PATH 里有 `pi`（它会 exec pi --no-session /follow）。\n" +
    "5) 元数据：两个包 repository https monorepo + directory；CHANGELOG 各加 Unreleased。\n" +
    "验收：`npm test -w pi-session-lock`、`npm test -w pi-session-follow`、`npm pack --dry-run -w pi-session-lock`、`npm pack --dry-run -w pi-session-follow`、" +
    "`" + GATE + " --lane lockfollow`。前两个 wave 已把 mailbox 契约抽到 pi-mailbox/contract，复用即可，不要回退。",
});

const gates = await runs.run("gates", {
  label: "门禁/仓库收口",
  agent: "worker",
  model: MODEL,
  output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/gates/LANE.md",
  gate: GATE + " --lane gates",
  options: { timeoutMs: 90 * 60 * 1000 },
  task:
    common.replace("LANE_NAME", "gates") + "\n\n" +
    "你是收口 lane：前 6 个 lane 已改完，你做门禁/仓库面/跨包 fallout，不再改产品语义（只做最小修复）。\n" +
    "你的边界：根 package.json / package-lock.json / .github/** / README.md / registry.tsv / sessions.md /" +
    ".pi/plans/monorepo-20261206/gate.sh / 各包 CHANGELOG.md；以及为让门变绿所需的最小跨包修复（必须写进 LANE.md）。\n" +
    "任务：\n" +
    "1) §1.3 monorepo 门：当前 3 条陈旧红（A:files:pi-auto 的 1.0/2.0 故意删除项、A:blob:pi-auto、A:blob:pi-mailbox）。" +
    "在 gate.sh 里用白名单/新的『故意删除』清单修好（注释写清为什么、指向哪个 commit/RERORT），不要重建快照掩盖历史；" +
    "同时在 `.github/workflows/ci.yml` 增加一步 `bash .pi/plans/monorepo-20261206/gate.sh --fast`（CI 无快照时应 SKIP 而不是 FAIL，验证一次）。\n" +
    "2) lock 同步：`npm install --package-lock-only --ignore-scripts --no-audit --no-fund`，确认 package-lock 与各包依赖变化一致（web 去/留 jiti、mailbox 新增 pi-mailbox 依赖）。\n" +
    "3) 残留清理：`pi-file-write-guard/node_modules`、`pi-mailbox/bin/__pycache__`（若仍在）、`/tmp/wsleak`（若存在）删除；确认 `git status` 只含本批有意改动。\n" +
    "4) CHANGELOG：9 个包各加 `## Unreleased`（只写本批改动，中文即可，不 bump version）。\n" +
    "5) registry/README：`pi-plugins refresh` 后 `pi-plugins check` 无漂移；手工修正描述漂移（wechat 安装方式/linger、lock 的 fork 归属、mailbox 新出口、" +
    "web 的 jiti 说明、handoff 去补丁）。`docs-health --brief` 修到 0 FAIL。\n" +
    "6) 全量验收并记录读数：`node pi-mailbox/bin/contract-check.mjs`、`bash .pi/plans/monorepo-20261206/gate.sh`、" +
    "`" + GATE + " --lane all`（types lane 还没做，typecheck 一项允许此时红——在 LANE.md 明确列出剩余唯一红项是 typecheck）。" +
    "若发现前序 lane 的明确 bug，做最小修复并记录 file:line。\n" +
    "不要 push、不要发布、不要 bump version。",
});

const types = await runs.run("types", {
  label: "typecheck 门与修类型",
  agent: "worker",
  model: MODEL,
  output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/types/LANE.md",
  gate: GATE + " --lane types",
  options: { timeoutMs: 90 * 60 * 1000 },
  task:
    common.replace("LANE_NAME", "types") + "\n\n" +
    "你的边界：根 tsconfig.json（新建）、各包 tsconfig.json、根与各包 package.json 的 scripts 行、.github/workflows/ci.yml、" +
    "以及为消除类型错误所需的最小源码类型修复（不许改运行时行为、不许 `as any`）。\n" +
    "任务（REPORT §2.11b）：\n" +
    "1) 根 `tsconfig.json`：`module/moduleResolution: nodenext`、`target es2023`、`strict`、`skipLibCheck`、`allowImportingTsExtensions`、" +
    "`noEmit`、`types:[\"node\"]`，include 覆盖 8 个 TS 包（pi-session-follow 的 lib/*.js 不纳入；若它的 extensions/follow.js 需要，用 allowJs+checkJs=false 排除）。" +
    "每包 `tsconfig.json` extends 根 + 自己的 include（pi-file-write-guard 已有更严的，保留并 extends 根或保持独立且仍能通过）。\n" +
    "2) 根 package.json 加 `\"typecheck\": \"tsc --noEmit -p tsconfig.json\"`；需要时每包加同名 script。\n" +
    "3) 修掉所有类型错误（当前合计约 30 处：pi-session-lock 9、wechat 6、pi-auto 4+嵌套、web-search 3、mailbox 1、handoff 1）。" +
    "方向：工具 execute 返回值缺 `details` 就补 `details: {}`；pi 类型缺口用 `as unknown as X` 并注释原因；schema 类型收紧不要放宽。\n" +
    "4) CI 在 packages job 的 `npm install` 之后、`npm run <cmd>` 之前加一步 `npm run typecheck`。\n" +
    "5) 验收：`npm run typecheck` rc=0；`" + GATE + " --lane types` rc=0；所有包测试仍绿（至少跑 `" + GATE + " --lane all`，其中 gates 已绿）。\n" +
    "注意：gates lane 已把根 README/registry/lock 改好，不要回退；commit 由父代理做。",
});

const review = await runs.run("review", {
  label: "独立复核整改结果",
  agent: "reviewer",
  model: "custom.ustc-pool/ustc-dsf2",
  output: REPO + "/.pi/plans/plugin-audit-20261207/lanes/review/REVIEW.md",
  options: { timeoutMs: 60 * 60 * 1000 },
  task:
    "你是只读复核者（fresh context）。仓库 " + REPO + "。先读 .pi/plans/plugin-audit-20261207/{PLAN.md,REPORT.md,gate.sh} 与 8 个 lanes/*/LANE.md。\n" +
    "工作树是未提交改动（父代理还没 commit）。禁止修改任何文件、禁止 git add/commit/stash、禁止 npm install。\n" +
    "逐项核对（每条给证据 file:line 或命令输出）：\n" +
    "1) 8 个 lane 的 gate：`" + GATE + " --lane <lane>` 逐个 rc=0；再跑 `" + GATE + " --lane all` rc=0。\n" +
    "2) 边界：`git status --porcelain` 的文件是否都落在 PLAN lane 表允许的集合内；有无越界文件（根文件归 gates/types）。\n" +
    "3) 逐条对照 REPORT 的 4 P1 / 11 P2 / 6 P3：哪几条真的修了、哪几条只是改注释/文档糊过去、哪几条没动。特别核查：" +
    "wechat 单元是否真的无本机路径/代理且 install 会渲染；handoff 是否彻底无 python/无 dist 补丁/无 env 写入；" +
    "web 是否真的无 `.js`→`.ts` 隐式依赖（bin 除外）且 config.ts 无同步子进程；mailbox 的 contract 出口是否真的被 follow/lock 复用；" +
    "fork 是否真的移出 lock；context-meter 是否无本机规则号；guard 是否没删用例；pi-auto 的孤儿/轮转是否有机检用例；" +
    "monorepo 门修的是白名单而不是掩盖；typecheck 是否真绿且 CI 有步骤。\n" +
    "4) 反作弊：有没有删测试/放宽断言/`as any`/版本 bump/新 systemd 单元/新增未声明依赖（`git diff -- package.json` 逐个看）/`shell:true`。\n" +
    "输出 ≤40 行：`verdict: pass|blocked`（有 P0/P1 必须 blocked）+ findings 按 P0/P1/P2 列出（每条含证据与修法），"
    + "最后给『可提交/不可提交』结论。不要修改文件。",
});

return {
  wave1: wave1.map((r) => ({ key: r.key, ok: r.ok, output: r.outputReference })),
  wave2: wave2.map((r) => ({ key: r.key, ok: r.ok, output: r.outputReference })),
  lockfollow: { ok: lockfollow.ok, output: lockfollow.outputReference },
  gates: { ok: gates.ok, output: gates.outputReference },
  types: { ok: types.ok, output: types.outputReference },
  review: { ok: review.ok, output: review.outputReference, structured: review.structuredOutput },
};
