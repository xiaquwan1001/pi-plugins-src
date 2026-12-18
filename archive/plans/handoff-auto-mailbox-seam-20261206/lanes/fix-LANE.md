# L1-fix（lane lead，7 条 P2/P3 + CHANGELOG 口径）

结论：7 条全部落地并各有测试/机制，三条 gate 全绿，未越界、未 bump 版本、未 commit。

1. daemon 标记被写盘吃掉：`pi-auto/src/contract/paths.ts` `AutoState` 加 `renewFallbackAt/renewNudgeAt/renewNudgeFailAt`（标 owner=lib.sh）；`src/session/runtime.ts` `touch()` 写盘前 `readState(process.pid)` 合并三键。测：`test/pi-auto.test.mjs`「daemon 写的「已递过」标记不被扩展写盘抹掉」（boot 后写盘 + `auto_switch on`，断言两键仍在）。
2. 回灌新鲜度闸：`runtime.ts` 导出 `REHYDRATE_MAX_AGE_MS=10min`，`rehydrate()` 在 `updatedAt` 过旧/不可解析时返回 undefined（走默认值）+ 注释。测：`test/pi-auto.test.mjs`「换会话回灌有新鲜度闸」（2 小时前 → renewDone/renewCount/handoffStage 皆无、rounds=0、audit `resumed:false`；对照组新鲜 → 回灌）。
3. 文档口径：`runtime.ts` rehydrate 注释 + `pi-auto/CHANGELOG.md`（Unreleased）+ `README.md` 交接段补「真 off 会删状态文件 ⇒ keepAlive 由 initialKeepAlive() 重算；回灌只在状态文件仍在时生效」。
4. mailbox 漏扣 `.json.delivering`：`pi-mailbox/index.ts` `dropStaleHandoffs()` 同时匹配 `*.json`/`*.json.delivering`，统一改名 `.stale`（`x.json.delivering` → `x.json.stale`），日志记原名。测：`test/session-replacement.test.mjs`「reason=new：认领到一半的 `*.json.delivering` 也扣」（断言改名结果 + dropped.log 行含 `.delivering`）。
5. stall 误判容纳：`lib.sh` nudge 文案加「>10 分钟长命令/大构建可忽略本条；要收工用 auto_switch({action:"off"})」，`PI_AUTO_RENEW_STALL_MIN` 定义处注释写明误判与 `=0` 人工关法。
6. nudge 失败退避：失败分支写 `renewNudgeFailAt`（并入第 1 条类型与合并清单），`pi_renew_match ... stall` 加退避（距今 < STALL_MIN 分钟不重试）；首次失败一条 runner.log（告警由 `pi_mailbox_send` 打一次）、成功一条 log+alert。测：`test/lib.test.sh`「停滞 nudge 投递失败」（假 `mailbox-send` 必失败：首次 rc!=0 + 留 `renewNudgeFailAt` + 1 条告警；紧接着第二次 rc!=0 且告警数不变）。
7. tick 期 jq 开销：`pi_renew_pending()`/`pi_renew_stall_nudge()` 的 `session-*.json` 循环在 jq 前加 `grep -Fq -- "$dir" "$f" || continue` 粗筛（判据仍由 `pi_renew_match` 决定）。既有 stall/兜底用例（含 C17）全绿即回归证据。
8. CHANGELOG 口径统一：`pi-auto/CHANGELOG.md` 本批两条从 `## 0.11.6` 移到新 `## Unreleased`（0.11.6 其余内容与版本号未动）；`pi-mailbox/CHANGELOG.md` 新 `## Unreleased`（读方语义 7 + C14–C17 机检化）；`pi-agent-handoff/CHANGELOG.md` 本就有 Unreleased，未动。

gate：`--lane auto` rc=0 `PASS=8 FAIL=0 SKIP=0`；`--lane mailbox` rc=0 `PASS=7 FAIL=0 SKIP=0`（contract-check `SUMMARY pass=17 fail=0`）；`--lane all` rc=0 `PASS=22 FAIL=0 SKIP=0`。`git status --porcelain` 22 条全在本批三包 + 本批 `.pi/plans`，无 package.json version 变更（A2 PASS）。
未处置：`pi_renew_mark()` 的循环未加 grep 粗筛（工单只点名两条 loop）；grep 粗筛对含 `"`/`\` 的极端目录名会漏匹配（按工单指定的 `grep -Fq -- "$dir"` 口径，正常路径不受影响）。
