# PLAN — 第 5 轮插件审计整改（2026-12-07）

目标：把 `.pi/plans/plugin-audit-20261207/REPORT.md` 的 4 个 P1 / 11 个 P2 / 6 个 P3 全部落地，
**不发布 npm、不 bump 版本**（改动记在各包 `CHANGELOG.md` 的 `## Unreleased`），不引入新 systemd 单元。

- 审计报告（问题清单 + 证据）：`.pi/plans/plugin-audit-20261207/REPORT.md`
- 唯一验收门：`.pi/plans/plugin-audit-20261207/gate.sh`（`--list | --lane <name> | --lane all`）
- 子代理产出：每个 lane 的 `LANE.md` 由 `output:` 绑定到 `.pi/plans/plugin-audit-20261207/lanes/<lane>/LANE.md`

## 已定决策（子代理不要重新讨论）

1. **并行形状**：6 个 wave 顺序执行；wave 内 lane 文件互斥（各包目录）。**不使用 `worktree: true`**：
   本仓是 npm workspace，pi-subagents 给 worktree 的 `node_modules` 是指向主 checkout 的软链，
   workspace 包会解析回主 checkout，等于「在 worktree 里测主树代码」，比共享树更危险。
   互斥纪律：children 只改自己 lane 的文件清单、**不 `git add`/`git commit`/`git stash`**、不跑
   `npm install`（只允许 gate lane 在最后同步 lock）、不碰根文件（`package.json`/`package-lock.json`/
   `.github/`/`README.md`/`registry.tsv` 归 gates lane）。
2. **pi-subagents 上游**：PR nicobailon/pi-subagents#3383（`sessionSwitch.policy/promptTimeoutMs/timeoutAnswer`）
   **已合入 main（2026-11-27，7db673d）但尚未发版**（npm latest 仍是 0.90.0，无该配置）。
   所以 handoff 的 **Python 补丁必须删掉**，改成「探测已装 pi-subagents 是否支持 sessionSwitch → 支持则只读检查配置并给提示，不支持则一次性提示上游待发版」；**不再写别人的 bundle / 不再改别人的 env**。
3. **退出码统一口径**：`0` 成功 / `2` 用法 / `3` 前置不满足（缺凭据、缺 key、未安装单元…）/
   `4` 环境不可用（systemd/网络/第三方不可用）/ `78` 配置错。各包只改自己的 bin，不改别人的调用方。
4. **信箱契约收敛**：`pi-mailbox` 新增纯 Node 的 `contract` 出口（`mailboxRoot` / `writeMessage` /
   `readPresence` / 原子 JSON 写 / 日志轮转），`pi-session-follow`、`pi-session-lock` 改为依赖并 import；
   `pi-wechat-gateway` **保持独立实现**（它的卖点就是「不装 pi-mailbox 也能用」），由 contract-check 对拍。
5. **契约 gate 归属**：`pi-mailbox/bin/contract-check.mjs` 允许各 lane 只改与自己包相关的检查 ID；
   wave 内互不影响，wave 顺序保证不并发改同一文件；最终由 gates lane 全量跑。
6. **测试框架**：write-guard 的 vitest→node:test 只在能 1:1 迁移时做；迁不动就保留 vitest 并在
   `LANE.md` 写明理由（不许把用例删了充绿）。其余包继续 `node:test`。
7. **版本/发布**：不 bump `version`、不 `npm publish`、不推 tag；CHANGELOG 写 `## Unreleased`。
   提交由 L0 在复核后按包做中文 commit，最后统一 push。
8. **资源**：无编译/无大内存任务，不需要 `build-slot`/`mem-slot`；wave 内最多 3 个 lane 并行跑
   `node --test`，CPU 预算内。子代理不得跑仓级命令（`npm test` 全量、`npm install`）。

## Lane 表

| lane | 边界（只改这些文件） | 任务（REPORT 条目） | 依赖 | gate |
|---|---|---|---|---|
| `wechat` | `pi-wechat-gateway/**` | §1.1 单元模板化 + 首装引导 + linger；§2.8 exports/repository；§2.10 退出码；§2.3 常量导出供 gate 用 | 无 | `--lane wechat` |
| `web` | `web-search/**` | §2.1 `.ts` specifier + 去 pi 安装树回退/测试钩子；§2.6 keyring 异步；§2.8 exports/元数据；§2.10 退出码 | 无 | `--lane web` |
| `handoff` | `pi-agent-handoff/**`、contract-check 的 C11/C12 | §1.2 删 Python 补丁，改上游 sessionSwitch 探测/提示；§2.8 元数据 | 无 | `--lane handoff` |
| `mailbox` | `pi-mailbox/**`、`pi-session-follow/lib/mailbox.js`、`pi-session-lock/core.mjs`、contract-check C1/C3 | §2.2/2.4/2.9 契约出口 + 拆文件 + MAILBOX 常量→函数 + bin 改 Node；§3.2 轮转原子；给 follow/lock 加依赖并复用 | wave1 | `--lane mailbox` |
| `small` | `context-meter/**`、`pi-file-write-guard/**`、`pi-auto/**` | §2.7 文案中性化；§3.4 legacy 配置标注；§2.11a vitest→node:test（可诚实保留）；§3.1 bg 孤儿清理；§3.3 audit.log 轮转 | wave1 | `--lane small` |
| `lockfollow` | `pi-session-lock/{extensions,lib,package.json,README.md,CHANGELOG.md}`、`pi-session-follow/{fork.js,test,package.json,README.md,lib/follow 相关}` | §2.5 fork+重放移入 follow、paseo 抽 `lib/integrations/paseo.mjs`、README/命令口径；§3.6 follow bin 依赖声明；§2.8 元数据 | wave2 | `--lane lockfollow` |
| `gates` | 根 `package.json`/`package-lock.json`/`.github/**`/`README.md`/`registry.tsv`/`sessions.md`、`.pi/plans/monorepo-20261206/gate.sh`、各包 `CHANGELOG.md`、contract-check 全量收口 | §1.3 monorepo 门基线 + CI；§3.5 残留清理；lock 同步；registry/README 刷新；全量跑门并修跨包 fallout | wave3 | `--lane gates` |
| `types` | `**/tsconfig.json`、`:root` `tsconfig.json`/`package.json` scripts、各包 TS 类型修复 | §2.11b 根 typecheck + 每包 tsconfig + CI 步骤；修类型错误（不加 `as any`） | wave4 | `--lane types` |

wave 顺序：`[wechat, web, handoff]` → `[mailbox, small]` → `lockfollow` → `gates` → `types` →
`reviewer`（只读复核，fresh context，同一 gate）。

## L0 自己做的事（不派）

- §1.4 环境清理：`systemctl --user disable --now pi-auto.service`（已 inactive）→ 单元移到
  `~/.pi/agent/_archive/`；`~/.pi/boot-agents` 软链给出处置；给仍跑的 tmux 1.x 会话发一条 mailbox 说明。
- 每 wave 完成后核对 lane 的 `LANE.md` + gate 退出码（4 个廉价锚点：diff 边界 / gate 退出码 /
  产物存在 / 抽样）。
- 复核通过后按包 commit（中文标题，`type(scope):`），最后 push（SSH，套 timeout）。
- 收尾：`docs-health --brief` 0 FAIL 才报完成。

## 验收（最终）

1. `bash .pi/plans/plugin-audit-20261207/gate.sh --lane all` → rc=0（允许诚实 SKIP=0）
2. `node pi-mailbox/bin/contract-check.mjs` → fail=0
3. `bash .pi/plans/monorepo-20261206/gate.sh` → rc=0
4. `git status` 干净；`npm run typecheck` 绿；9 包 `npm pack --dry-run` 通过
5. reviewer verdict = pass，且 findings 里无 P0/P1

## L0 追加待办（workflow 之后补一轮）

**contract 发布面（mailbox lane 遗留，L0 复核发现）**：`pi-mailbox/src/contract.ts` 被三处消费：
`bin/mailbox-send`（`../src/contract.ts`）、`pi-session-lock/core.mjs`、`pi-session-follow/lib/mailbox.js`
（`pi-mailbox/contract`）。从 npm 安装到 `node_modules` 后，Node 拒绝剥离那里的 `.ts`
（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）⇒ `mailbox-send` 直接崩、follow/lock 的**库面**在纯 Node 里也崩。
修法：`src/contract.ts` → `src/contract.mjs`（纯 JS + JSDoc），`exports["./contract"]` 指向 `.mjs`，
`bin/mailbox-send` 改 import `../src/contract.mjs`；加 `src/contract.d.mts` 供 types lane/TS 消费；
补一条 npm 安装态门禁：`npm pack -w pi-mailbox` → 装进临时目录 → `node <pkg>/bin/mailbox-send --list` rc=0。
验收：`gate.sh --lane mailbox` + 新安装态用例 + `gate.sh --lane all` 重跑绿。
