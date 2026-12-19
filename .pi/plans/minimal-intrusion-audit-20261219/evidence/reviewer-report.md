# R｜独立复核报告（最终态重写）—— minimal-intrusion-audit-20261219

**复核时间**：2026-12-19 15:40–15:44 CST（日志/计数快照时刻见各表）｜**HEAD**：`19d1777`（BASE `05dcdf7`）｜**身份**：产出方之外的 reviewer（全程只读）
**复核对象**：本计划目录（`PLAN.md`、`gate.sh`、`legs/*`、`expected-paths.txt`）与三份审计报告 `evidence/a-prompt-injection-audit.md`、`evidence/b-runtime-injection-audit.md`、`evidence/c-index-lazy-audit.md`（本轮修订后终态）；另核对 B §5 / C §4 是否真实接入 `.pi/plans/handoff-interference-20261219/REPORT.md` 的 N1–N6。
**复核方式**：全部自己重跑（gate 全 lane + 四 lane 单跑 + gateplan + TS AST 重算 + 逐条源码 `grep`/`sed` + 本机审计日志 python 复算 + 包清单核对），不采信任何自报数字。
**写入范围**：只写本文件（`evidence/reviewer-report.md`）；未改任何报告正文、`gate.sh`、`legs/*`、`expected-paths.txt` 或产品源码。

---

## 0. 结论

- **门禁全绿**：`bash .pi/plans/minimal-intrusion-audit-20261219/gate.sh` 实测 `SUMMARY pass=4 fail=0 skip=0`，**rc=0**；`--lane a|b|c|d` 各自 `pass=1 fail=0`、rc=0；`gateplan check .pi/plans/minimal-intrusion-audit-20261219` 实测 `FAIL=0 WARN=0 OK=1`、rc=0（PLAN 验收 1、2 均满足）。
- **数字全部可复算命中**：A 报告 7011 / 2792 / 723 / 3496 / 4219 与 9 个常驻工具逐项字符数、占比、倍数与 AST 重算逐位相符；C 报告 `159 / 63 / 876.3 / 736 / 1038 / 6574.3 / 14.95% / 7.24% / 29.68%` 与日志复算逐位相符；B 报告的快照数字仍在漂移区间内（当前读到的差异全可由日志追加解释，且存在 5 项「当日切片」精确命中）。
- **前轮问题已闭环**：P1-1（兄弟计划目录挡 `D1`）通过把 `D1` 判据收窄为排除整个 `.pi/plans` 解决，实测 `D1` 转绿；**P2-1 至 P2-6 全部有对应修订，实测关闭**（残留 2 处行号 ±1 与 1 处措辞旧值，见 §6 P2）。
- **两项新增实证已真实接入**：B §5 与 C §4 都给出 N1–N6 的原报告锚点 + 整改方向，锚点与 `handoff-interference-20261219/REPORT.md` 原文逐条对得上；C 报告把 `auto_bg` 三处 `slice(-800)` 唤醒正文与 `tail` 懒加载出口单列为 P1。
- **只读边界成立**：`git status --porcelain -- . ':(exclude).pi/plans'` 为空；`git diff --stat` 为空；仓内唯一未跟踪项是 `.pi/plans/` 下两个计划目录（含本计划）。
- 剩余发现均为 **P2（报告文字/锚点精度与门禁口径备注）**，不影响任何判级、结论与后续整改裁定。

**verdict**：`PASS-WITH-NOTES`（见 §9）

---

## 1. 复核动作表（命令 + 实测）

| # | 命令 | 实测结果 |
|---|---|---|
| 1 | `bash .pi/plans/minimal-intrusion-audit-20261219/gate.sh` | `PASS A1` / `PASS B1` / `PASS C1` / `PASS D1`，`SUMMARY pass=4 fail=0 skip=0`，**rc=0** |
| 2 | `gate.sh --lane a` | `PASS A1 prompt: …`，`SUMMARY pass=1 fail=0 skip=0`，rc=0 |
| 3 | `gate.sh --lane b` | `PASS B1 runtime: …`，`SUMMARY pass=1 fail=0 skip=0`，rc=0 |
| 4 | `gate.sh --lane c` | `PASS C1 lazy: …`，`SUMMARY pass=1 fail=0 skip=0`，rc=0 |
| 5 | `gate.sh --lane d` | `PASS D1 surface: expected-paths 全在盘上且产品代码零改动`，`SUMMARY pass=1 fail=0 skip=0`，rc=0 |
| 6 | `gateplan check .pi/plans/minimal-intrusion-audit-20261219` | `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0`，rc=0 |
| 7 | `NODE_PATH=$PWD/node_modules node …/legs/measure-prompt.mjs .` | `totals={activeTools:9, description:2792, snippet:723, guidelines:3496, promptFields:7011, snippetPlusGuidelines:4219}`；11 个 `registerTool` 工具、2 个 `exposure:"deferred"`（taskboard / reload_runtime） |
| 8 | `node --input-type=module -e "import('./pi-auto-core/src/state.mjs')…initialKeepAlive({})"` | `true`（`state.mjs:66-70`，`if (!raw) return true;`） |
| 9 | `node --experimental-strip-types -e "…loopEnabled({})"` / `loopText(1).length` | `true`（`loop.ts:19-23`）／**101** 字符（`loop.ts:12-17`，C 报告值成立） |
| 10 | `node --experimental-strip-types -e "…pointerBody(path, [bytes])"` | `pointerBody`（无 size）241 字符/543 B；+`POINTER_HINT`（61 字符）＝**302 字符/694 B**；带 size 时 313/711；**去路径行**后 222 字符/614 B |
| 11 | `node --experimental-strip-types -e "…WEB_*_PARAMETERS 字符串总长"` | `web_search` **520** / `web_fetch` **269** / `web_providers` **160**（合计 949 字符参数描述，未计入 7011） |
| 12 | `python3` 复算 `~/.pi/agent/state/auto/audit.log*`（3 份：`audit.log` + 2 个轮转） | 15:42 快照 **43,676** 条；`wake-delivered 5158`、`continue 24`、`idle-nudge 646`、`nudge-enqueued 604`、`boot-brief 216`、`boot-brief skip 5174`、`bg-done 1052`、`bg-lost 3`、`handoff-submitted 2`、`off 822`、`on 115`；当日切片 `wake-delivered 234 / nudge-enqueued 8 / boot-brief 23 / bg-done 12 / continue 24` |
| 13 | `python3` 复算 `~/.pi/agent/state/agent-handoff/audit.log*` | **dispatch 159 / pointer 63**；kickoff avg/min/max **876.3 / 736 / 1038**；brief avg **6574.3**；ratio avg/min/max **0.1495 / 0.0724 / 0.2968**；末 4 条 (kickoff,brief) = (875,8799) (896,10277) (1015,8293) (933,12887) |
| 14 | `python3` 复算 `~/.pi/agent/sessions/**/*.jsonl`（mtime<3d） | 1542 文件；`customType pi-peer-agent:peer` **178**（不动）、`pi-auto-continuation` 21；段落标签 `handoff:kickoff 1298`、`auto:timer 605`、`mailbox 477`、`auto:idle 394`、`auto:loop 281`、`peer-agent:peer 259`、`auto:nudge 252`、`auto:bg-done 98`、`auto:boot 54` |
| 15 | `grep -rn 'setActiveTools'`（排除 node_modules/archive/.pi/test） | **仅 2 处**：`pi-taskboard/extensions/pi-taskboard.ts:393`、`pi-reload-queue/extensions/pi-reload-queue.ts:251`（B 表 #18/#18b、C §4 均列出） |
| 16 | `grep -rn 'appendSystemPrompt'` 全仓 | **0 命中**（A 报告「无 system prompt 注入」成立） |
| 17 | `grep -rn 'before_agent_start'` 全仓（非 test） | 仅 2 个 handler：`pi-undo/extensions/undo.ts:152`、`pi-agent-handoff/extensions/parts/events.ts:40`（与 A 报告一致） |
| 18 | `grep -rn 'injectUserMessage\|injectCommand'` 全仓（非 test） | 调用点：`pi-auto/extensions/pi-auto.ts:78`、`pi-auto-timer/extensions/pi-auto-timer.ts:31`、`pi-auto-bg/extensions/pi-auto-bg.ts:30`、`pi-mailbox/index.ts:160`、`pi-agent-handoff/extensions/parts/commands.ts:162`；`injectCommand`：`events.ts:35`、`pi-reload-queue.ts:200,214`、`undo.ts:144` —— B 表全覆盖 |
| 19 | `grep -rno 'PI_MAILBOX[A-Z_]*' pi-mailbox` | 只有 `_DELIVER`/`_INSTANCE_GUARD`/`_DIR`/`_LABELS*`/`_MAX_ATTACHMENT_BYTES`/`_EMPTY_DIR_TTL_MS`/`_DELIVERED_LEDGER_MAX`；**确无注入总开关**（B 报告 P1 成立） |
| 20 | `ls -d pi-budget pi-source-gate pi-hub-client` | 三包在盘上；`pi-source-gate`/`pi-hub-client` 只有 `index.mjs`（纯库、无 `extensions/`），`pi-budget` 为 shell/lib 工具无扩展入口 —— B §1 末「无注入出口的包」新增条目成立 |
| 21 | `git status --porcelain -- . ':(exclude).pi/plans'` | **空**（只读成立）；`git status --porcelain` 全量只有 `?? .pi/plans/handoff-interference-20261219/` 与 `?? .pi/plans/minimal-intrusion-audit-20261219/`；`git diff --stat` 空 |
| 22 | `git ls-files .pi` | `.pi` 下 94 个已跟踪文件（含多个历史 `.pi/plans/*` 目录）—— 与 §6 P2-6 的门禁口径备注相关 |

---

## 2. 数字对拍表（报告值 vs 实测值）

### 2.1 A 报告（提示词面，AST 重算；动作 #7）

| 项 | 报告值 | 实测值 | 判定 |
|---|---:|---:|---|
| 常驻（非 deferred）工具数 | 9 | 9 | ✅ |
| description 合计 | 2792 | 2792 | ✅ |
| promptSnippet 合计 | 723 | 723 | ✅ |
| promptGuidelines 合计 | 3496 | 3496 | ✅ |
| **promptFields 合计** | **7011** | **7011** | ✅ |
| snippet + guidelines | 4219 | 4219 | ✅ |
| session_handoff（desc/snippet/guidelines/参数串/合计） | 688 / 146 / 1576 / 673 / 2410 | 688 / 146 / 1576 / 673 / 2410 | ✅ |
| spawn_peer_session（desc/snippet/guidelines/参数/合计） | 491 / 91 / 744 / 570 / 1326 | 同 | ✅ |
| web_search（459/105/519/1083）、web_fetch（421/92/513）、web_providers（122/78/200） | — | 逐项相符 | ✅ |
| auto_switch 534 / auto_bg 490 / auto_timer 352（参数 318/249/236） | — | 逐项相符 | ✅ |
| context_usage 103（参数 0） | 103 | 103 / 0 | ✅ |
| deferred：taskboard 418+1913、reload_runtime 243+6 | — | 418/1913、243/6 | ✅ |
| 占比 2410→34.4%、1326→18.9%、web 1796→25.6%、三处 78.9% | — | 34.37% / 18.91% / 25.62% / 78.90% | ✅ |
| 「第一名 1.82 倍」 | 1.82 | 2410/1326 = 1.817 | ✅ |
| **显式字段**分组：handoff 1722(40.8%) / peer 835(19.8%) / web 794(18.8%) / **auto 系 804(19.1%)** / context 64(1.5%) | 804（19.1%） | (73+268)+(52+227)+(65+119)=**804**（19.06%）；五项合计 1722+835+794+804+64=**4219**，占比合计 **100.0%** | ✅（前轮 P2-1 已闭） |
| auto 三工具「常驻」1376（19.6%） | 1376 | 534+490+352=1376；1376/7011=19.63% | ✅（与上面的 804 是不同口径，无矛盾） |
| 「可压 7011→≤2250（约 −68%）」「guidelines 3496→≤600（约 −83%）」 | — | 600+450+700+500=2250（−67.9%）；3496→600（−82.8%） | ✅ 自洽 |
| web-search 描述常量合计 1002 / snippet 合计 275 | — | 459+421+122=1002；105+92+78=275 | ✅ |
| **参数描述串列**：web 三工具显示「—」 | — | 实测 schema 参数描述 520/269/160 = **949** 字符（`web-search/src/tools.ts` 的 `WEB_*_PARAMETERS`） | ⚠️ 见 §6 P2-4（不计入 7011 是口径一致，但「—」易读成「没有」） |

### 2.2 B 报告（默认值 / 审计日志；动作 #8–#12、#19、#20）

| 项 | 报告值 | 实测（源码 / 日志） | 判定 |
|---|---|---|---|
| `initialKeepAlive` 默认 true | `state.mjs:65-70` | `state.mjs:66-70`，`if (!raw) return true;`；实跑 `true` | ✅ |
| `loopEnabled` 默认 true | `loop.ts:18-23` | `loop.ts:19-23`；实跑 `true` | ✅ |
| 夜间提醒默认 23:30 | `night.ts:22,34` | `:22 const DEFAULT_AT = "23:30"`；`:34 nightMinute(env ?? DEFAULT_AT)` | ✅ |
| idle 轻推默认 0 | `idle.ts:18` | `:18 export const IDLE_NUDGE_DEFAULT_MS = 0;` | ✅ |
| peer notice 默认 off | `peer-notice.mjs:69-77` | `peerNoticeEnabled` 只在 `on/1/true` 开 | ✅ |
| 交接线阈值 35% / 默认 `remind` | `handoff-policy.ts:9,22-23` | `:9 HANDOFF_DEFAULT_AT = 35`；`:23` 缺省 `"remind"` | ✅ |
| kickoff 默认 pointer | `config.ts:54` | `:54 kickoffMode: "pointer"` | ✅ |
| loop 续轮出口 | `settle.ts:220-236` | `:220 if (loopEnabled())` → `custom_message` + `continue:true`（至 237） | ✅ |
| 注入口 waker | `pi-auto/extensions/pi-auto.ts:78` | `:78 injectUserMessage(pi, text, {deliverAs})` | ✅ |
| mailbox 轮询 4000ms / 注入口 160 | `index.ts:93,159-160,212-218` | `:93 const POLL_MS = 4000;`；`:160 injectUserMessage(...)`；`:212-218 setInterval(drain, POLL_MS)` | ✅ |
| `receiving()` 无 state 默认 true | `pi-auto-timer/extensions/pi-auto-timer.ts:44-47` | `const receiving` 在 **`:43`**，体 **`:43-46`**（`return state ? state.keepAlive === true : true;` 在 :45） | ⚠️ 内容成立，行号偏 1（§6 P2-2） |
| auto_bg 唤醒 5 处 + `slice(-800)` | `index.ts:185,209,234,453,466`；`:168,205,230` → `:189,213,238` | `slice(-800)` 确在 `:168,205,230`；`wake({` 在 `:185,209,234`；尾拼入均在 wake 文本内（含 238） | ✅ |
| 夜间文案 | `reminder.ts:140-154` | `evaluateNight` 在 `:140-153`，正文在 `nightText` `:129-133` | ✅（同义，可接受） |
| audit.log 总条数 | 43,613（15:35 快照） | **43,676**（15:42 现读，日志追加中） | ⚠️ 时点漂移（非编造） |
| `continue` / `off` / `boot-brief skip` | 20 / 815 / 5166 | **24 / 822 / 5174** | ⚠️ 时点漂移 |
| `wake-delivered` / `idle-nudge` / `nudge-enqueued` / `bg-done` / `bg-lost` / `boot-brief` / `handoff-submitted` / `on` | 5158/646/604/1052/3/216/2/115 | **逐项精确相符** | ✅ |
| 2026-12-19 当日切片 | wake 234 / boot 23 / nudge 8 / bg-done 12 / continue 20 | **234 / 23 / 8 / 12 / 24** | ✅（仅 continue 漂 +4，均今日） |
| 日志文件「3 份」 | 3 | `audit.log` + `audit.log.2653472` + `audit.log.3477206` = 3 | ✅ |
| 会话侧（1536 文件；peer 178；continuation 18；kickoff 1267；timer 603；mailbox 469；idle 394；loop 281；peer 257；nudge 251；bg-done 98；boot 54） | — | 1542；**178**；21；1298；605；477；**394**；**281**；259；252；**98**；**54** | ✅ 全部在漂移区间内；不动的项（peer 178/idle 394/loop 281/bg-done 98/boot 54）完全吻合 |

### 2.3 C 报告（索引 + 懒加载；动作 #13）

| 项 | 报告值 | 实测值 | 判定 |
|---|---:|---:|---|
| dispatch / pointer | 159 / 63 | **159 / 63** | ✅ |
| kickoff avg / min / max | 876.3 / 736 / 1038 | **876.3 / 736 / 1038** | ✅ |
| brief avg | 6574.3 | **6574.3** | ✅ |
| ratio avg / min / max | 14.95% / 7.2% / 29.7% | **14.95% / 7.24% / 29.68%** | ✅ |
| 末 4 条 8799→875(9.9%) / 10277→896(8.7%) / 8293→1015(12.2%) / 12887→933(7.2%) | — | (875,8799)(896,10277)(1015,8293)(933,12887)，比值 9.94/8.72/12.24/7.24% | ✅ |
| 指针化收益「约 −87%」 | −87% | 1 − 876.3/6574.3 = 86.7% | ✅ |
| `kickoffMode:"pointer"` 默认 | `config.ts:54` | 逐字相符 | ✅ |
| `pointerBody` / `buildPointerKickoff` | `brief.ts:54-68` | `:54` 定义 / `:67-69` build；`POINTER_HINT` 在 `:44-45`（前轮写 36-40） | ✅（P2-3 已闭） |
| `kickoffFor` 判定行 | 第 83 行 | `:83 if (input.mode === "pointer" && input.briefFile)` | ✅（P2-3 已闭） |
| `saveBrief` 内容寻址 | `brief.ts:109-133` | `:109` 定义 → `:134` 收尾（sha256 前 12 + sid 前 8 在 `:119-120`） | ✅（P2-3 已闭） |
| `BOOT_POINTER_DEFAULT_LINES/MAX` | `boot-brief.ts:17,19` | `:17 = 20`、`:19 = 200` | ✅（P2-3 已闭） |
| 固定文案「约 305 字符 / 703 B」 | ≈305 / 703 B | 含典型路径的 `pointerBody`+`POINTER_HINT` = **302 字符 / 694 B**（带 size 时 313/711）；去路径后 222/614 | ✅ 量级相符；但括注「去路径/大小」与数字不符（§6 P2-1） |
| `pointerUsable` | `provider.ts:351-365` | `:351 const pointerUsable = …`；`:365 hubBrief` 兜底 | ✅ |
| boot brief 指针 | `boot-brief.ts:78-95`；`boot/index.ts:91-97,173-179` | `assembleBootBrief` `:78-93`；审计 `pointers` 列表在 `:179` | ✅ |
| INBOX 整段内联、无大小闸 | `boot-brief.ts:83-86`（`inboxText` push） | push 在 **`:85`**（`:84` 为 if），无 length/bytes 判断 | ✅ 成立（±1 行，§6 P2-3） |
| INBOX 仅 24h 年龄闸 | `boot/index.ts:42`，`:127` | `:42 BOOT_INBOX_STALE_MS = 24*60*60*1000`；`:127 ageMs > …` | ✅ |
| `auto_bg` 三处 `slice(-800)` + 懒加载出口 | `index.ts:168,205,230`；`:333-341`（`slice(-4000)`） | 三处精确命中；`action === "tail"` 在 `:331`，`slice(-4000)` 在 `:335`（分支至 `:342`） | ✅ 成立（出口 ±2 行，§6 P2-3） |
| `inject-budget.test.mjs` 预算（idle 80/nudge 95/handoff 160/loop 110/boot 220） | `:20-52` | `BUDGETS` `:20-33`、`CASES` `:34-52`，数值逐条相符 | ✅ |
| `kickoff-pointer.test.mjs:135` `kickoffBytes*2 < briefBytes` | `:135` | 原文相符 | ✅ |
| deferred 工具 | `pi-taskboard.ts:46,52`、`pi-reload-queue.ts:147,148` | 均 `exposure:"deferred"`（description 418/243、参数 1913/6） | ✅ |

### 2.4 三份报告内部自洽性

| 检查 | 结果 |
|---|---|
| 算术自洽 | A：逐工具/分组/合计/占比全部闭合（4219 与 100.0% 精确）；C：统计与收益推导闭合；B：默认值与日志计数无内部矛盾。**唯一残留**：C §0 仍写「约 400 字符固定说明」而 §3/§6 已改为 305 字符（§6 P2-1） |
| 编造 | 无。抽查 60+ 处数字/锚点，未发现无据数字；日志差异全部可用「追加 + 时点」解释 |
| 自相矛盾 | 无实质矛盾（C §0 的「约 400」属措辞旧值，不改变结论） |
| 优先级齐备 | A：P0×1 / P1×3 / P2×1 + 门禁候选 + 汇总表；B：P0×2、P1×4、P2×1 + 默认最小化表；C：P0/P1×5/P2 路线 + 门禁候选 + 汇总表。三者判级口径一致 |
| 只读声明 | 三份报告均声明「只读、未改产品代码」，与 §7 实测一致 |

---

## 3. 前轮问题关闭核对（P1-1、P2-1 … P2-6）

| 前轮编号 | 原问题 | 修订后实测 | 状态 |
|---|---|---|---|
| **P1-1** | 兄弟计划目录 `.pi/plans/handoff-interference-20261219/` 未跟踪，令 `D1` 转红 | `legs/d1-surface.sh` 判据改为 `git status --porcelain -- . ':(exclude).pi/plans'`；动作 #5 实测 `PASS D1`，`SUMMARY pass=1 fail=0`，rc=0；该目录仍在盘上（未被删除/未入库） | ✅ **关闭**（附带口径备注：见 §6 P2-6） |
| **P2-1** | A 报告「显式字段」auto 系 614（14.6%），五项相加 4029≠4219 | A `§2 第 2 段` 现为「auto 系 **804（19.1%）**」；实测 804 / 19.06%，五项合计 4219、占比 100.0% | ✅ 关闭 |
| **P2-2** | A 报告 web-search 常量锚点 74/82/89 | 现为 `web-search/src/tools.ts:77,80,83`（§2 表三行 + §A-3），与实测 `WEB_SEARCH_DESCRIPTION:77 / WEB_FETCH_DESCRIPTION:80 / WEB_PROVIDERS_DESCRIPTION:83` 一致；`index.ts:76,77,78 / 99,100 / 116,117` 也全部核对正确 | ✅ 关闭 |
| **P2-3** | C/B 锚点偏移 + 「约 400 字符」 | C：`POINTER_HINT brief.ts:44-45` ✅、`kickoffFor :83` ✅、`BOOT_POINTER_DEFAULT_LINES/MAX :17/:19` ✅、`saveBrief :109-133` ✅、「固定文案 ≈305 字符 / 703 B」✅（实测量级相符）。B：`receiving()` 仍写 `:44-47`，实为 `:43-46`（±1，内容成立） | ✅ **关闭**（残留 1 处 ±1：§6 P2-2） |
| **P2-4** | 漏记 `pi-reload-queue` 的 `setActiveTools` | B 表新增 **#18b**「reload-queue 工具面激活 `pi-reload-queue/extensions/pi-reload-queue.ts:251`」；C §4 P2 合并「`PI_AUTO_ACTIVATE_TOOL_SEARCH=off` 统一开关」；实测全仓 `setActiveTools` 仅 2 处，两者都已列出 | ✅ 关闭 |
| **P2-5** | 时点快照数字会漂移 | B 报告已标注「2026-12-19 15:35 快照」；本次 15:42 复读的差异全部可由追加解释（43,613→43,676、continue 20→24、off 815→822、skip 5166→5174），不动项精确命中 | ✅ 关闭（无需改报告） |
| **P2-6** | 「无注入出口的包」清单漏 3 包 | B §1 末已补 `pi-source-gate`/`pi-hub-client`（纯库，无 extensions）、`pi-budget`（shell 预算工具，无扩展入口）；动作 #20 证实在盘且无扩展入口 | ✅ 关闭 |

---

## 4. N1–N6 接入核对（`handoff-interference-20261219/REPORT.md`）

**B 报告 §5** 与 **C 报告 §4「handoff 负向干扰实证接入」** 均以表格形式接入 6 条，并保留原报告路径（不复制全文）。逐条对拍原报告：

| 项 | 原报告锚点（原文） | B §5 写法 | C §4 写法 | 判定 |
|---|---|---|---|---|
| N1 人工门/对话中断 | 旧/新会话 jsonl 时间线 + 05:57:46→05:58:05→05:59:40（§1、N1） | 同（并归到 **P0 同源**：keepAlive+loop 默认开 + 交接线缺少「末轮在等人工」抑制） | 同 + 整改建议「自动交接前检查末条 assistant 是否在等用户」 | ✅ 接入 |
| N2 过期 next marker 重复注入 | `brief-compose.ts:93,116,138`；`state/auto/next/bfe91ed6.json` | 同 | 同 + 整改「同链/早于上次 handoff 不注入；正文只出现一次；dispatch 后清/标已消费」 | ✅ 接入 |
| N3 acceptance 假阴性 | `brief-compose.ts:128-129`；`provider.ts:242` | 同 | 同 + 整改「识别正文验收小节或改文案」 | ✅ 接入 |
| N4 `human` 在手写 brief 路径丢失 | `provider.ts:242`；`brief-compose.ts:99-101`；`brief.ts:62` | 同 | 同 + 整改「`human` 并入 closing + 审计 `humanProvided`」 | ✅ 接入（编号口径见 §6 P2-5） |
| N5 脏工作区重复噪声 + brief 膨胀 8,821→13,332 B (+51%) | `brief-compose.ts:83-87,131-138` | 同 | 同 + 整改「只列增量/标历史遗留；截断给『另有 N 项』；>8 KiB WARN」 | ✅ 接入（编号口径见 §6 P2-5） |
| N6 pointer 文案时序矛盾 | `brief.ts:60-62` | 同 | 同 + 整改「先读该文件再规划；『卡人的项』覆盖手写 brief」 | ✅ 接入 |
| 原报告 §5 优先级 | P1 human / P1 acceptance / P1 next marker / P2 脏工作区 / P2 brief 体量 / P3 pointer 文案 | 与本轮 A/C 判级归并一致（N1→P0 同源，N2/N3/N4→P1，N6→P3 文案） | 同 | ✅ |

- **额外**：C 报告把 `auto_bg` 违规单列为 P1 —— §2 表「auto_bg 完成/超时/丢失唤醒」行、§4 P1「auto_bg 唤醒改索引」、§6 汇总表行，三处都写清 `pi-auto-bg/src/index.ts:168,205,230`（`slice(-800)`）与懒加载出口 `:333-341`（`slice(-4000)`），实测三处 `slice(-800)` 精确命中、`tail` 分支在 `:331-342`。B 表 #9 也交叉引用。✅

---

## 5. 注入通道穷举复核（我自己重跑，确认无漏）

| 面 | 实测 | 与 B 报告一致性 |
|---|---|---|
| `injectUserMessage` | 5 个包 5 处调用（`pi-auto:78`、`pi-auto-timer:31`、`pi-auto-bg:30`、`pi-mailbox:160`、`handoff commands.ts:162`）+ 库实现 `pi-session-inject/src/inject.mjs:70` | B 表 #3/#8/#9/#10/#12 全覆盖 ✅ |
| `injectCommand` | `events.ts:35`、`pi-reload-queue.ts:200,214`、`undo.ts:144` | B 表 #12/#13/#14 覆盖 ✅ |
| `pi.sendMessage`（custom_message） | `pi-peer-agent.ts:299` + `peer-notice.mjs:252` | B 表 #11 覆盖 ✅ |
| `setActiveTools` | taskboard `:393`、reload-queue `:251` | B 表 #18/#18b 覆盖 ✅（前轮漏的那条已补） |
| `appendSystemPrompt` / `before_agent_start` | 0 命中 / 2 处且只复位 | A 报告结论成立 ✅ |
| `tool_result` 追加 | write-guard `:363-374`、project-rules `:25` | B 表 #15/#16 覆盖 ✅ |
| 无注入出口的包 | `pi-source-gate`/`pi-hub-client`/`pi-budget` 在盘且无扩展入口 | B §1 末已列 ✅ |

---

## 6. 发现

### P0
无。

### P1
无。

### P2

**P2-1　C 报告内部仍留一处旧措辞：「约 400 字符固定说明」与修订后的「305 字符 / 703 B」并存；且「去路径/大小」的括注与数字不符**
- 位置：`evidence/c-index-lazy-audit.md:5`（§0「handoff 指针本身平均 876 字节（含约 400 字符固定说明）」）对照 `:58`（§3「复核实测固定文案约 **305 字符 / 703 B**」）与 `:120`（§6 表）。
- 证据（动作 #10）：`pointerBody`（无 size）241 字符/543 B；`+POINTER_HINT`（61 字符）＝302 字符/694 B；带 size 313/711；**去掉路径行**后 222 字符/614 B。也就是说 305/703 对应的是「含典型路径的整段指针正文 + 尾巴」，不是「去路径/大小」的固定文案。
- 影响：不影响判级与结论（两种口径都指向「指针固定说明可压到 ≤400」），但同一份报告里 400 与 305 并存、括注与数字对不上。
- 最小修法：§0 的「约 400 字符固定说明」改为「约 305 字符固定说明（另加路径/notifyTag/goal）」；§3 括注改为「（含典型路径 302 字符 / 694 B；去路径后 222 字符 / 614 B）」。

**P2-2　B 表 #8 的 `receiving()` 锚点仍偏 1 行**
- 位置：`evidence/b-runtime-injection-audit.md:20`（`pi-auto-timer/extensions/pi-auto-timer.ts:44-47`）。
- 证据（动作 #11 旁证 grep）：`const receiving = (): boolean => {` 在 **`:43`**，函数体在 `:43-46`（默认 true 的 `return` 在 `:45`）。
- 最小修法：改为 `:43-46`（语义无需改）。

**P2-3　两处次要锚点 ±1~2 行（内容成立）**
- `evidence/c-index-lazy-audit.md:24` 的 INBOX 行内联锚点 `boot-brief.ts:86` → 实际 `parts.push(...inboxText)` 在 **`:85`**（`:84` 是 `if`）；§4 P1 写的 `:83-86` 范围可接受。
- `evidence/c-index-lazy-audit.md:23,85` 的 `auto_bg` 懒加载出口 `:333-341` → 实际 `action === "tail"` 在 **`:331`**、`slice(-4000)` 在 `:335`、分支到 `:342`。
- 最小修法：分别改为 `:85` 与 `:331-342`（或统一写「约 :331-342」）。

**P2-4　A 报告「参数描述串」列对 web 三工具写「—」，实际有 949 字符参数描述未计入**
- 位置：`evidence/a-prompt-injection-audit.md:21,22,27`（`web_search` / `web_fetch` / `web_providers` 行末列「—」）。
- 证据（动作 #11）：`web-search/src/tools.ts` 三个 `WEB_*_PARAMETERS` 里的 description 字符串合计 **520 + 269 + 160 = 949** 字符；它们属于非 deferred 工具、随 tool schema 常驻。`measure-prompt.mjs` 只统计 `registerTool` 字面量内的 `parameters`，此处传的是 `Type.Unsafe(WEB_*_PARAMETERS)` 标识符 ⇒ 测得 0，报告写「—」。
- 影响：无（7011 的口径本来就不含参数描述串，其他工具的参数串单列且未计入合计，前后一致），但「—」容易被读成「web 三工具没有参数描述」。
- 最小修法：把那三行改成 `520 / 269 / 160`（或加脚注「web 三工具参数串在 `web-search/src/tools.ts` 常量里，未计入 7011」）。

**P2-5　B §5 / C §4 的 N4/N5 编号采用原报告 TL;DR 编号，且 N1 缺代码落点**
- 证据：`.pi/plans/handoff-interference-20261219/REPORT.md` 自身两套编号不一致——TL;DR 的 #4 是「`human` 字段丢失」、#5 是「brief 膨胀 + 尾部重复」，而 §2 的 N4 是「脏工作区跨批次噪声」、N5 是「brief 体量/重复」。B/C 采用 TL;DR 编号（N4=human、N5=脏工作区+brief 膨胀），两边都能对上原文，但读者按 §2 编号会错位。另：N1 的整改建议（「自动交接前检查末条 assistant 是否在等用户」）在 B/C 中都只给了原报告锚点（会话 jsonl 时间线），没给代码落点（其余 N2–N6 都给了 `brief-compose.ts` / `provider.ts` / `brief.ts` 行号）。
- 最小修法：B §5 或 C §4 表头加一句「编号同原报告 TL;DR」；C 表 N1 行的锚点列补 `provider.ts:351-365`（kickoff 决策处）或 `brief-compose.ts closingSection` 作为落点。

**P2-6　`D1` 只读判据把整个 `.pi/plans` 排除，宽于 PLAN 声明写面（「仅新增本计划目录」）**
- 位置：`legs/d1-surface.sh` 末段 `git status --porcelain -- . ':(exclude).pi/plans'`。
- 证据（动作 #22）：`.pi` 下有 94 个已跟踪文件，其中大量在 `.pi/plans/*` 历史计划目录里。当前判据下，对**已跟踪**历史计划文件的修改不会被 `D1` 抓到（只读边界对产品代码仍成立，因为产品代码都在 `.pi/plans` 之外）。
- 影响：不阻断本轮（`.git` 状态实测产品代码零改动、`git diff --stat` 为空），属门禁强度备注。
- 最小修法（后续批次）：`D1` 追加 `git diff --name-only` 必须为空（覆盖所有已跟踪文件），未跟踪判据继续排除 `.pi/plans`；或把排除项收窄成两个具体目录（`handoff-interference-20261219`、`minimal-intrusion-audit-20261219`）。

---

## 7. 只读核对

| 判据 | 实测 |
|---|---|
| `git status --porcelain -- . ':(exclude).pi/plans'` | **空**（rc=0）—— 计划目录之外零改动 |
| `git status --porcelain`（全量） | 仅 `?? .pi/plans/handoff-interference-20261219/`、`?? .pi/plans/minimal-intrusion-audit-20261219/` |
| `git diff --stat` | 空（已跟踪文件零修改） |
| HEAD | `19d1777`（BASE `05dcdf7`）；本轮未新增 commit |
| `bash gate.sh --lane d` | `PASS read-only: 计划目录外零改动`，rc=0 |
| 本轮 reviewer 写入 | 仅本文件 `evidence/reviewer-report.md`；三份报告、`gate.sh`、`legs/*`、`expected-paths.txt`、产品源码均未被 reviewer 改动 |

---

## 8. 复核覆盖说明（限定）

- 未运行产品侧单测（本轮判据不含产品测试，且任务要求只读审计复核）；若需要，可由父会话跑 `pi-agent-handoff/test/handoff.test.mjs`、`pi-auto/test/inject-budget.test.mjs`、`pi-agent-handoff/test/kickoff-pointer.test.mjs` 确认报告引用的测试断言现值。
- 日志/会话侧数字为 **15:42 快照**（日志仍在追加）；判据按「快照 + 漂移可解释」而非「逐位相等」执行，不动项（如 peer 178、idle 394、loop 281、bg-done 98、boot 54、kickoff avg 876.3）已逐位命中。
- 前轮报告（本轮已整体重写）中的 P1-1 与 P2-1…P2-6 逐条核对结果见 §3；本文件不保留旧正文。

---

## 9. 裁决

- **gate**：全 lane `SUMMARY pass=4 fail=0 skip=0`（rc=0）；四 lane 单跑均 rc=0；`gateplan check` `FAIL=0 WARN=0 OK=1`。
- **数字**：A/B/C 三份报告的数字全部可复算复现，无编造、无实质自相矛盾，判级与整改路线齐备、口径统一。
- **修订**：前轮 1 项 P1 + 6 项 P2 全部按意见修订并有实测证据（残留 3 处行号/措辞精度问题，均为 P2，不影响结论）。
- **只读**：产品代码零改动，计划目录外 `git status` 为空。
- **剩余发现**：6 条 P2（§6），全部为报告文字/锚点精度与门禁口径备注，可在下一次触碰这些文件时顺手修，不需要阻断本轮收口。

VERDICT: PASS-WITH-NOTES
