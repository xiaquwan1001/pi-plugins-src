## 0.5.0 — 待发布

- **破坏性变更**：目录改为只读，`add --run` 退出 2。`add` 只[预览缺项](README.md#tiers)，确认版本和作用域后使用原生 `pi install`。默认只列核心；上下文读数、撤回快捷键、模型池信号和本地搜索选装。
- `add` 遇到无法读取或格式错误的个人、项目配置时停止，不把错误当作缺少全部插件。
- 点名只认完整 npm 包名，与 `--tier`、`--all` 三选一；均跳过已声明项，不再建议重装固定版本。
- 不再用目录名或 Git 仓名猜包身份。同一包的不同本地路径或混合来源在 JSON 中分别显示，`doctor` 报错，迁移前请检查两层配置。

## 0.4.1 — 2027-01-01

- 目录移除已吸收的来源闸、名册中间库；保留已归档的 reload 退役提示，补齐项目规则的 Bash 判据依赖。
- `pi-sudo-gate` 退役，拒绝点名和批量安装；保留旧声明及重复 `sudo_exec` 提供方的诊断。

## 0.4.0 — 2026-12-31

- 更新 Auto 9 单入口和 Core 1.x 目录，移除旧单元的独立安装入口。

## 0.3.56 — 2026-12-30

- 目录同步 `pi-mailbox` 的 `pi-session-jsonl` 依赖。

## 0.3.55 — 2026-12-29

- 目录同步 pi-taskboard 的 pi-session-jsonl 依赖。

## 0.3.53 — 2026-12-29

## 0.3.54 — 2026-12-29

- catalog：`pi-taskboard` 的 requires 补上 `pi-last-report`（与其 package.json 依赖对齐），`check-catalog --check` 通过。

- catalog 移除已删除的 `pi-astra-guard`（其策略已归 `pi-auto-unattended`，不再单独发包）；唯一剩余的 `retired` 条目为 `pi-reload-queue`。

## 0.3.52 — Auto 模型策略

- 模型策略（含命令和技能）随 Auto 提供。同步 Auto 的会话解析库依赖。

## 0.3.51 — 2026-12-28（peer 查询目录更新）

- `pi-peer-agent` 的依赖清单补上 `pi-session-jsonl`，标明 `--peers` 和 `/peers` 查询任务预览不需要 Hub。

## 0.3.50 — 2026-12-28（分层/退役区分 + doctor 按消费位核对依赖）

- catalog 新增 `retired` tier：`pi-reload-queue` 标为退役（`loadsAs`/`requires` 保留供检索）。`list`/`status` 单列 entry 与 retired；退役项不计入缺失、不推荐安装；`add` 对退役名、`--tier retired` 与 `--all` 均拒绝，仍被声明时 `doctor` 报 warn、`status` 提示。
- `doctor` 改成从消费包所在位置（`findPackageJSON`，含嵌套与提升）核对 in-family 依赖清单，不再凭 catalog 或版本文字判断；项目 npm 树（`<cwd>/.pi/npm`）与个人 agentDir 分开定位；manifest 缺失/损坏/名字不符报 fail；无安装路径的（git/glob）报 skip；未命中托管 npm 树只 warn（不查遗留全局安装）。
- `add --all` 改按所选 `--agent-dir`/`--cwd` 的已声明包求缺，且禁用 `--all` 与名字/`--tier` 混用；`--run` 显式透传 `cwd` 与 `PI_CODING_AGENT_DIR`。`json` 状态用 `tier` 取代已删除的 catalog 版本字段。
- 仓内对拍门（`scripts/check-catalog.mjs`）新增 registry 退役状态与 catalog tier 的一致性检查，以及 `loadsAs` 的 cli/skill 标签与清单 bin/pi.skills 对拍；README/SKILL 同步分层口径，移除写死数量。
- 新增退役/依赖清单/`--all` 作用域/CLI 用例；用例 23 → 27。

## 0.3.49 — 2026-12-28（context-meter requires pi-session-jsonl）

- `context-meter` 的 requires 补 `pi-session-jsonl`；无 CLI/库行为变化。

## 0.3.48 — 2026-12-28（catalog 收录 pi-presence-contract / pi-session-jsonl + 内部依赖改宽松范围）

- `catalog.json` 收录新拆出的 `pi-presence-contract` / `pi-session-jsonl`，消费方 `requires` 同步补上新依赖名（`pi-mailbox` / `pi-session-registry` / `pi-session-integrity`；仍不记版本）。
- 内部依赖 `pi-plugin-kit` 范围由 `^0.6.7` 改为 `>=0.6.7`；无代码/行为变化，用例数不变。

## 0.3.47 — 2026-12-27（catalog 移除已吸收进 hub 的 pi-hub-live-relay）

- `pi-hub-live-relay` 已吸收并入 `pi-hub-server/packages/live-relay/`（D24），本仓 workspace/registry/catalog 同步移除该包（28 个 workspace 包）。
- 跨仓 `contract-check` 的 C36/C37（attach-relay 本地协议 + hub fixture 对拍）随包迁出退役；当前 C1–C39（共 37 条实跑，C30/C31/C36/C37 历史空号）其余断言不变。
## 0.3.46 — 2026-12-27（catalog 收录 pi-notify-core；同步 taskboard 0.8.3/peer-agent 0.10.2 通知底座）

- `catalog.json` 增 `pi-notify-core`（lib/lib/lib，requires `pi-plugin-kit`）：通知事件契约 / 纯策略决策 / `mailbox-send` 出口参数与结果映射库。
- README 的 lib 清单/数量同步为 9 个（补 `pi-auto-boot`/`pi-auto-lease`/`pi-session-registry`/`pi-notify-core`）；`catalog.test.mjs` / `status.test.mjs` 的 lib 期望数组同步；用例 23 未变。

## 0.3.44 — 2026-12-27（catalog 收录 pi-sudo-gate）

- `catalog.json` 增 `pi-sudo-gate`（plugin/core/extension+lib，requires 为空）：插件侧 sudo 审批门替代 hub Unix socket bridge。

## 0.3.43 — 2026-12-26（catalog 同步 pi-last-report / pi-taskboard）

- `pi-last-report` summary 同步 0.3.0：`pick` 倒数第 N 条与尾部不完整 hint（abort/partial/fork），压缩到 ≤240 字。
- `pi-taskboard` summary 同步 0.8.x：任务队列 + push dispatch（默认 headless 本地 pi worker），手动 claim 为 fallback。
- 用例 23 未变。

## 0.3.42 — 2026-12-26（catalog：pi-last-report 转纯插件）

- `pi-last-report` 0.2.0 起改为纯插件：`kind: plugin`、`loadsAs: ["extension"]`、summary 更新为 `last_report` deferred 工具 + 排除自身；`bin`/库出口移除。

## 0.3.41 — 2026-12-25（catalog 收录 pi-last-report）

- `catalog.json` 增 `pi-last-report`（tool/optional/cli，requires `pi-plugin-kit`）；`status.test.mjs` optional tier 期望同步。
- `pi-plugin-kit` registry 消费包计数 19 → 20。

## 0.3.40 — 2026-12-24（catalog 收录 pi-hub-live-relay）

- `catalog.json` 增 `pi-hub-live-relay`（plugin/optional/extension，requires `pi-plugin-kit`）；`pi-bash-timeout-guard` 的 requires 去掉 `pi-auto-core`（审计原语已迁入 kit）。

## 0.3.39 — 2026-12-24（catalog：内部实现包降为 lib）

- `pi-session-registry` / `pi-auto-boot` / `pi-auto-lease` 改 `kind: lib`、`tier: lib`、`loadsAs: ["lib"]`（用户目录不再把它们当可安装功能包）。
- `pi-auto-unattended` `requires` 增 `pi-auto-boot`/`pi-auto-lease`，summary 写明含 boot/lease 入口；`pi-mailbox` summary 写明含 presence writer 入口。
## 0.3.38 — 2026-12-24（doctor 文案去版本漂移检查）

- `doctor` 帮助与注释移除已删除的「版本漂移」检查描述（catalog 已去版本化），行为不变；用例 23 未变。

## 0.3.37 — 2026-12-23（catalog 去版本 + pi-auto 目录迁移）

- `catalog.json` 不再记录版本号（版本真源：git / npm view / pi list）；pi-auto 家族目录迁到 `pi-auto-unified/*`，移除已迁出的 pi-hub-client / pi-wechat-gateway；taskboard 摘要同步为项目内事务驱动。
- 用例 23 未变。

## 0.3.36 — 2026-12-22（catalog 刷新：pi-auto 7.5.1 同步）

- `catalog.json` 版本同步：pi-auto-unattended 7.5.1 / 自版本 0.3.36；无代码变化；用例 23 未变。

## 0.3.35 — 2026-12-21（catalog 刷新：pi-auto 7.5.0 同步）

- `catalog.json` 版本同步：pi-auto-unattended 7.5.0 / 自版本 0.3.35；无代码变化；用例 23 未变。

## 0.3.34 — 2026-12-21（catalog 刷新：pi-bash-timeout-guard 0.2.2 同步）

- `catalog.json` 版本同步：pi-bash-timeout-guard 0.2.2 / 自版本 0.3.34；无代码变化；用例 23 未变。

## 0.3.33 — 2026-12-21（catalog 刷新：pi-bash-timeout-guard 0.2.1 同步）

- `catalog.json` 版本同步：pi-bash-timeout-guard 0.2.1 / 自版本 0.3.33；无代码变化；用例 23 未变。

## 0.3.32 — 2026-12-21（catalog 刷新：pi-bash-timeout-guard npm 改名回填）

- `catalog.json` 版本同步：pi-bash-timeout 条目 npm 名改 `pi-bash-timeout-guard`（版本 0.2.0）/ 自版本 0.3.32；无代码变化；用例 23 未变。

## 0.3.31 — 2026-12-21（catalog 刷新：pi-bash-timeout 0.2.0 阶段2 同步）

- `catalog.json` 版本同步：pi-bash-timeout-guard 0.2.0（dir pi-bash-timeout）/ 自版本 0.3.31；无代码变化；用例 23 未变。

## 0.3.30 — 2026-12-21（catalog 刷新：pi-auto 7.4.3 / pi-agent-handoff 0.14.3 同步）

- `catalog.json` 版本同步：pi-auto-unattended 7.4.3 / pi-agent-handoff 0.14.3 / 自版本 0.3.30；无代码变化；用例 23 未变。

## 0.3.29 — 2026-12-21（catalog 刷新：pi-mailbox 0.14.4 版本同步）

- `catalog.json` 版本同步：pi-mailbox 0.14.4 / 自版本 0.3.29；无代码变化；用例 23 未变。

## 0.3.28 — 2026-12-21（catalog 刷新：P0 发布面修复 5 包版本同步）

- `catalog.json` 版本同步：pi-plugin-kit 0.6.13 / mcp-stdio-server 0.2.5 / pi-web-search-local 0.6.1 / pi-wechat-gateway 0.11.1 / pi-mailbox 0.14.3 / 自版本 0.3.28；无代码变化；用例 23 未变。

## 0.3.27 — 2026-12-21（catalog 刷新：风险收口 R5/R6 8 包版本同步）

- `catalog.json` 版本同步：pi-agent-handoff 0.14.2 / pi-session-integrity 0.10.11 / pi-mailbox 0.14.2 / pi-session-registry 0.1.9 / pi-auto-unattended 7.4.2 / pi-peer-agent 0.7.2 / pi-taskboard 0.4.2 / pi-project-rules 0.2.3 / 自版本 0.3.27；无代码变化；用例 23 未变。

## 0.3.26 — 2026-12-20（catalog 刷新：版本漂移修复批次）

- `catalog.json` 版本同步：pi-auto-core 0.4.0 / pi-auto-unattended 7.4.1 / pi-auto-lease 0.2.1 / pi-auto-boot 0.1.1 / pi-auto-timer 0.2.1 / pi-auto-bg 0.2.1 / pi-agent-handoff 0.14.1 / pi-mailbox 0.14.1 / pi-taskboard 0.4.1，以及补发版本 pi-file-write-guard 0.6.1 / pi-session-registry 0.1.8 / pi-plugin-kit 0.6.12 / pi-peer-agent 0.7.1 / 自版本 0.3.26；用例 23 未变。

## 0.3.25 — 2026-12-20（catalog 刷新：plugin-state-sync-r2 七包）

- `catalog.json` 版本同步：pi-auto-core 0.3.0 / pi-auto-unattended 7.4.0 / pi-auto-lease 0.2.0 / pi-mailbox 0.14.0 / pi-taskboard 0.4.0 / pi-peer-agent 0.7.0 / pi-agent-handoff 0.14.0；requires 补 pi-auto-core（handoff/taskboard）；用例 23 未变。

## 0.3.24 — 2026-12-19（catalog 刷新：本批 10 包发布 + 新增 pi-bash-guard/pi-auto-boot/pi-auto-lease + 自版本）

- `catalog.json` 版本同步：pi-auto-unattended 7.3.0 / pi-auto-core 0.2.0 / pi-auto-timer 0.2.0 / pi-auto-bg 0.2.0 / pi-auto-boot 0.1.0 / pi-auto-lease 0.1.0 / pi-bash-guard 0.1.0 / pi-file-write-guard 0.6.0 / pi-web-search-local 0.6.0 / pi-wechat-gateway 0.11.0 / 自版本 0.3.24；无代码变化；用例 23 未变。

## 0.3.23 — 2026-12-19（catalog 刷新：本批 5 包版本同步 + 自版本）

- `catalog.json` 版本同步：pi-agent-handoff 0.13.14 / pi-auto-unattended 7.1.1 / pi-auto-bg 0.1.2 / pi-file-write-guard 0.5.9 / pi-taskboard 0.3.12 / 自版本 0.3.23；无代码变化；用例 23 未变。

## 0.3.22 — 2026-12-19（catalog 刷新：本批 17 包版本同步 + 自版本）

- `catalog.json` 版本同步：pi-plugin-kit 0.6.11 / pi-agent-handoff 0.13.13 / pi-context-readout 0.7.1 / pi-file-write-guard 0.5.8 / pi-session-integrity 0.10.10 / pi-mailbox 0.13.2 / pi-auto-unattended 7.1.0 / pi-auto-core 0.1.1 / pi-auto-timer 0.1.1 / pi-auto-bg 0.1.1 / pi-reload-queue 0.3.6 / pi-wechat-gateway 0.10.8 / pi-web-search-local 0.5.8 / pi-session-registry 0.1.7 / pi-hub-client 0.1.7 / pi-project-rules 0.2.2 / pi-peer-agent 0.6.10 / pi-taskboard 0.3.11 / 自版本 0.3.22；无代码变化；用例 23 未变。


## 0.3.21 — 2026-12-19（catalog 刷新）

- catalog 刷新：pi-plugin-kit 0.6.10 / pi-session-integrity 0.10.9 / pi-taskboard 0.3.10 / pi-web-search-local 0.5.7 + 自版本 0.3.21；无代码变化；用例 23 未变。

## 0.3.20 — 2026-12-19（catalog 刷新）

- catalog 刷新：pi-auto 7.0.1 / mailbox 0.13.1 / agent-handoff 0.13.12 / session-integrity 0.10.8 / session-inject 0.1.1 / hub-client 0.1.6 / source-gate 0.1.5 / project-rules 0.2.1 + 自版本 0.3.20；测试夹具版本断言同步；用例 23 未变。

## 0.3.19 — 2026-12-19（catalog 刷新：新增 3 包 + 版本同步）

- catalog 刷新：收录 `pi-auto-core@0.1.0` / `pi-auto-timer@0.1.0` / `pi-auto-bg@0.1.0`（L1 lib + L2 插件）；同步 pi-auto 7.0.0 / mailbox 0.13.0 / taskboard 0.3.9 / web-search 0.5.6 / session-integrity 0.10.7 / agent-handoff 0.13.11 / session-registry 0.1.6 / peer-agent 0.6.9 / file-write-guard 0.5.7 / wechat-gateway 0.10.7 / hub-client 0.1.5 / mcp-stdio-server 0.2.4 + 自版本 0.3.19。
- 测试夹具同步（libs 列表含 pi-auto-core；mailbox 版本断言更新）；用例 23 未变。

## 0.3.18 — 2026-12-19（catalog 刷新）

- catalog 刷新：mailbox 0.12.8 / project-rules 0.2.0 / handoff 0.13.10 / file-write-guard 0.5.6 / web-search 0.5.5 + 自版本 0.3.18；同步测试夹具版本断言；用例 23 未变。

## 0.3.17 — 2026-12-19（catalog 版本刷新）

- catalog 刷新：kit 0.6.9 / registry 0.1.5 / taskboard 0.3.8 / peer-agent 0.6.8 / handoff 0.13.9 / integrity 0.10.6 + 自版本 0.3.17；用例 23 未变。

## 0.3.16 — 2026-12-19（catalog 版本刷新）

- catalog 刷新：kit 0.6.8 / file-write-guard 0.5.5 / project-rules 0.1.1 / taskboard 0.3.7 / auto 6.1.6 / peer-agent 0.6.7 + 自版本 0.3.16；用例 23 未变。

## 0.3.15 — 2026-12-19（catalog 刷新：新增 pi-project-rules 0.1.0 + pi-taskboard 0.3.6）

- catalog 刷新：新增 `pi-project-rules@0.1.0`（plugin，extension+cli，requires pi-plugin-kit）+ `pi-taskboard@0.3.6`（boot-minimal boot 名单）+ 自版本 0.3.15；用例 23 未变。

## 0.3.14 — 2026-12-18（内部依赖改 caret 范围）

- 内部依赖改为 caret 范围（`^x.y.z`；仅在内部 API 不兼容变更时抬下限，不再精确 pin）；无代码/行为变化；用例 23 未变。

## 0.3.13 — 2026-12-18（描述/README 刷新）

- 描述刷新（catalog 数据面）+ kit pin 0.6.7 / catalog 版本同步；用例 23 未变。

## 0.3.12 — 2026-12-18（capability-converge3 收口）

- capability-converge3 lane I：resolveSource ~ 展开走 kit expandHome(source, env)（~user 对齐 kit）；catalog 刷新；kit pin 0.6.6；用例 21→23。

## 0.3.11 — 2026-12-18

- `catalog.json` refreshed：版本刷新 pi-plugin-kit 0.6.5、pi-session-registry 0.1.1、pi-mailbox 0.12.4、pi-hub-client 0.1.1、pi-source-gate 0.1.1、pi-auto-unattended 6.1.2、pi-taskboard 0.3.2、pi-wechat-gateway 0.10.3、pi-web-search-local 0.5.1、pi-agent-handoff 0.13.5、pi-peer-agent 0.6.3、pi-file-write-guard 0.5.1、pi-session-integrity 0.10.2、pi-reload-queue 0.3.2、self 0.3.11；requires 补 pi-plugin-kit（ecosystem 现依赖零依赖 kit）；`src/settings.mjs#agentDir` 委托 kit。
- Data-plane only（用例 21 未变）。

## 0.3.10 — 2026-12-18

- `catalog.json` refreshed: 新增 pi-hub-client 0.1.0 与 pi-source-gate 0.1.0（两个零依赖 L1 库）；版本刷新 pi-plugin-kit 0.6.4、pi-taskboard 0.3.1、pi-wechat-gateway 0.10.2、pi-agent-handoff 0.13.4、pi-peer-agent 0.6.2、self 0.3.10；requires 同步。Data-plane only（用例 21 未变）。

## 0.3.9 — 2026-12-18

- `catalog.json` refreshed: 新增 pi-session-inject 0.1.0（lib 条目）与 pi-session-registry 0.1.0；requires 同步（pi-auto / pi-agent-handoff / pi-mailbox / pi-reload-queue / pi-undo 加 `pi-session-inject`；pi-mailbox / pi-peer-agent / pi-wechat-gateway 加 `pi-session-registry`）；版本刷新 pi-plugin-kit 0.6.3、pi-auto-unattended 6.1.1、pi-agent-handoff 0.13.3、pi-mailbox 0.12.3、pi-reload-queue 0.3.1、pi-undo-stack 0.1.8、pi-peer-agent 0.6.1、pi-wechat-gateway 0.10.1、self 0.3.9。Data-plane only（用例 21 未变）。

## 0.3.6 — 2026-12-18

- `catalog.json` refreshed: pi-mailbox 0.12.2, pi-auto-unattended 6.0.0, self 0.3.6. Data-plane only.
  (pi-auto 6.0.0 = idle 轻推标记过时废弃、默认关闭；pi-mailbox 0.12.2 = contract-check C16 夹具配合显式设 `PI_AUTO_IDLE_NUDGE=5m`.)

## 0.3.5 — 2026-12-18

- README 补 Environment variables / Limits (what it is not) / Troubleshooting 三节（doc-only，无代码/行为变化，用例 21 未变）。
- `catalog.json` refreshed: pi-session-integrity 0.10.1, pi-mailbox 0.12.1, pi-auto-unattended 5.3.1, pi-undo-stack 0.1.7, pi-plugin-kit 0.6.2, pi-hub-status 0.2.1, pi-peer-agent 0.5.1, pi-reload-queue 0.2.1, self 0.3.5. Data-plane only.

## 0.3.4 - 2026-12-18

- `catalog.json` refreshed: pi-session-integrity 0.10.0, pi-mailbox 0.12.0, pi-auto-unattended 5.3.0,
  pi-web-search-local 0.5.0, pi-wechat-gateway 0.10.0, pi-peer-agent 0.5.0, pi-taskboard 0.2.0, self 0.3.4. Data-plane only.

## 0.3.3 - 2026-12-18

- `catalog.json` refreshed: pi-file-write-guard 0.4.5, self 0.3.3. Data-plane only.

## 0.3.2 - 2026-12-16

- `catalog.json` refreshed: pi-auto-unattended 5.2.0, pi-agent-handoff 0.13.1, self 0.3.2. Data-plane only.

## 0.3.1 - 2026-12-16

- `catalog.json` refreshed: pi-auto-unattended 5.1.0, self 0.3.1. Data-plane only.

## 0.3.0 - 2026-12-16

- `catalog.json` refreshed: pi-context-readout 0.7.0, pi-wechat-gateway 0.9.0, pi-session-integrity 0.9.0,
  pi-peer-agent 0.4.2, pi-agent-handoff 0.13.0, pi-orchestrator-plugin 0.2.0, pi-mailbox 0.11.3, self 0.3.0. Data-plane only.
## 0.2.9 - 2026-12-16

- `catalog.json` refreshed: pi-auto-unattended 5.0.1, pi-agent-handoff 0.12.1, self 0.2.9. Data-plane only.
## 0.2.8 - 2026-12-16

- `catalog.json` refreshed: pi-auto-unattended 5.0.0, pi-mailbox 0.11.2, pi-orchestrator-plugin 0.1.1, self 0.2.8. Data-plane only.
## 0.2.7 - 2026-12-15

- `catalog.json` refreshed: add pi-orchestrator-plugin 0.1.0 and fix the self version (0.2.6 was published before catalog self-version sync). Data-plane only.
## 0.2.6 - 2026-12-15

- `catalog.json` refreshed: add pi-orchestrator-plugin 0.1.0. Data-plane only.
## 0.2.5 - 2026-12-15

- `catalog.json` refreshed: pi-auto-unattended 4.1.4 (lease heartbeat). Data-plane only.
## 0.2.4 - 2026-12-15

- `catalog.json` refreshed: pi-session-integrity 0.8.1 (and current workspace versions). Data-plane only.
## 0.2.2 - 2026-12-14

- `catalog.json` versions refreshed for pi-auto-unattended 4.0.1. Data-plane only.
## 0.2.1 - 2026-12-14

- Rename follow-up: `pi-session-spawn` → `pi-peer-agent` in `catalog.json` / README, versions refreshed
  (peer agent 0.3.0). Data-plane only; no CLI/behaviour change.
## 0.2.0 - 2026-12-14

- **`./status` removed from `package.json` `exports`** (`src/status.mjs` kept for the CLI's relative
  import): zero consumers in this repo and the three external repos. Breaking (minor bump).
  `./catalog` and `./catalog.json` are kept (`scripts/check-catalog.mjs` consumes the catalog).
- `catalog.json` versions refreshed for the 2026-12-14 API-surface release.

## 0.1.1 - 2026-12-14

- README: state the measured verdict precisely. pi never loads a dependency's resources
  automatically; `docs/packages.md` asks for hand-written `node_modules/...` paths and 3 of
  500 sampled `pi-package` entries do that, but each path is copied from a dependency's
  internals and that shape double-loads against a separate install of the same package.
- No code change.

## 0.1.0 - 2026-12-14

- First release: the entry point to the pi-plugins family.
- `catalog.json` lists all 15 packages with version, kind (entry / plugin / tool / lib),
  tier (core / optional / lib) and a one-line summary; `pi` installs none of them for you.
- `bin/pi-ecosystem`: `list`, `status`, `add [names…] [--tier core|optional] [--run]`,
  `doctor`, `json`. Read-only by default; exit 1 when `doctor` finds a dead declared path.
- `/ecosystem` command (read-only) and `pi-plugins-catalog` skill for in-session discovery.
- Catalog validation refuses duplicate names, unknown kinds/tiers, dependencies that are
  not in the catalog, and a missing entry package.
- Documents the measured reason this is a catalog and not a bundle: pi installs a
  package's dependencies but does not load their resources, and re-pathing them into
  `node_modules` double-loads anything installed separately.
