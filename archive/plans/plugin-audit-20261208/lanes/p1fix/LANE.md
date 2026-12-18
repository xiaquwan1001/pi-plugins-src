# LANE p1fix — 复核 P1 + P2a-d

**核实（没照抄 reviewer）**：`~/work/pi-subagents-7db673d4/src/extension/config.ts:17` `FAIL_CLOSED_CONFIG_KEYS` 含
`modelResponseAliases`/`checkpointBeforeDeadlineMs`；`:299-311` `loadConfig({strict:true})` 无条件抛、非 strict 也在这两个键
存在时**重抛**（fail-closed）⇒ 本机 `~/.pi/agent/extensions/subagent/config.json` 加上 `policy` 会让整份配置失效。

## ① 边界
只改 `pi-agent-handoff/**`、`pi-reload-queue/**`、`pi-auto/src/units/session/start.ts`+`pi-auto/test/**`、两个 `gate.sh`；
**经 L0 批准**额外改 `pi-mailbox/bin/contract-check.mjs` 的 C16 夹具（P2-b 与旧判据互斥）。无 add/commit/stash（`git diff --cached` 空）、未 bump、未发版、未跑仓级 `npm test`。

## ② 改动（file:line）
1. `pi-subagents-support.ts:50,138-142,172-198,210-231`：`scanInstall()` 同时判「解引用 `sessionSwitch.policy`」；`readConfiguredAnswer(cfg,honoursPolicyKey)`
   只在真解引用时认 `policy`，否则要求正整数 `promptTimeoutMs` **且** `timeoutAnswer∈{take,leave,stay}`。原 `:105` 假绿改成「判为未生效」，新增 fork 用例 + `ask` 用例。
2. `README.md:95-101,110-132`：三处示例只剩 `{"promptTimeoutMs":5000,"timeoutAnswer":"take"}` + 一句「`policy` 不是上游键，写了会被校验拒绝」；新增「换 `settings.packages`/版本必须重启 pi」。`SKILL.md:52-62`、`src/config.ts:26`、`pi-agent-handoff.ts:35-37`、`CHANGELOG` 同步（同一处 P1 文案）。
3. `gate.sh:135-144`：`A:switch README 不教 "policy" 键`（`"policy"` 是 JSON 键写法，出现即红）/`同节给出两个真键`（awk 取 bridge 段）/`写明要重启 pi`。
4. `pi-reload-queue/{extensions,README,CHANGELOG,test}`：description+返回文本改成「重排 idle：默认 5 分钟后轻推、当天有界；要立刻接上就 `auto_switch on`」，用例加反向断言（禁「直接续一轮」「continues immediately」）。
5. `start.ts:28-39`：`REARM_REASONS=[reload,new,resume,fork]`，其余（含 `startup`）只审计 `skip/startup-rearm-skip`。`auto-wake.test.mjs:26` 补 startup 用例；`gate.sh:228` `A:auto startup 只审计不排程`。
6. `monorepo gate:36-40,70-79`：`RETIRED_PKGS` 显式常量 + `is_retired`；名单外的快照包缺目录 ⇒ `A:gone` FAIL。`plugin-audit gate:39-44` 的 `A:mono:pkgs` 改只看 `PKGS=` 行，并新增 `A:mono:退役名单是显式常量`。
7. `contract-check.mjs:703-771`（授权项）：C16 拆两例 —— `resume`（原三条断言一条没删）/`startup`（`phase=start`、有 `startup-rearm-skip`、**无** `idle-armed`）。

## ③ 验收读数（本机实跑）
`--lane switch` rc=0（pass=6）· `--lane autowake` rc=0（pass=7；test:pi-auto 61/61、reload-queue 17/17）· `--lane all --fast` rc=0（pass=47 fail=0 skip=13）·
`MONOREPO_ALLOW_DIRTY=1 mono --fast` rc=0（pass=25）· `contract-check` `SUMMARY pass=20 fail=0` rc=0 · `npm test -w` handoff 72/72、auto 61/61、reload-queue 17/17 · 两个子包 `tsc --noEmit` rc=0。
**阴性控制（改坏→红→还原→绿，还原后 `cmp` 字节一致）**：README 片段放回 `"policy"` ⇒ switch **rc=1**（`FAIL A:switch README 不教 "policy" 键`）→ rc=0；
`readConfiguredAnswer` 改回「policy 优先」⇒ handoff **rc=1**（70/72，两条 needs-config 红）→ 72/72；拆掉 start.ts 的 reason 过滤 ⇒ contract **rc=1**（startup 例红）→ fail=0；
过滤写成空数组 ⇒ contract **rc=1**（resume 例红）→ fail=0；`MONOREPO_SNAPSHOT=/tmp/ncsnap` 加一个假包 `.files` ⇒ `FAIL A:gone: pi-fake` rc=1 → 删掉 rc=0。

## ④ 跨 lane / 风险
- **事实记录（P2-d）**：switch lane 重写 `config.json` 时删掉了 `waitTool` —— 7db673d4 把它列进 `REMOVED_CONFIG_KEYS`（`:20-24`），删是对的；回退到 npm 0.90.0 会拿 0.90.0 的默认值，不报错也不再生效。
- C16 改动是**收紧**：`resume` 例的原断言未动，`startup` 是新判据；两条互斥所以必须同批（已获 L0 批准，非本 lane 边界）。
- 未做（留给 docs/后续）：`pi-auto/CHANGELOG.md` 的 P2-b 条目（`pi-auto/CHANGELOG.md` 不在本 lane 边界）；`pi-mailbox/**` 其它判据未动；`pi-agent-handoff/src/config.ts` 与 `kit` lane 边界重叠，只改了一行注释。
- `MONOREPO_ALLOW_DIRTY=1` 仍是 pre-commit 口径，提交后需不带 env 复跑 `D:clean`。
