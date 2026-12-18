# LANE handoff — pi-agent-handoff 去 Python 补丁 + 只读 sessionSwitch 探测

## ① 边界
只改 `pi-agent-handoff/**` + `pi-mailbox/bin/contract-check.mjs` 的 C11/C12（C14/C15 未动）。
未碰根 `package.json`/`package-lock.json`/`.github`/`README.md`/`registry.tsv`、其他包、`version`；
未 `git add/commit/stash`、未 `npm install`、未发布。

## ② 改动清单
- 删 `bin/pi-agent-handoff-patch`（260 行 Python）与 `test/patch.test.mjs`；`package.json` 去掉 `bin` 字段、
  `files` 里的 `"bin"`、`validate` 里的 `--check`（`package.json:11-25` exports + `repository.directory`，
  `:36-45` files，`:48` validate=test+check+pack:dry）。
- 新增 `extensions/pi-subagents-support.ts`（只读、无 pi 依赖）：`agentDirFromEnv():37`、
  `subagentsConfigPath():43`（`<agentDir>/extensions/subagent/config.json`）、`detectSubagentsSupport():160`
  → `{found, version, supportsSessionSwitch, configPath, configuredPolicy}`、`resetSubagentsSupportCache():181`。
  定位：`resolve("pi-subagents/package.json")`（0.90.0 的 `exports` 会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`，
  故再 `resolve("pi-subagents")` 向上找 manifest）→ `<agentDir>/npm/node_modules/pi-subagents`。
  判据 `sessionSwitch(?![A-Za-z])`（排除 `sessionSwitchGuard`），扫 `src/extension/config.ts|js` 再退
  `bundle/*.js`。安装事实按 package root 缓存一次（`:116`），`configuredPolicy` 每次现读。**不写任何文件**。
- `extensions/pi-agent-handoff.ts`：删 `applySwitchPolicy`/`withTakeAnswer`/`subagentsPatchState`/
  `handoffAutoReadiness`/`autoReadiness` 与全部 `PI_SUBAGENTS_SWITCH_*` 读写；新 `switchBridgeHint():199`
  （不支持→「上游已合入待发版；有后台子代理时别无人值守交接」；支持但 policy 仍 `ask`→可复制 config 片段；
  已配→静默）、`notifySwitchBridge():243`（非 unattended 且无本项目 `last-handoff.json` 时不说；每进程一次；
  追加 `state/agent-handoff/pi-subagents-bridge.log`，`:257`）；`session_start` 只调它（`:482`）。
  `agent-handoff.json` 的 `switchPolicy/switchPromptTimeoutMs/switchTimeoutAnswer` 标 `@deprecated`，
  仅作片段建议值（不静默丢行为）。
- 文档：`README.md` bridge 节改「上游已支持，要求 pi-subagents ≥ 含 #3383 的版本；本包只探测并提示，
  不改别人的安装/env」，Configuration 表删 switch* 三行；`skills/agent-handoff/SKILL.md` 同步；
  `CHANGELOG.md` 加 `## Unreleased`。
- `contract-check.mjs`：C11（`:412`）→「无补丁 + 探测器只读」（fixture 断言 `sessionSwitchGuard`→不支持、
  `sessionSwitch` 键→支持、探测前后文件集/内容不变、configPath 约定）；C12（`:485`）→「validate =
  test+check+pack:dry，无 `--check`」。
- 测试：`test/harness.mjs` 加 `writeSubagentsPackage()/writeSubagentsConfig()`；`test/handoff.test.mjs` 桥/
  无人值守用例重写（3 种提示态 + 每进程一次 + 不写 env/不写文件 + auto/boot 不再阻塞）；新增
  `test/support.test.mjs`（探测器 10 例：不支持/支持/bundle-only/缓存/只读快照/decoy manifest）。
## ③ 验收读数（仓库根）
```
bash .pi/plans/plugin-audit-20261207/gate.sh --lane handoff
  PASS H1-python补丁已删 / H2-无python依赖 / H3-上游sessionSwitch探测 / H4-不再改别人的env
  PASS H5-validate不再依赖补丁 / H6-README记上游门槛
  PASS test:pi-agent-handoff  ℹ tests 46 ℹ pass 46 ℹ fail 0
  PASS pack:pi-agent-handoff  total files: 7
  SUMMARY pass=8 fail=0 skip=0 lane=handoff            → rc=0
npm run validate -w pi-agent-handoff                    → rc=0（46/46 + import ok + pack:dry）
npm pack --dry-run -w pi-agent-handoff                  → total files: 7（无 bin/、无 patch、无 .tgz 落盘）
node pi-mailbox/bin/contract-check.mjs                  → PASS C11 / PASS C12 / SUMMARY pass=17 fail=0
node --test pi-mailbox/test/handoff-seam.test.mjs       → 2/2 pass（跨包 seam 未破）
```

## ④ 未做 / 风险 / 跨 lane
- **gates lane（必须）**：`package-lock.json:10422` 仍留 `"bin": {"pi-agent-handoff-patch": ...}`；
  不跑 `npm install --package-lock-only` 则 G6 锁一致项红。
- **gates lane（必须）**：提交后 monorepo 门 `A:files:pi-agent-handoff` 会报「丢了快照里的文件」——
  `bin/pi-agent-handoff-patch`（快照 1 行）与 `test/patch.test.mjs`（14 行）需进
  `.pi/plans/monorepo-20261206/gate.sh` 的 `DELIBERATELY_REMOVED`（该文件归 gates lane）。
- **types lane**：新相对 import 用显式 `.ts` specifier（`pi-agent-handoff.ts:42` → `./pi-subagents-support.ts`）；
  Node 22.19 类型剥离与 `npm run check` 均通过，但该包 tsconfig 需 `allowImportingTsExtensions`。
- 行为变更（PLAN 已定）：旧「无人值守 handoff 硬前置」删除；未装/旧版 pi-subagents 时 handoff 照常尝试，
  只提示——阻塞在别人文件上与打补丁同源。要恢复阻断语义属产品决策，需 L0 拍。
- 未做：`agent-handoff.json` 字段真正删除（保留 deprecated 解析）；真实升级/发版验证（本机仍 0.90.0，
  探测器实测 `supportsSessionSwitch=false`）；CHANGELOG 历史小节仍提旧补丁（有意保留）。
