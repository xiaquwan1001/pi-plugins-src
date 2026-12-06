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
		key: "l7",
		agent: "worker",
		label: "auto bg guard",
		cwd: "/home/xuqianhui/pi-plugins/pi-auto",
		model: "custom.ustc-pool/ustc-dsf:medium",
		task: common + [
			"",
			"lane = l7（仓库 pi-auto）。两件事（REPORT §2.1 / §4.1）：",
			"1) src/session/bg.ts:95 的 cancel 直接 process.kill(-job.pid)，而 :127 是 child.pid ?? -1 ⇒ pid=-1 会变成 kill(1)、pid=0 会打自己的进程组。要求：只在 job.pid > 1 时发信号；readJobs() 过滤 pid <= 1 的脏条目；单测覆盖 pid=-1/0 不发信号、正常 pid 发 -pid。",
			"2) package.json 的 files 含 test ⇒ npm 包带 41 文件/463 KB 且含 test/schedule.test.sh。要求：files 去掉 test；**pi-auto 的 package.json 由本 lane 独占**（l8 不碰它）。",
			"gate：timeout -k 5 600 npm run validate（unit + test:shell + check + pack:dry；确认 pack:dry 输出不再含 test/）。",
		].join("\n"),
	},
	{
		key: "l8",
		agent: "worker",
		label: "pkg metadata",
		cwd: "/home/xuqianhui/pi-plugins",
		model: "custom.ustc-pool/ustc-dsf:minimal",
		task: common + [
			"",
			"lane = l8（跨 8 仓，但**只许改各仓 package.json**；**不碰 pi-auto**，它归 l7）。",
			"仓列表：pi-agent-handoff context-meter pi-file-write-guard pi-session-lock pi-session-follow pi-mailbox web-search pi-wechat-gateway。",
			"目标（REPORT §4.3/§4.4）：",
			"1) engines.node 统一 >=22.19.0；web-search 允许 >=22.18.0（它直发 .ts）。已知缺口：pi-session-follow=「>=20」、web-search=「>=22」。",
			"2) 缺 homepage / bugs.url 的补上，从 repository.url 推导（git+https://github.com/x/y(.git) 与 git+ssh://git@github.com/x/y.git 都归一到 https://github.com/x/y）。已知缺口：pi-file-write-guard 两个都缺。",
			"3) 明确不做：不加 exports；不加 repository.directory；不改版本号。",
			"验收：每仓 npm pack --dry-run 成功；node -e 断言 engines/homepage/bugs.url 齐；pi-plugins check 无漂移（不要跑 refresh）；node pi-mailbox/bin/contract-check.mjs 若已存在则跑一遍（不存在就跳过，属 l9 范围）。",
			"提交：每仓一个 `chore(l8): …` commit；LANE.md 列出 8 个 hash（无改动的仓写「未改」）。",
		].join("\n"),
	},
	{
		key: "review-b1",
		agent: "reviewer",
		label: "review batch1",
		cwd: "/home/xuqianhui/pi-plugins",
		model: "custom.ustc-pool/ustc-dsf:high",
		task: [
			"你是独立 reviewer（非产出方），只读复核，**不许修改任何文件、不许 git commit**。",
			"",
			`背景：${P}/REPORT.md 是本轮审计；${P}/PLAN.md 是整改计划。批次 1 的 6 个 lane 已提交，你要独立复核其中最敏感的三份，并顺手对另外三份做 cheap 检查。`,
			"待复核提交（用显式 hash，不要用 @{u}..HEAD，因为其它 lane 还在同一仓提交）：",
			"  - l1 web-search：`git -C /home/xuqianhui/pi-plugins/web-search show f9362ab`（安全：项目级 baseUrl 信任边界 + keyring miss 缓存）",
			"  - l3 pi-session-lock：`git -C /home/xuqianhui/pi-plugins/pi-session-lock show fef3df2`（并发：死锁回收 rename 抢占）",
			"  - l6 pi-wechat-gateway：`git -C /home/xuqianhui/pi-plugins/pi-wechat-gateway show 92342fd`（权限 0600/0700 + 崩溃兜底）",
			"  - cheap：l2 a0c50e9（handoff 回滚）、l4 de17d63（write-guard 边界）、l5 9ddf405（follow 增量读）",
			"",
			"复核方法（必须做，不许只看 diff 猜）：",
			"  1) 对 l1/l3/l4/l5/l6 各自独立重跑 `timeout -k 5 600 bash .pi/plans/plugin-audit-20261206/gate.sh --lane lN`，记录退出码；",
			"  2) 关键判据自己做**阴性控制**（在 /tmp 的副本或临时改一处再还原，不许提交）：",
			"     - l1：把 resolveRuntime 的 baseUrl 改回 pc.baseUrl ⇒ 必须有测试变红；",
			"     - l3：把 rename 抢占换回 rmSync 直删 ⇒ 并发用例应能变红（跑 2 次看是否稳定红）；",
			"     - l5：把分块大小改成 Infinity 或去掉首 4 KiB 指纹 ⇒ 对应用例变红；",
			"  3) 语义审查（重点找「测试绿但语义错」）：",
			"     - l1：项目配置里同时带 apiKey+baseUrl 的合法自建网关场景是否被误杀？全局 baseUrl + 项目 key 的组合行为是否合理？`web_providers` 摘要是否会泄漏被忽略的端点（应只显示域名/脱敏）？",
			"     - l3：抢占后 owner.json 是否保证原子可见？`.reclaim.*` 残留是否会被 peek/prune 当成未知锁、是否可能永久卡住后续 claim？CORE_API_VERSION 与导出面是否真的没变？",
			"     - l6：`Restart=always` 在「没登录/没凭据」时会不会变成重启风暴（StartLimit 是否够）？崩溃 handler 会不会把明确的配置错误也变成 exit(1) 循环？",
			"  4) 抽查 l4 的 config 热重载是否有「测试里注入时钟、生产里没注入」的假绿。",
			"",
			"产出（写文件：" + P + "/lanes/review-b1/REVIEW.md，≤40 行；正文只放结论与证据，不复述 diff）：",
			"  每个 lane 一行：`lN | verdict=ok|blocked | gate 退出码 | 阴性控制结果 | 发现（p0/p1，没有就写 none）`",
			"  末尾 `## 建议` 列必须修（p0/p1）与可选（p2）两项，各自指到 file:line。",
			"回报到父会话（≤20 行）：每 lane 的 verdict 一行 + p0/p1 计数 + REVIEW.md 绝对路径。",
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
