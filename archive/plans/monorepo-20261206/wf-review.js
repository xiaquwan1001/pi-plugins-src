// monorepo 收敛的独立复核（P8）：只读，非产出方。
const P = "/home/xuqianhui/pi-plugins/.pi/plans/monorepo-20261206";

const results = await runs.all([
	{
		key: "review-mono",
		agent: "reviewer",
		label: "review monorepo",
		cwd: "/home/xuqianhui/pi-plugins",
		model: "custom.ustc-pool/ustc-dsf:high",
		task: [
			"你是独立 reviewer（非产出方），**只读**复核一次「9 个独立仓 → 单仓 monorepo」的收敛。不许修改文件、不许 git commit、不许 push/archive/发布。",
			"",
			"背景（先读）：",
			`  - ${P}/PLAN.md（收敛计划与不可改变的关键约束）`,
			"  - /home/xuqianhui/pi-plugins/.pi/plans/plugin-audit-20261206/REPORT.md（本轮审计基线）",
			"收敛前的每个仓都完整备份在 /home/xuqianhui/backups/monorepo-20261206/<dir>.repo（各自仍是 git 仓，HEAD = 收敛时状态），tracked 文件清单在同目录 <dir>.files。",
			"",
			"要证明的 5 件事（每件都要有可复现命令 + 真实输出，不接受「看起来对」）：",
			"",
			"1) **没丢文件**：对 9 个包，把 `git ls-tree -r HEAD:<dir>` 与 `git -C <backup>.repo ls-tree -r HEAD` 逐条比对（去掉前缀后 blob 必须一一相等）。已知**故意删除**：每个包的 `.github/workflows/ci.yml`（并入根 CI）与 4 个包的 `package-lock.json`（并入根 lock）⇒ 这两类允许缺失，但必须「全部 9 包都没有子 CI」「根只有一个 package-lock.json」。",
			"2) **历史没丢**：`git rev-list --count HEAD`、9 条 `Add '<dir>/' from commit …` subtree 合并、以及每个包最新一次 release/关键提交（例如 pi-session-lock 的 fe45b49、web-search 的 42fd4bb）在 `git cat-file -e` 下可达；再抽查 `git log --oneline --all -- <dir>/<某文件>` 能看到该文件的历史提交（subtree 下 `--follow` 可能不生效，用 `git log --all --oneline --full-history -- <dir>/` 之类的等价手段，如实写清限制）。",
			"3) **运行面没变**：`~/.pi/agent/settings.json` 的 7 条 `../../pi-plugins/<dir>` 仍在（wechat 是 CLI/MCP、session-follow 是 lock 的依赖，本就不直装）；每个包 `npm pack --dry-run -w <dir>` 通过且文件数与你从备份里 `npm pack --dry-run` 得到的数字不矛盾；`npm ls -w pi-session-lock` 显示 `pi-session-follow -> ./pi-session-follow`（workspace 链接）。",
			"4) **验收面没变弱**：`bash .pi/plans/monorepo-20261206/gate.sh` 必须 0；`node pi-mailbox/bin/contract-check.mjs` 必须 13/13；旧的 `.pi/plans/plugin-audit-20261206/gate.sh --lane all` 现在应诚实 exit 77（monorepo 布局），而不是假装 PASS。",
			"5) **负面控制（必须做，做完还原）**：",
			"   - 在 /tmp 的副本里删掉某包一个 tracked 文件 ⇒ monorepo gate 的 `A:files:<pkg>` 必须 FAIL；",
			"   - 把根 `.github/workflows/ci.yml` 改坏（例如删掉 `contract-check` 那一步）⇒ `D:ci-contract` 必须 FAIL；",
			"   - 在 /tmp 副本里把某包 `package.json` 版本改一位 ⇒ `A:blob:<pkg>` 必须 FAIL。",
			"   三条都必须给出「红」的原文输出；实仓里只做只读命令。",
			"",
			"另外顺手核（只报结论）：",
			"  - `gh api repos/xiaquwan1001/pi-plugins --jq .private` = true；9 个旧仓 `gh api repos/xiaquwan1001/<repo> --jq .archived` 全 true，且旧仓 HEAD 里有「归档横幅」提交（可 `gh api .../commits?per_page=1`）。",
			"  - 根 `.github/workflows/ci.yml` 的 matrix 命令与各包 `package.json` 的 scripts 是否真存在（9 个 cmd 逐个 `node -p` 检查）；`apt: jq tmux` 只给了 pi-auto。",
			"  - `.pi/plans/monorepo-20261206/release.sh --dry-run` 在本机是否 0 且 9 个包都 SKIP（已发布）。",
			"",
			"产出：写 " + P + "/lanes/review-mono/REVIEW.md（≤50 行）：5 件事逐条 `PASS/FAIL + 证据一行`，末尾 `## 必须修` / `## 可选` / `## 已知限制`。",
			"回报父会话（≤20 行）：5 条 verdict 各一行 + p0/p1 计数 + REVIEW.md 绝对路径。",
		].join("\n"),
	},
]);

return results.map((r) => ({
	lane: "review-mono",
	ok: Boolean(r.ok),
	runId: r.runId,
	output: String(r.output || "").slice(-2000),
}));
