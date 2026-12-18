# PLAN — 远端归档标记核查 + 本地插件设计审计（2026-12-08 第 7 轮）

用户口径（2026-12-08）：
1. GitHub 上被标记 **archived** 的插件仓，**到底是真过时，还是旧的标记没撤销** —— 逐仓给结论与证据。
2. 顺带审计**本地插件（`~/pi-plugins` 12 个包）的设计**。
3. 本轮**只审计不改产品代码**（沿用第 6 轮口径：不动源码、不 bump、不发布、不提交）。

## 开工前已知事实（L0 亲自取，lane 不必重取，但**要核**）

| 事实 | 读数 | 命令 |
|---|---|---|
| 远端 archived 仓 | **10 个**（9 个 `pi-*` + 1 个 `lobcorp-remake`/Godot） | `gh repo list xiaquwan1001 --limit 200 --json name,isArchived` |
| 归档时间 | 同一批：`2026-12-06T12:47:27Z … 12:48:13Z`（updatedAt 即 archive 时刻） | 同上 |
| 归档前动作 | 每个仓先推一次「归档 banner」commit（`pushedAt` 与归档同在 12:47–12:48） | `gh api repos/.../readme` |
| banner 声称 | 「源码与 git 历史已并入 monorepo `xiaquwan1001/pi-plugins`（路径 `X/`），本仓只读保留。npm 包仍独立发布」 | 9 个仓 README 开头 |
| **banner 已失真** | `pi-session-lock` / `pi-session-follow` 的 banner 指向 monorepo `pi-session-lock/`、`pi-session-follow/`，而这两个目录 **2026-12-07 已 rm**（`d02eb62`，被 `pi-session-integrity` 取代） | `git log --oneline --all -- pi-session-lock`；`git ls-tree HEAD` |
| npm 仍在线 | `pi-session-lock@0.7.2`、`pi-session-follow@0.1.2` **既未 unpublish 也未 deprecate**（`dist-tags.latest` 仍在，`deprecated` 字段为空） | `npm view <pkg> deprecated dist-tags time.modified` |
| 版本漂移（本地 vs npm） | wechat 0.5.0 / 0.4.1，session-integrity 0.5.0 / 0.3.0，auto 2.0.0 / 0.12.1，mailbox 0.6.2 / 0.6.1 | 见 §读数附录 |
| 名字冲突 | npm `pi-undo` 是**别人的包**（richardanaya，2026-07-18 首次发布），本地 pi-undo 走 `pi-undo-stack`（npm 0.1.3，本地 0.1.4） | `npm view pi-undo maintainers` |
| 公开包 / 私有源码 | 公开仓 `pi-agent-handoff`、`pi-file-write-guard`、`pi-mailbox`、`pi-session-lock`、`pi-session-follow`、`pi-wechat-gateway` 都归档了，而 monorepo `pi-plugins` 是 **private** ⇒ 公开 npm 包的 `repository.url` 落到只读快照 | `gh repo list` + `npm view <pkg> repository.url` |

## 待回答的问题（lane 的产出目标）

Q1 每个 archived 仓：**归档是正确决定** / **标记陈旧需修 banner** / **应 unarchive 续用** —— 三选一 + 证据。
Q2 archived 仓里的代码与 monorepo HEAD 差多少（哪些包归档后 monorepo 又改了很多）？
Q3 公开包 + 私有源码这一组合是否要处理（unarchive 一个 public 镜像 / 改为 public monorepo / 接受现状）？
Q4 本地 12 包的设计问题：职责边界、重复实现、宿主接口越界、抽象是否该拆、跨包依赖是否显式、文档口径漂移。

## lane 表

| lane | 标签 | 边界（只写这些） | 交付 | 依赖 |
|---|---|---|---|---|
| `remote-archive` | researcher | 只读：`gh`/`npm` 远端 + `~/pi-plugins` git 历史；**只写** `lanes/remote-archive/REPORT.md` | Q1+Q2+Q3 逐仓结论表 | 无 |
| `design-session` | reviewer | 只读：`pi-auto/`、`pi-reload-queue/`、`pi-mailbox/`、`context-meter/`、`pi-session-integrity/`；只写本 lane REPORT | 设计审计（含与 pi-hub 的接缝） | 无 |
| `design-io` | reviewer | 只读：`pi-file-write-guard/`、`pi-undo/`、`web-search/`、`pi-wechat-gateway/`、`mcp-stdio-server/`、`pi-plugin-kit/`；只写本 lane REPORT | 设计审计（含 kit/mcp 抽取消纳） | 无 |
| `publish-surface` | reviewer | 只读：`registry.tsv`、各 `package.json`、`README.md`、`.github/workflows/`、`gate.sh`；只写本 lane REPORT | 发布面/文档/门 一致性 | 无 |

lane 间无文件交集（每个 lane 只写自己目录下的 REPORT.md），4 条可全并行；L0 只做汇总与裁定。

## 每 lane 的硬纪律

- **只读产品代码**：`git status --porcelain` 里除本 lane 的 `REPORT.md` 外不得出现其它变化；不许 `git add/commit/stash`，不许改 `registry.tsv`/README/源码/门。
- **结论必须能指回命令或文件**：每条结论后面带 `命令` 或 `path:line`；查不到就写「未核实」，不许推断。
- **不许重复第 6 轮**：先读 `.pi/plans/plugin-audit-20261208/REPORT.md` 与 `lanes/*/LANE.md`，只报 **delta / 漂移 / 仍未修**，对旧结论要写「复核仍成立 / 已失效（证据）」。
- 每条 lane REPORT ≤ 80 行，结构固定：`## 结论（≤6 条，带证据）` / `## 逐项台账` / `## 建议动作（按 P1/P2，附验收命令）` / `## 未核实`。

## gate

`.pi/plans/archive-and-design-audit-20261208/gate.sh`：
- `--list | --lane <name> | --lane all`，三态（0 / 1 / 77）。
- A 段（静态）：每份 REPORT 存在 + 四段结构齐 + 结论行数 ≥4 + 证据行（含 `path:line` 或反引号命令）≥6 + 无 `TODO/占位`；
  **只读性**：`git status --porcelain` 中本 slug 之外零改动。
- S 段（`--fast` 跳过）：重跑 L0 的三条廉价事实（archived 计数=10、退役目录不在 HEAD、npm 两包未 deprecate），
  证明报告里的事实不是抄来的。

阴性控制（L0 亲自做，读数进 REPORT.md §5）：删一份 REPORT → rc=1；把某条结论改成 `TODO` → rc=1；在工作树里 `touch` 一个源码文件 → 只读性判红。

## 收口口径

- L0 汇总成 `.pi/plans/archive-and-design-audit-20261208/REPORT.md`：Q1–Q4 逐条结论 + P1/P2 动作表（含验收命令）。
- 涉及**远端写**（unarchive / 改归档仓 README / npm unpublish-deprecate）的项只列「待用户裁定」，本轮不执行。
- 本地代码问题只列建议与验收命令，不改代码（与第 6 轮一致）。
