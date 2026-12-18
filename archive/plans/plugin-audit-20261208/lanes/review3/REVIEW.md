# REVIEW3 — P1 + P2a-d 只读复核（fresh，HEAD=7bcb6e8 + 19 个脏文件，未提交）

**verdict: 可提交**（P0=0 · P1=0 · P2=2 报告级；无 add/commit，未改任何文件）

## 门（自己跑，全部复核）
switch rc=0(pass=6) · autowake rc=0(pass=7；pi-auto 61/61、reload-queue 17/17) · all --fast rc=0(pass=47 skip=13) ·
all 全量 rc=0(pass=65 fail=0 skip=0；S:mono:full pass=32 skip=5=4 退役包+D:clean) · `node pi-mailbox/bin/contract-check.mjs` pass=20 fail=0 ·
`MONOREPO_ALLOW_DIRTY=1 mono/gate.sh` pass=32 fail=0 skip=5（只跳过 D:clean=pre-commit 口径）。

## Correct（阴性控制均自跑，/tmp 副本 + 实装源）
- **P1 真修**：README:98-99/116/146 无 `"policy"` 键（只剩「不是上游键/会被拒」说明）；SKILL.md:52-62、CHANGELOG、config.ts:26、入口注释同步。
  `readConfiguredAnswer(cfg,honoursPolicyKey)`（support.ts:210-231）只在源真解引用 `sessionSwitch?.policy` 时认 policy，否则要求正整数 `promptTimeoutMs` **且** `timeoutAnswer∈{take,leave,stay}`；
  实装 7db673d4 里无任何 `sessionSwitch.policy` 字面量（grep 空）⇒ honoursPolicyKey=false 是真值。`loadConfig({strict:true})` 对本机 config 实测 OK（sessionSwitch=5000/take），该 config 含 `modelResponseAliases`/`checkpointBeforeDeadlineMs` ⇒ P1 的爆炸风险真实存在、已被避开。
  /tmp 副本把 README 片段改回 `"policy"` ⇒ gate **rc=1 FAIL A:switch README 不教 "policy" 键**（还原 rc=0）；把 support.ts 改回「policy 优先」⇒ support.test 红（actual take vs undefined）⇒ 用例是真锁不是假绿；handoff 72/72 skipped=0（含对**实装源** `loadConfig` 验片段的端到端用例）。
- **P2-a 已修**：reload-queue ext:103/:116、README:19/:99-104 统一「默认 5 分钟后轻推、当天有界，不是立刻续轮；要立刻接上 `auto_switch on`」，与 `idle.ts:15/17/18`（5min、最多 3 次、×3）一致；用例加 `doesNotMatch /continues immediately|直接续一轮/`——副本改回旧文案 ⇒ 1 红。
- **P2-b 已修**：`start.ts:24-38` `REARM_REASONS=[reload,new,resume,fork]`（与上游类型 `SessionStartEvent.reason` 联合完全一致，d.ts:603），其余只审计 `skip/startup-rearm-skip`；用例 auto-wake.test.mjs:26-39 + C16 startup 例；副本置 `false &&` ⇒ **C16 FAIL（phase=idle-wait/缺审计/不该 armIdle）**。
- **P2-c 已修**：mono gate:35-40 `RETIRED_PKGS` 显式常量 + `is_retired`，:70-79 `A:gone` 判红；副本删 `pi-auto/` ⇒ **FAIL A:gone: pi-auto**（基线 PASS）；plugin-audit gate:39-44 同步加 `A:mono:退役名单是显式常量`。C16 改动只拆例（resume 三条断言一条未删），属收紧。
- **反作弊**：无 version bump（无 package.json/registry.tsv 改动、未发版）、无新增 `as any`（`as unknown as` 亦 0）、`-test(` 计数 0 删 +3 增、两门判据无 `|| true`/exit 0 类放水。

## Finding（报告级，不阻塞）
- **P2-1 行为改动没进文档**：`pi-auto/src/units/session/start.ts:28-38` 让 startup 不再排 idle，但 `pi-auto/README.md:55-63` 的表格仍只有三条（off/timer-wait/否则重排）、`pi-auto/CHANGELOG.md` Unreleased 无本条（且写「54→60」，现 61）。gate `A:auto startup 只审计不排程` 只 grep 代码/用例，抓不到读者会以为任何 session_start 都重排。最小修：README 表格补一行 `reason=startup ⇒ 只审计 skip/startup-rearm-skip`，CHANGELOG 补一条并改计数。
- **P2-2 README 片段值 ≠ 工具真输出**：`pi-agent-handoff/README.md:116` 写 `promptTimeoutMs: 5000` 并称「通知带的就是这段」，实际 `pi-agent-handoff.ts:149-155` 发的是 `config.switchPromptTimeoutMs`（默认 180000，本机 agent-handoff.json 亦 180000）。修：示例改 180000，或注明「示例用 5 s」。

## 结论
**可提交**：先前 P1 已被真修并由我独立阴性控制验证；P2a-d 四条均有码/用例双向证据。P2-1/P2-2 建议同批带上（各 1-2 行），不阻塞；提交后再不带 `MONOREPO_ALLOW_DIRTY` 复跑 `D:clean`。
