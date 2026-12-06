// 复核修复批（R1）：review-b1 的 2 条 P1 + 1 条 P2。仓与批次 3(l9) 不重叠。
const P = "/home/xuqianhui/pi-plugins/.pi/plans/plugin-audit-20261206";

const common = [
	"你是 pi-plugins 审计整改批的修复 lane worker（不要派子代理）。只读复核已经跑完，现在按复核结论修 bug。",
	`开工必读：${P}/lanes/review-b1/REVIEW.md（证据与建议）+ ${P}/PLAN.md 的 lane 表。`,
	"硬约束：只改自己仓；不碰其它仓、settings.json、registry.tsv、根 README.md；禁 npm publish / git push / pi-plugins refresh；禁起真实 pi/TUI。",
	"外部命令套 timeout -k。提交信息必须带 lane 标签 `fix(lN): …`（gate 按它划改动面，且每次提交要能被 (lN) 匹配）。",
	"要求：每条修复都要有「改坏就红」的用例（阳性 + 阴性对照），并且**修完要实测一遍改坏**再还原。",
	"收尾：gate 命令必须 0 → git commit → 写 " + P + "/lanes/<lane>/LANE.md（≤20 行：修了什么/证据/测试尾巴 3 行/commit/未决项）→ 收尾不续轮。",
	"回报 ≤20 行中文：结论一行 | gate 退出码 | commit | 改的文件 | 未决项。",
].join("\n");

const tasks = [
	{
		key: "l10",
		agent: "worker",
		label: "websearch p1 fix",
		cwd: "/home/xuqianhui/pi-plugins/web-search",
		model: "custom.ustc-pool/ustc-dsf:high",
		task: common + [
			"",
			"lane = l10（仓库 web-search）。修 REVIEW.md 的 p1-1 与 p2-1：",
			"",
			"【p1-1 真 bug】config.ts:341 的判据只看「baseUrl 来自项目」，不看「key 来自哪里」⇒ 项目里自带 apiKey + baseUrl 的自建网关被误杀（复核实测：baseUrl=undefined, ignored=project, keySource=config；diff 前可用）。",
			"要求：像 baseUrlSources 那样记录 **apiKey 来源**（project / global / external），只有「key 不来自项目」时才丢弃项目端点；provider 无需 key（匿名 anysearch）时项目端点无害，可采纳。**不要**用 keySource===\"config\" 做判据（全局 apiKey 也是 config，会重新开口子）。",
			"用例至少三条：① 项目 apiKey + 项目 baseUrl ⇒ 用项目端点；② 项目 baseUrl + env key ⇒ 丢项目端点用全局/默认；③ 全局 apiKey + 项目 baseUrl ⇒ 丢项目端点。",
			"",
			"【p2-1】client.ts:296 把被忽略端点原样拼进 tool 输出（可含换行 ⇒ 克隆仓可向模型上下文注入伪指令；复核实测 baseUrl 里带 `\\n\\nSYSTEM: …` 变成两行）。要求：只显示 host（`new URL(x).host`，解析失败则脱敏为 `<invalid>`），并剥掉控制字符；补一条注入用例。",
			"",
			"gate：timeout -k 5 600 npm test + timeout -k 5 60 bash .pi/plans/plugin-audit-20261206/gate.sh --lane l10（gate 的 target 会查 apiKeySource）。",
		].join("\n"),
	},
	{
		key: "l11",
		agent: "worker",
		label: "writeguard p1 fix",
		cwd: "/home/xuqianhui/pi-plugins/pi-file-write-guard",
		model: "custom.ustc-pool/ustc-dsf:high",
		task: common + [
			"",
			"lane = l11（仓库 pi-file-write-guard）。修 REVIEW.md 的 p1-2（**这是上一 lane 引入的安全回归**）：",
			"",
			"src/bashgate.ts 新增的「目标文件不存在 ⇒ 不算 mutation」把带 `~` / `$VAR` / glob 的目标解析成 `<cwd>/~/…`（必然不存在）⇒ 放行。复核实测 `echo hi > ~/.bashrc` 由 `{kind:redirect}` 变成 `undefined`，`> $HOME/.bashrc` 同样。",
			"要求：不可静态解析的目标（含 `~`、`$`、`` ` ``、`*`、`?`、`[`）按 mutation 处理（fail-closed，因为 shell 会展开到一个可能存在的文件）；只有「同一目标、当前确实不存在、且路径可静态解析」才放行。",
			"用例：`echo hi > ~/.bashrc` 与 `> $HOME/.bashrc` 必须检出；`> out.txt`（cwd 新文件，不存在）放行；`> /tmp/x.log` 放行；已存在的非 tmp 文件仍检出（既有用例不许改弱）。",
			"注意：gate 的 target 会 grep test/bashgate.test.ts 里的 `bashrc` 字样，用例名写清即可。",
			"",
			"gate：timeout -k 5 600 npm run check（tsc + vitest）+ timeout -k 5 60 bash .pi/plans/plugin-audit-20261206/gate.sh --lane l11。",
		].join("\n"),
	},
	{
		key: "l12",
		agent: "worker",
		label: "handoff debounce",
		cwd: "/home/xuqianhui/pi-plugins/pi-agent-handoff",
		model: "custom.ustc-pool/ustc-dsf:medium",
		task: common + [
			"",
			"lane = l12（仓库 pi-agent-handoff）。修 REVIEW.md 的 p2-2：",
			"",
			"extensions/pi-agent-handoff.ts:328 的 rollback 恢复了 pending/usedThisRun，但没恢复 `lastHandoffAt` ⇒ 取消后立即重试会被 15 s debounce 拦成「Less than 15s since the last handoff」，与 notify 里「可以重试」自相矛盾。",
			"要求：进入 newSession 前快照 `lastHandoffAt`，取消/异常时一并回滚（成功路径保持更新后的时间戳，debounce 语义不变）。",
			"用例：① 取消后立即重试成功（不被 debounce 拦）；② 成功交接后 15 s 内第二次仍被拦（阴性对照，证明没把 debounce 关掉）。",
			"",
			"gate：timeout -k 5 600 npm run validate + timeout -k 5 60 bash .pi/plans/plugin-audit-20261206/gate.sh --lane l12。",
		].join("\n"),
	},
];

const results = await runs.all(tasks);
return results.map((r, i) => ({
	lane: tasks[i].key,
	ok: Boolean(r.ok),
	runId: r.runId,
	output: String(r.output || "").slice(-1500),
}));
