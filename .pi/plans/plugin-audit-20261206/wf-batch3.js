// 批次 2：l7(pi-auto) / l8(8 仓 package.json) / 独立 reviewer 复核批次 1 的安全敏感 diff。
const P = "/home/xuqianhui/pi-plugins/.pi/plans/plugin-audit-20261206";

const common = [
	"你是 pi-plugins 审计整改批的一个 lane worker（不要派子代理）。",
	`开工先读 ${P}/PLAN.md 对应 lane 段 与 ${P}/REPORT.md 对应小节。`,
	"硬约束：只改自己 lane 边界内的文件；不碰其它仓源码、~/.pi/agent/settings.json、registry.tsv、根 README.md；禁 npm publish / git push / pi-plugins refresh；禁起真实 pi/TUI（需要真 pi 的用例写 exit 77 诚实 SKIP）。",
	"外部命令一律套 timeout -k（例：timeout -k 5 600 npm test）。",
	"提交信息必须带 lane 标签 `fix(lN): …`（gate 按它划改动面）。",
	"收尾：跑 gate 命令必须 0 → 边界内 git commit → 写 " + P + "/lanes/<lane>/LANE.md（≤20 行：改动/测试尾巴 3 行/commit hash/未决项）→ 收尾不续轮。",
	"回报 ≤20 行中文：结论一行 | gate 退出码 | commit 列表 | 改了哪些文件 | 未决项。",
].join("\n");

const tasks = [
	{
		key: "l9",
		agent: "worker",
		label: "contract gate",
		cwd: "/home/xuqianhui/pi-plugins",
		model: "custom.ustc-pool/ustc-dsf:high",
		task: common + [
			"",
			"lane = l9（跨仓契约 gate 落地，批次 3；此时 l7 已在 pi-auto 提交过，你只再加自己的 (l9) 提交）。",
			"背景：REPORT §3 指出 mailboxRoot 有 5 份实现、atomicWrite 6 份，唯一跨仓契约 gate 躺在 .pi/plans/plugin-interface-remediation-20261205/contract-check.mjs 且已陈旧（pass=14 fail=7，FAIL 全在检查已删除的 pi-sub-view/pi-sessions-index/pi-undo/pi-review-chain）。",
			"要做：",
			"1) 新建 pi-mailbox/bin/contract-check.mjs：以旧脚本 C1–C13 为底，只保留仍然有效的检查（信箱根 5 份同式、contract.md 与读方一致、core.mjs CORE_API_VERSION、autoRoot 与 bash 逐字一致、plan.json v>2 拒写、wechat vendor 精确版本+探针、handoff auto 前置判据、write-guard 缺 truncation 按截断）；删掉所有退役插件检查。",
			"2) 路径推导：从脚本自身位置向上找含 registry.tsv 与 pi-agent-handoff 的目录当 pi-plugins 根；找不到打印 SKIP 并 exit 77（不许假装 PASS）。只读源码/import 模块，不联网、不改产品代码，临时目录用 mkdtemp。",
			"3) 5 个写方仓的 .github/workflows/ci.yml 各加一步：`node ../pi-mailbox/bin/contract-check.mjs || [ $? -eq 77 ]`（CI 里是单仓 checkout，没有兄弟目录 ⇒ 走 77 诚实 SKIP；本机有兄弟目录时才是真检查）。仓：pi-mailbox pi-auto pi-session-lock pi-session-follow pi-wechat-gateway。",
			"4) 阴性控制（必须做完并记录）：临时把 pi-session-lock/core.mjs 的 mailboxRoot 优先级改坏 → node pi-mailbox/bin/contract-check.mjs 必须 FAIL；还原后再跑必须全 PASS。",
			"5) pi-mailbox README 加一节「跨仓契约怎么跑」，CHANGELOG 记一条。",
			"验收：node pi-mailbox/bin/contract-check.mjs 全 PASS；阴性控制有 FAIL 记录；5 仓 npm test 仍绿。",
			"提交：pi-mailbox 一个 `feat(l9): …`；5 个含 ci.yml 的仓各一个 `ci(l9): …`。LANE.md 列 hash。",
		].join("\n"),
	},
];

const results = await runs.all(tasks);
return results.map((r, i) => ({
	lane: tasks[i].key,
	ok: Boolean(r.ok),
	runId: r.runId,
	output: String(r.output || "").slice(-1800),
}));
