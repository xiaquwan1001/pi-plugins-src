# REVIEW — 第 6 轮插件审计整改（只读复核 · 2026-12-08）

verdict: **pass**（无 P0/P1；P2×6 见下）· **可提交**

## Correct（证据）
- 10 个 lane 门逐条 rc=0：`bash .pi/plans/plugin-audit-20261208/gate.sh --lane <l>` → gates(pass=7, MONOREPO_ALLOW_DIRTY=1)/undo=5/small=8/switch=3/hub=5/kit=10/mcp=5/split-si=3/split-handoff=4/docs=4，fail=0；`--lane all` → `SUMMARY pass=54 fail=0 skip=0 fast=0 lane=all` rc=0（带 env、不带 env 各跑一次均 rc=0；skip=0 只来自 `--fast`）。
- 裁定① `/undo` 留着且不摸 ReadonlySessionManager 之外：`grep -rn "resetLeaf\|sessionManager as unknown as" pi-undo/{extensions,src}` 空；`extensions/undo.ts:97-108` 只有 `ctx.navigateTree(step.targetId,{summarize:false})`；`/undo`(:123)+alt+u(:134) 在；`test/undo.test.mjs` 14/14 覆盖正常/连按两级/首条消息(:179)/崩溃 resume(:196)/草稿守卫(:209)。宿主事实成立：`~/.pi/agent/install/releases/1.8.0/.../dist/core/agent-session.js:93-101`（user→newLeafId=parentId）、`:3417`（no-op 仅 targetId===leaf&&newLeafId===targetId）、`:3522-3524`（null→resetLeaf+刷新）。
- 裁定② context-meter 只测不催、否则按 REPORT：`grep -rn "sendMessage|turn_end|agent_before_settle|PI_CONTEXT_READOUT_ADVICE" context-meter/extensions` 空；工具 :142 / `/context` :164 / 底栏 :139 仍在，13/13 通过；催办唯一主人仍在 pi-auto（`src/policy/handoff-policy.ts:7 HANDOFF_DEFAULT_AT=35`，54/54）。mono 门 `MONOREPO_ALLOW_DIRTY=1 bash .pi/plans/monorepo-20261206/gate.sh` → `pass=31 fail=0 skip=5`；hub `src/session-owner.mjs:28-47` 走 core（无 createHash）+ `dependencies{pi-session-integrity:^0.5.0}`，`node test/owner-attach.mjs` → `OWNER-ATTACH: OK (32 passed)`；kit/mcp 包已进 workspace+lock（lock `packages` 带 dependencies，`node_modules/{pi-plugin-kit,mcp-stdio-server}` 软链）；拆分后 `pi-session-integrity/core.mjs` 92 行、`pi-agent-handoff.ts` 374 行，57 个导出名逐条不变（gate A:si）。
- 裁定③ 换会话策略真生效：`~/.pi/agent/extensions/subagent/config.json` = `{promptTimeoutMs:5000,timeoutAnswer:"take"}`；settings.packages 首项 `/home/xuqianhui/work/pi-subagents-7db673d4`（`git worktree list` 已列，`src/extension/config.ts:126-139` 真校验 sessionSwitch）；`test/switch-regression.test.mjs` 5/5（take 带走工作 / leave 不留 / 无 promptTimeoutMs 挂住=0.90.0 形状）；`pi -p --no-session "只回 OK"` → rc=0、输出 OK。
- 反作弊：`git diff` 无 `"version"` 行、无新增 `as any`、无测试文件删除；`git diff --cached` 空（未 add）；新依赖全在 package.json+lock；contract-check 唯一改动的判据行 C15 仍解析 `const MAX_BRIEF_BYTES = <数字>` 且必须 =32768（见阴性控制 4）。

## Finding（P2，均不阻塞）
- P2 `context-meter/package.json:4` description 仍写 "auto-injected factual notices at 40/60/80%"（D2 已删该能力）⇒ npm 元数据不实。修法：改该行 + 同步 `.pi/plans/monorepo-20261206/pkgjson-expected/context-meter.json:3`。
- P2 `registry.tsv:55` / `README.md:90` 断言「原子 JSON 写只在这里出现（gate 机检防回流）」不成立：`pi-auto/src/units/bg/store.ts:55`、`units/timer/store.ts:66`、`pi-session-integrity/src/paths.mjs:141` 仍自写 tmp+rename，gate 只机检 `/proc`。修法：措辞收窄为「`/proc` stat 解析只在这里（gate 机检）」，或这 3 处改调 `kit.writeJsonAtomic`。
- P2 gate `A:kit 之外无 /proc stat 解析` 路径表漏 `pi-agent-handoff/src`（D5.4 新建目录）。实测：往 `/tmp/nc-repo/pi-agent-handoff/src/config.ts` 塞 `readFileSync("/proc/self/stat")` 后 `--lane kit --fast` 仍 rc=0。修法：路径表加 `pi-agent-handoff/src`（一行）。
- P2 `pi-agent-handoff/extensions/pi-agent-handoff.ts:39` 模块头仍写「…or that the release the option ships in is still pending」，与 D3 已生效矛盾。修法：删该半句。
- P2 `pi-undo/extensions/undo.ts:148/152/162` 仍有 `sidOf(ctx as unknown as ExtensionCommandContext)` 三处类型逃逸（读的仍是 ReadonlySessionManager 的 `getSessionId`，未触裁定红线；gate 只盯 `sessionManager as unknown as` 形态）。修法：sidOf 形参换结构化类型 `{sessionManager:{getSessionId():string|null}}`。
- P2 交付说明要点明：（a）换会话策略需**重启 pi** 生效（当前进程仍加载 0.90.0，`/reload` 换不掉已加载模块）；（b）web-search 未知工具 -32602→`isError` 是骨架化声明外的行为变化（CHANGELOG 已记，release note 应点名）；（c）`pi-plugin-kit 0.1.0`/`mcp-stdio-server 0.1.0`/`pi-session-integrity 0.5.0` 未发 npm，消费包已精确 pin，发布顺序已写进 registry/CHANGELOG。

## 阴性控制（现场做，全在 /tmp 副本或 env 开关，未动工作树）
1. `rsync` 副本 `/tmp/nc-repo` → `--lane undo --fast` **rc=0**(pass=4)；在 `undo.ts:97` 插入 `ctx.sessionManager as unknown as {resetLeaf}` → **rc=1**（FAIL A:undo 无 resetLeaf / 无类型逃逸，pass=2 fail=2）→ 还原 **rc=0**（`diff` 字节一致）。
2. 同副本 `context-readout.ts` 尾部加 `pi.on("turn_end",…)` → `--lane small --fast` **rc=1**（FAIL A:ctx 无 turn_end 注入钩子，pass=5 fail=1）→ 还原 **rc=0**。
3. `PI_CODING_AGENT_DIR=/tmp/nc-agent`（config 副本）：`timeoutAnswer=leave` → `--lane switch --fast` **rc=1**（FAIL A:switch 配置生效 …=leave）；改回 `take` → **rc=0**；再把 settings 指到不含 sessionSwitch 的假 0.90.0 检出 → **rc=1**（FAIL …已装 pi-subagents 不读 sessionSwitch）→ 复原 **rc=0**。
4. C15 判据：副本 `sed 's/32 \* 1024/64 * 1024/' pi-agent-handoff/src/brief.ts` → `FAIL C15 brief 32 KiB 上限同源 MAX_BRIEF_BYTES=64 * 1024 → 65536（需 32768）`；还原后真仓 `node pi-mailbox/bin/contract-check.mjs` = `pass=19 fail=0`（`npm run typecheck` rc=0）。

## 结论
**可提交**。提交后按 PLAN 验收 #2 单独跑一次**不带** `MONOREPO_ALLOW_DIRTY` 的 monorepo 门（审计门内部对 mono 恒用 pre-commit 口径，`D:clean` 只在那一跑里验）。
