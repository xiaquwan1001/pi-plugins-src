# REVIEW2 — 第 6 轮整改复核（只读 · fresh · 快照 HEAD=7bcb6e8，13:2x）
verdict: **blocked**（P1×1 · P2×4）· **不可提交**（修掉 P1 后可提交）

## 门（自己跑，别信 LANE.md）
- `--lane autowake` rc=0（pass=6 fail=0；test:pi-auto 60/60、pi-reload-queue 17/17）· `--lane docs` rc=0（pass=4；内层 S:mono:full pass=32 fail=0 skip=4）· `--lane all --fast` rc=0（pass=42 skip=13）· 另跑 `--lane all` 全量 rc=0（pass=60 fail=0 skip=0）。
- 快照在动：13:11 有人改 `pi-mailbox/bin/contract-check.mjs`（C16 换判据）、13:13 连 commit 5 笔；我 13:12 首跑 `--lane docs` 撞到旧文件 rc=1（C16 `idleDueAt=null`），以上读数都是重跑后的。
## 行为（读码+跑测+/tmp 副本阴性控制，不看文案）
- 真排 idle：`pi-auto/src/units/session/start.ts:45` `rt.armIdle`；探针实测 `idleDueAt−now=300001ms`；删该行 ⇒ contract-check C16 红、删 `pi-auto.ts:100` 调用 ⇒ C16 红（2/2），C16 现判据（要求 `idle-armed`+`idle-rearm-after-start` 审计）是真收紧不是放宽。
- 有等待件不排：`start.ts:34-44`；`test/auto-wake.test.mjs:26-39` 断言 `idleDueAt=null`+`timer-wait`。on 空闲真 wake / 忙不 wake / off 短路：`switch.ts:37-51,148`（`next.keepAlive && wakeIdleNow`），用例 :53/:73/:87 均带反向断言。
- `reload_runtime` description：`terminate` 口径与实现一致；「idle session continues immediately」与实测 5m 不符 ⇒ P2-a。

## Finding
- **P1 · 把上游已废弃的 `sessionSwitch.policy` 当有效答案** — `pi-agent-handoff/README.md:97,110,115` 仍教用户写 `{"policy":"take",…}`；上游 `~/work/pi-subagents-7db673d4/src/extension/config.ts:129` 拒收（`policy … is not supported`），且本机 config 含 `modelResponseAliases`/`checkpointBeforeDeadlineMs` ∈ `FAIL_CLOSED_CONFIG_KEYS`（同文件 :17,:298-311）⇒ 照 README 改会让 pi-subagents **整份配置抛错**、无人值守换会话回到无限等；同时 `extensions/pi-subagents-support.ts:197-199` 把 `policy` 当权威答案、`test/support.test.mjs:105-110` 把这条「配了但不会生效」的假绿锁进用例 —— 正是 D3「配了但没生效也算红」反例。最小修：README 三处只保留 `promptTimeoutMs`+`timeoutAnswer`；`readConfiguredAnswer` 先要求正整数 `promptTimeoutMs`，`policy` 分支只在已装源确实校验该键时生效；同步改 `support.test.mjs:105` 断言。
- **P2-a 文案 5m≠立即** — `pi-reload-queue/extensions/pi-reload-queue.ts:103`（description）与 `:116`（返回文本）「会话空闲就直接续一轮」、`pi-reload-queue/README.md:19`；实测默认 idle 延迟 5m（`idle.ts:15`）。gate `A:rl 工具文案讲续轮` 只查关键词，抓不到。修：改成「重排 idle（默认 5m 后轻推，当天有界）」。
- **P2-b `session_start` 无 reason 过滤** — `start.ts:25-47` 对 `startup` 也排 idle，而 `initialKeepAlive()` 默认 true（`src/kit/state.ts:63-66`）⇒ 人新开的空会话闲置 5m 会被投一条 steer 消息（LANE.md ④ 已承认知情接受）。修：入口只对 `reload|new|resume|fork` 调。
- **P2-c mono 门 fail-open** — `.pi/plans/monorepo-20261206/gate.sh:32-39` `retired_pkgs()` 由快照差集动态推导 ⇒ 误删任一遍绿包名变 SKIP 而非 FAIL，与 PLAN R1.1「显式删除」口径不符。修：退役名写成显式常量。
- **P2-d 上轮 P2-6(a) 未落地** — 换 `settings.packages` 到 worktree 需**重启 pi**（`/reload` 换不掉已加载模块），`pi-agent-handoff/README.md`/`CHANGELOG.md` 均未写，CHANGELOG 只有「本机侧」一句；gate 读文件，测不出这一层。

## 上轮 6 条 P2
1 已修 `context-meter/package.json:4` + `pkgjson-expected/context-meter.json:3`｜2 已修 `registry.tsv:55` + `README.md:90`｜3 已修 `gate.sh:159`（补 `pi-agent-handoff/src`）｜4 半句已删（`pi-agent-handoff.ts:35-37`）但同段仍列 `policy` ⇒ 升级为 P1｜5 已修 `pi-undo/extensions/undo.ts:38`（`as unknown as` 清零）｜6 (b)(c) 已修（`web-search/CHANGELOG.md:6`、`registry.tsv:37` 发布顺序），(a) 未修 ⇒ P2-d。

## 反作弊
无 version bump（仅新包 0.1.0）、无新增 `as any`、无删用例（context-meter 22→13 全是 D2 删掉的注入/advice 用例；pi-undo 9→14、web-search 5→6、handoff 43→44 均增）、`pkgjson-expected` 只随依赖/description 同步；C15/C16 判据改动经阴性控制验证为收紧。
## 结论
**不可提交**：先修 P1（README 三处 + `pi-subagents-support.ts:196-201` + `support.test.mjs:105`）并重跑 `--lane switch`/`--lane all`；P2-a/b 可同批带上（各 1-3 行）。P2-c/d 记入交付说明再决定。
