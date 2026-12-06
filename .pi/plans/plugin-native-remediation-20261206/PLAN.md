# PLAN: 自研插件「原生能力替代 / 薄封装」整改 — 2026-12-06

> L0（父会话，`~/pi-plugins`）唯一产物。依据 = 本会话 2026-12-06 的插件审计结论（对话记录，不在仓内）。
> 目标：把「pi / pi-subagents 原生已覆盖」的插件退役或降级为零代码资产；不损失原生不具备的能力。
> 全局 gate：`bash .pi/plans/plugin-native-remediation-20261206/gate.sh [--lane L1..L5|all] [--full]`
> 退出码：0 过 / 1 挂 / 77 诚实 SKIP（单 lane 全 SKIP 时）。

## 0. 硬约束（所有 lane 必须遵守）

- **只碰自己 lane 的文件边界**；跨仓引用只读。
- **禁改**：`~/.pi/agent/settings.json`、`registry.tsv`、`README.md`、`sessions.md`、`SKILLS-INDEX.md`、`~/.pi/agent/AGENTS.md`、`rules/**`、别的 `.pi/plans/**`。这些是 L5（L0 亲自做）的唯一工作面。
- **禁**：`npm publish` / `git push` / `pi-plugins refresh` / 改 `pi-archimedes` / 改 `pi-subagents` 安装包。
- 每个 lane 在自己的仓里 **提交一次**（只提交本 lane 边界内的改动），报告 commit hash。
- 交付物：`lanes/<lane>/LANE.md`（≤20 行：改了什么 / gate 原始输出尾巴 / commit / 未决项）由 lane 自己写。
- 需要 TUI / 真实子代理调用的验收一律标 **SKIP（77）** 并写清「人工怎么验」，不许伪造通过。
- 资源槽：本批无编译/大批量测试，不占 build-slot / mem-slot。

## 1. lane 表

| lane | 批次 | 角色 | 文件边界（绝对路径） | gate | 依赖 |
|---|---|---|---|---|---|
| **L1** browser-skill | 1 | worker | `~/.pi/agent/skills/research/firefox-browser/**`；`~/pi-plugins/firefox-browser-prompt/{README.md,CHANGELOG.md}` | `gate.sh --lane L1` | — |
| **L2** review-chain-workflow | 1 | worker | `~/pi-plugins/pi-review-chain/**`；`~/.pi/agent/skills/software-development/review-chain/**` | `gate.sh --lane L2`（`--full` 才跑 e2e） | — |
| **L3** subview-retire | 1 | worker | `~/pi-plugins/pi-sub-view/**` | `gate.sh --lane L3` | — |
| **L4** fork-absorb | 2 | worker | `~/pi-plugins/pi-session-lock/**`；`~/pi-plugins/pi-session-fork/**` | `gate.sh --lane L4` | L2 完成（避免同批三个以上写者） |
| **L5** ssot-wiring | 3 | L0（父会话） | `settings.json`、`registry.tsv`、`README.md`、`SKILLS-INDEX.md`、`sessions.md` | `gate.sh --lane L5` | L1–L4 |

## 2. 各 lane 交付物（验收逐条对）

### L1 — firefox-browser-prompt 退役，换成原生 skill

1. 新建 `~/.pi/agent/skills/research/firefox-browser/SKILL.md`：
   - frontmatter `name: firefox-browser`；`description` ≤120 字符，含触发词「网页 / 浏览器 / WAF」；
   - 正文首段「何时用 / 何时不用」；`## 触发词`；常驻 3 行判据（`web_fetch` 读网页、`web_search` 搜索、`provider="browser"` 才走本地 Firefox）；
   - 指针 `references/browser-details.md`（相对技能目录，不写用户名/主机名）。
2. 把原 `browser-details.md` 内容落到 `skills/research/firefox-browser/references/browser-details.md`（可整理标题/目录，不许丢信息：有头渲染、登录态、脚本直驱、超时排障、`bin/browserfetch.mjs` 路径写法）。
3. `firefox-browser-prompt` 仓：README 顶部加退役横幅（指向 skill 路径），CHANGELOG 记一条「0.2.1 退役：能力等价迁到原生 skill」；**不删代码**（留 git 历史）。
4. 不要求 `skills-index` 立刻重生（L5 统一跑）。

### L2 — pi-review-chain 从「扩展」降级为「workflow 脚本 + skill」

1. 新增 `workflows/review-chain.js`：**pi-subagents file-backed workflow 脚本正文**（不是模块）。
   - 脚本开头从 `args` 取 `task/fix/rounds/reviewer/output` 并做有界校验（缺字段/越界/未知字段 → `throw`，不许静默退化）；
   - 逻辑保持现有语义：reviewer 结构化 verdict（`ok|blocked`；`ok` 却带 p0/p1 ⇒ throw）→ p0/p1 非空且 `fix!==false` 时直接拼进 `worker` task → `rounds===2` 再复核一次 → 只 `return` verdict/计数/路径（findings 正文不进父）；
   - `output` 存在时 reviewer `outputMode:"file-only"`；
   - 不跑 host 命令、不拼 shell。
2. `package.json`：删 `pi.extensions` 与 `extensions/` 的 `files` 项，版本升 `0.2.0`，`scripts` 改成 `test`（纯 node）+ `validate`；`peerDependencies` 去掉 `@earendil-works/pi-coding-agent`，只留 `pi-subagents`。
3. 删 `extensions/pi-review-chain.ts`（git 历史保留）；`test/review-chain.test.mjs` 改成直接加载 `workflows/review-chain.js`、用假 `runs` + 假 `args` 跑 6 类场景（默认 ok / blocked+fix / fix:false / rounds:2 / 参数越界抛错 / file-only）；
4. `scripts/e2e.sh` 改成 `pi -p ... -e` 用**已安装的 pi-subagents** + `workflow: "$EXT_DIR/workflows/review-chain.js"`（不再 `-e` 本仓扩展）。
5. 新建 `~/.pi/agent/skills/software-development/review-chain/SKILL.md`：description ≤120；正文给调用模板（`subagent({workflow:"<展开 $HOME 后的绝对路径>/workflows/review-chain.js", args:{...}, async:true})`）、参数表、返回字段、何时不用（要 findings 正文时不用）。

### L3 — pi-sub-view 退役（原生 `/subagents-fleet` 覆盖）

1. 打 annotated tag `legacy-subview-1.1.0`（含退役理由）。
2. README 顶部退役横幅：说明被 `pi-subagents` 原生 `/subagents-fleet` + FleetView 覆盖，列出原生对应按键（`↑↓` 选、`x` 展开工具、`s` steer、`D` 停止、`Esc` 关闭）；仓保留为只读参考。
3. CHANGELOG 顶部 `1.2.0 退役`，写明「不再加载」。
4. 提交。**不删代码、不改依赖**，`pi-session-follow` 的读取面继续由 `pi-session-lock` 使用。

### L4 — pi-session-fork 退役，重放逻辑并入 pi-session-lock

1. `pi-session-lock/lib/fork.mjs`：搬入 `forkSessionWithReplay`（保持 JSDoc 契约与返回值），`extensions/session-lock.ts` 改 import（`./lib/fork.mjs`）；`package.json` 去掉 `pi-session-fork` 依赖。
2. `pi-session-lock/test/fork.test.mjs` 的桩改为注入 `ctx.fork`（不要真起会话）。
3. `pi-session-fork` 仓：删独立 `/fork-session` 命令注册（README 说明改用原生 `/clone`），打 tag `legacy-fork-0.1.0`，README/CHANGELOG 记退役；**不删** `lib/fork.js`（历史留档）。
4. 锁的行为不变：`/session-lock-fork` 仍工作。

### L5 — L0 收口（settings / 注册表 / 生成物）

1. `settings.json` packages：删 `../../pi-plugins/firefox-browser-prompt`、`../../pi-plugins/pi-review-chain`、`../../pi-plugins/pi-sub-view`、`../../pi-plugins/pi-session-fork`（若 L4 完成）；`pi-review-chain` 只在「包形态」装过，删后无副作用。
2. `registry.tsv`：三/四行改 `status` 为「退役（原生 skill / workflow / /subagents-fleet / /clone）」，保留 path 与 origin；文件头加 2026-12-06 退役说明。
3. `pi-plugins refresh` 重建 README；`skills-index` 重生 `SKILLS-INDEX.md`；`~/bin/pi-goose-sync`。
4. 门禁：`pi-plugins doctor`、`docs-health --brief`、`gate.sh --lane L5` 全绿。

## 3. 批次与依赖

- **批次 1（并行 3 个 worker）**：L1、L2、L3 —— 三个 lane 文件边界互不相交（不同目录 + 不同技能域）。
- **批次 2（1 个 worker）**：L4 —— 动 lock 的 import 与依赖，需 L2 批次的 gate 结果先落地（避免同时改 3 个仓的 package.json 认知负担）。
- **批次 3（L0）**：L5 —— 单一共享文件（settings/registry/README），只能串行。

## 4. 回滚

- L1/L2/L3/L4 全部只改各自仓 + 新技能目录；回滚 = `git revert <commit>` + 恢复 settings 条目。
- 退役仓保留 tag（`legacy-subview-1.1.0`、`legacy-fork-0.1.0`）与完整代码，不做物理删除。
