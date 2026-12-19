# reviewer 独立复核报告 —— audit-and-handoff-dispatch-20261219（lane R）

> 复核人：独立 `reviewer` 子代理（不采信 A/B/C/D/E/F worker 自报，全部命令本机重跑）
> 复核时间：2026-12-19 19:13–19:30 CST｜仓 `463961a` + 未提交工作树｜只写本文件
> 结论先行：**verdict: PASS-WITH-NOTES**（无 P0；P1 一条已由 supervisor 处置恢复；其余为 P2 报告项）

## 0. 逐 lane 实测数字（gate.sh 重跑）

命令：`bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh --lane a|b|c|d|e|f|s`（逐 lane 单跑，最终 `gate.sh` 全跑见 §9）

| lane | leg | pass | fail | skip | 备注 |
|---|---|---|---|---|---|
| a | A1 | 1 | 0 | 0 | `pi-agent-handoff npm run validate` 绿；锚点齐全 |
| b | B1+B2 | 2 | 0 | 0 | marker v2/裸 off 清自己 marker/bg 去日志尾/write-guard 兼容 |
| c | C1 | 1 | 0 | 0 | schema v4 + checkpoints + brief active[] 字段 |
| d | D1 | 1 | 0 | 0 | 见 §4 环境事件：首次跑绿 → 19:14:19 被并发清理会话归档备份致红 → supervisor 恢复后复绿 |
| e | E1 | 1 | 0 | 0 | 同上（备份路径同为 `~/.pi/agent` 根） |
| f | F1 | 1 | 0 | 0 | `handoff-watch --selftest` rc=0 |
| s | S1 | 1 | 0 | 0 | 写面隔离 + script-exec-warn 软链缺失 |

包内测试（本机 `npm test`，pass/fail）：
- `pi-agent-handoff` pass=146 fail=0
- `pi-auto` pass=167 fail=0
- `pi-auto-bg` pass=18 fail=0
- `pi-file-write-guard` pass=100 fail=0
- `pi-taskboard` pass=121 fail=0
- `gateplan check .pi/plans/audit-and-handoff-dispatch-20261219` → `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0` rc=0

## 1. 抽核 A —— pi-agent-handoff

证据（file:line）：
- next marker 全文只出现一次：`pi-agent-handoff/src/brief-compose.ts:236`（任务板快照内一处）；`unclosedItems` `:203` 与 `closingSection` 尾 `:263-266` 只留指针「正文见任务板快照」；测试 `test/brief-compose.test.mjs` 用 `section.split(markerText).length - 1 === 1` 断言真阴性（非空断言）。
- 检查点摘要：`brief-compose.ts:123-138` `summarizeCheckpoints`（unverified→doing→pending→failed→done 排序，最多 4 项，超出写「另有 N 项检查点未列出」）；`active[]` 摘要 `progressSummary` `:141-154` 消费 `progress/progress_note/attempt/needs/last_error`；`:229,:238` 分别渲染 task 与 next marker 的 checkpoints。
- acceptance 正文识别：`brief-compose.ts:156-161 hasAcceptanceSection`（`^#{1,6}\s*验收`、`验收（`/`验收(`、`^#{1,6}.*acceptance`），`:215` 与参数 acceptance 合并判；`:251` 仅在两者皆无时输出「未显式给出 acceptance」。测试含 4 条正例 + 2 条阴性对照（正文没有验收段仍报、参数给出不报）。
- human 并入：`provider.ts:246` 手写 brief 路径 `mergeHumanSection(input.brief.trim(), input.human)` → `brief-compose.ts:163-168`（已有 `## 卡人的项` 不重复）；审计 `provider.ts:290-291,320,345,388,420` 写 `humanProvided:true`（仅提供时）；`audit-log.ts:43-47` 新增可选字段；测试 `provider.test.mjs` 两条（并入 + 已有节不重复）断言落盘文件与审计行。
- 脏树「另有 N 项」：`brief-compose.ts:254-260`（`slice(0,10)` + `另有 ${n-10} 项未列出` + 「可能含历史遗留」）；测试用 13 行 fixture 断言「另有 3 项未列出」、7 行断言不含「另有」。
- pointer 先读后规划：`brief.ts:59-60`（「先读一遍该文件……读完再按你自己的判断规划」）；`extensions/parts/tools.ts:14`（`read it first, then plan`）；测试 `kickoff-pointer.test.mjs` 断言 `indexOf("先读一遍该文件") < indexOf("按你自己的判断规划")` 且旧句 「规划完、动手前」/`plan first, read it` 不存在。
- 交换/权限语义未动：`provider.ts` 只新增 human 合并与 `closingSection(..., base)` 形参；未触碰 capability/submit/hub 判定。

## 2. 抽核 B —— pi-auto / pi-auto-bg / pi-file-write-guard

- `marker.ts:59-87` `NextMarker` 保持 `version:1` 与旧 9 键，仅追加可选 `taskId/attempt/stage/checkpoints`；`writeNextMarker:105-125` 仅在传入时写入（`checkpoints` 经 `normalizeCheckpoints`，非法 status 条目丢弃）；`next-marker.test.mjs` 用 `Object.keys(m).sort()` 精确断言旧调用 = 9 键、带 checkpoints 调用 = 11 键（阴性对照有效）。
- 裸 off：`marker.ts:153-160 clearOwnNextMarker` 仅当 `record.sessionId === sessionId` 才 `clearNextMarker`；`switch.ts:215`（tool 分支，仅 `next` 为空）与 `:274`（`/auto off` command 分支）调用；测试正例断言 `markerCleared===true` + 文件消失 + `next-marker-clear` 审计，阴性对照断言他人 `sess-other` marker 仍在、`markerCleared===false`、无 clear 审计。
- `pi-auto-bg`：`src/index.ts:38-46 shortCommand/logPointer`；三处 wake（timeout/lost/done）都改为 `shortCommand + 日志：<path> + auto_bg tail 指针`；`grep 'slice(-800)' pi-auto-bg/src` 0 命中；测试断言消息含 `job.log`、`length < 300`、不含日志正文 `tail-line-1`/`lost-tail-content`，且日志文件本身仍含尾部（阴性有效）。
- `pi-file-write-guard`：`git diff` 仅注释/README/notify 文案与 README 示例删 `mode` 键；`src/config.ts` 解析与行为 0 行改动；`npm run check`（typecheck+test）100 通过。

## 3. 抽核 C —— pi-taskboard（含实跑）

文件证据：`db.mjs:8 SCHEMA_VERSION=4`、`:27` 新列、`:151-159 migrateSchema` 仅 `addColumnIfMissing`（幂等）；`board.mjs:163-168` active[] 暴露 6 字段；`state.mjs:140-169 parseCheckpointsInput` 校验；`tasks-write.mjs:398-415` `COALESCE` 替换式写 + `invalid-checkpoints`；`format.mjs:58`。

实跑（临时 state，`PI_CODING_AGENT_DIR`/`PI_TASKBOARD_STATE` 指向 mktemp）：
- `taskboard create/claim/progress --checkpoints '[{"id":"k0","title":"读规格","status":"done","evidence":"report.md"},{"id":"k1","title":"移植","status":"unverified"}]' --json` → ok=true，checkpoints 原样保留。
- `taskboard brief --cwd <tmp> --json` → `line: taskboard total=1 doing=1 ready=0 …`；`active[0]` keys = `acceptance,attempt,checkpoints,id,last_error,level,needs→needs,priority,progress,progress_note,state,title`（实际输出含 `needs`；逐项为 `progress:40, progress_note:"K1 卡在 boot_b", attempt:1, last_error:null, needs:null, checkpoints:[…]`）。
- 坏输入 `--checkpoints 'nope'` → `{"ok":false,"reason":"invalid-checkpoints","exitCode":2}` rc=2。
- 迁移幂等：测试 `features.test.mjs` v1 旧库 → user_version=4、`checkpoints_json='[]'`、重开仍 4 且旧数据保留。

## 4. 抽核 D/E/F —— 仓外文件（~/.pi/agent）

D（`legs/d1-prompts.sh` + 我逐条手跑 16 项内容断言全 OK）：
- `AGENTS.md`：规则 14 只剩远端 HTTPS（`timeout -k` 全文 1 处，owner=规则 3）；规则 23 删「能自决」「交接只由插件到线提醒触发」；规则 39 删「结果归来派 reviewer」；规则 8 模型 / 24 标签工具面不混写；空号 10/12/13/40/41 只留编号；`默认开/默认 on`/`ustcnet` 0 命中；规则 30 改「九类自伤形状 + 十至十二类 + 十三类」。
- `rules/session-loop.md`：`35/45/60` 三档保留、`30% 出头`/`夜间提醒默认 23:30`/`switchPolicy`/漂移行号全 0；`off+next` 仅留白名单 armed 说明 + timer 当前停用 + 普通仓用 `session_handoff`；`sessionSwitch.{promptTimeoutMs,timeoutAnswer}` 为唯一真源（`switchPolicy/switchPromptTimeoutMs/switchTimeoutAnswer` 0 命中）。
- `rules/publish-ci.md`：置顶「无法 unpublish，终态=全版本 deprecate」，删「优先 npm unpublish」步骤（leg 断言旧句不存在）。
- `rules/subagents.md`：`~/pi-plugins/web-search` 改 `pi-web-search-local` 实际路径。
- `rules/cross-project.md`：`deepseek 官网` 容器→改为实际 `custom.nexavlinks-com`；规则 12 空号改写。
- `agent-handoff.json`：`{"minBriefChars":40,"kickoffMode":"pointer"}`（无 `switchPolicy` 死键）；`state/auto/config.json`：删 `defaultOn`（备份里可见旧值 `true`）。
- 备份存在性：`AGENTS.md.bak-20261219`、`rules/session-loop.md.bak-20261219`、`agent-handoff.json.bak-20261219`、`state/auto/config.json.bak-20261219` 均存在。

E：
- `settings.json` 合法 JSON；diff 仅两处删除：`packages` 的 `npm:pi-project-rules@0.2.2` 与 `extensionChangelogVersions` 对应回填键（未破其它键）；`grep pi-project-rules` 0 命中。
- `bin/skills-index:8,147` 注明第三方包技能豁免；实跑生成器输出与 `SKILLS-INDEX.md`（去「生成时间」行）diff 为空；本地技能 description >120 计数 = 0。
- 备份 `settings.json.bak-20261219`、`SKILLS-INDEX.md.bak-20261219` 存在。
- `mcp.json` 未改（mtime 17:31，早于本批 lane；E 只做核对结论，未改行为）。

F（`~/.pi/agent/bin/handoff-watch`）：
- `handoff-watch:540-560 checkpoints_all_done`（空/缺/畸形/任一非 done → False，fail-open）；`:569-598 taskboard_state`（CLI 缺失/超时/非 0/非 JSON/`ok!=true` 全返回 `None`，fail-open）；`:601-619 stale_done_problem`；`:690-693` 在 attempts 之后、hub 查询与 spawn 之前判定；`:751-752` 对 `expired|stale-done` 删 marker；`:765-770` 审计带 `staleReason/taskId/taskState/checkpointCount`。
- 旧 marker 兼容：`marker_problem:459-478` 只查 v1 必填键，不拒新可选字段 → v1+v2 都可读；不含新字段的旧 marker 走原逻辑。
- `--selftest` rc=0（F1 实跑）；新 fixture 12a–12f：全 done → skip+删+审计（正）、含 pending → 仍 handoff（阴性）、taskboard done → skip（正）、doing → 仍 handoff（阴性）、查不到/非0 → fail-open 仍 handoff（阴性）、brief 渲染新字段。
- `handoff-watch.bak-20261219` 备份存在（git 跟踪）。
- `~/.pi/agent/extensions/script-exec-warn.ts`：`test -e` 与 `test -L` 均 ABSENT；extensions 只剩 `upstream-gate.ts` 软链、`upstream-gate.ts.bak-20261218` 与其 `subagent/`。

## 5. 跨包契约一致性（A/B/C/F 对账，PLAN 接口契约 §1–§5）

| 契约项 | 写方 | 消费方 | 核对结果 |
|---|---|---|---|
| marker 可选键 `taskId/attempt/stage/checkpoints[{id,title,status,evidence?,commit?,verifiedBy?,at?}]`，`version:1` 不变 | `marker.ts:23-87`、`switch.ts:94-109` | `handoff-watch:500-538 marker_meta`、`handoff-watch:459-478`、`brief-compose.ts:56-63` | 键名/类型/status 枚举（pending/doing/done/failed/unverified）四方一致；F 允许额外键 |
| `auto_switch off` 参数 `taskId/checkpoints` | `switch.ts:94-109` | marker JSON | 一致 |
| bare off 仅清 `sessionId` 相同 marker | `marker.ts:153`、`switch.ts:215,274` | 测试阴性对照 | 一致 |
| brief `active[]` 新增 `progress/progress_note/attempt/last_error/needs/checkpoints` | `board.mjs:163-168`（实跑见 §3） | `brief-compose.ts:64-75 TaskProgressFacts`、`:141-154 progressSummary` | 6 字段逐名一致（snake_case），`checkpoints` 均为数组 |
| `progress --checkpoints` 校验与替换写 | `state.mjs:140`、`tasks-write.mjs:398` | — | 一致 |
| `handoff-watch` stale-done reason | `handoff-watch:601-619` | 审计 `skip reason=stale-done` | 一致 |

## 6. 写面核对（本仓）

- `git status --short` 新增改动仅落在 `expected-paths.txt` 的 6 条：`.pi/plans/audit-and-handoff-dispatch-20261219/`、`pi-agent-handoff/`、`pi-auto/`、`pi-auto-bg/`、`pi-file-write-guard/`、`pi-taskboard/`。
- `baseline-dirty.txt` 8 个文件（`.github/workflows/ci.yml`、`README.md`、`bin/pi-plugins`、`docs/plugin-review.md`、`registry.tsv`、`scripts/README.md`、`scripts/plugin-review.mjs`、`sessions.md`）git 状态与基线同形，mtime 均 ≤17:34（早于本批 lane 18:58+）→ 未触碰。
- S1 leg 实跑 PASS（`写面 6 条全在盘上` + 未跟踪文件全在 expected 或 `.pi/plans/*` + `script-exec-warn` 缺失）。

## 7. 发现的问题（分级）

- **P0**：无。
- **P1（环境事件，已处置恢复，保留为可复现风险）**：19:14:19 一个**并发无关会话**（`~/.pi/agent/reports/2026-12-19-cleanup/README.md`）执行「根 `.bak` 归档」，把 D/E 腿要求的 4 个备份 `AGENTS.md.bak-20261219`、`agent-handoff.json.bak-20261219`、`settings.json.bak-20261219`、`SKILLS-INDEX.md.bak-20261219`从 `~/.pi/agent/` 移到 `_archive/2026-12-19-cleanup/files/`（manifest 记 sha256，未丢数据），导致 `gate.sh --lane d` / `--lane e` 报「缺备份」红。我首跑时两腿为绿（19:13），中间被并发移走。**处置**：经 supervisor 裁决，已将 4 个备份复制回 `~/.pi/agent/`（sha256 与 manifest 逐一核对一致：f5648140…、744f7396…、04c0fcff…、c1a7a76f…），之后 D1/E1 复绿。最小修复建议（后续）：legs/d1、legs/e1 备份检查同时接受 `~/.pi/agent/_archive/2026-12-19-cleanup/files/<name>`，或在 LANE 里注明「根 `.bak` 可能被清理会话归档」。清理会话同一时段也改写了 `AGENTS.md`/`rules/*.md`/`skills/`/`SKILLS-INDEX.md`；我重跑 D 的 16 条内容断言与 E 的生成器一致性/≤120 断言，**未被重新引入矛盾口径**（`默认开|能自决|30% 出头|switchPolicy|ustcnet|deepseek 官网|优先 npm unpublish|（空号：` 全 0 命中）。
- **P2**：`brief-compose.ts:160` `hasAcceptanceSection` 的 `/验收[（(]/` 是正文任意位置匹配，普通行文里出现「验收（…」等字样就会抑制「未显式给出 acceptance」提示（只会漏报不会误拒），且 `^#{1,6}\s*.*acceptance` 也匹配「## 缺 acceptance」这类标题；最小修：要求行首或 `## 验收` 标题口径，或把提示改成「参数未给出（正文若已写可忽略）」。报告项，不阻塞。
- **P2**：`board.mjs:163` 对 `progress` 默认回 `0`（number），`brief-compose.ts:143-144` 只要 number 就写 `进度 0%` ⇒ 真实 taskboard brief 会让每条 active 任务多一行「· 进度 0%」（实测临时 state 的 brief `progress:40` 正常；0 值时属噪声）。最小修：`progress > 0` 才输出，或保留也可。
- **P2**：`baseline-dirty.txt` 未列 `.pi/plans/forward-agent-noise-20261219.md`（18:31 已存在的未跟踪文件，早于本批 lane；s1 leg 对 `.pi/plans/*` 跳过故不报）；不影响写面隔离结论。
- **P2**：`handoff-watch:540` `checkpoints_all_done` 遇到 checkpoints 里混入畸形条目返回 False（fail-open，不误杀），selftest 未单独覆盖该畸形条目 fixture；属可加的非阻塞用例。
- **P2**：`mergeHumanSection`（`brief-compose.ts:163-168`）在正文**已有任意 `## 卡人的项` 标题**时静默丢弃传入的 `human` 内容（虽审计仍记 `humanProvided:true`）；属契约允许的去重，但正文既有节 + 新 human 信息会丢，建议文案或注释注明。

## 8. 结论

- 6 条 lane 的**内容判据**全部实测通过（A/B/C/F/S leg 原样绿；D/E 内容 16 项 + E 的 4 项手跑全通过）；跨包字段/类型对账一致；阴性对照有效（均带精确 keys/等值/反向断言，无空断言）；无 P0 回归。
- 唯一红过的是并发环境事件（备份被归档），经 supervisor 恢复并校验 sha256 后复绿，不是 lane 实现缺陷。
- **verdict: PASS-WITH-NOTES**

## 9. 复算命令

```bash
cd /home/xuqianhui/pi-plugins
# 逐 lane / 完整 gate
bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh --lane a
bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh --lane b
bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh --lane c
bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh --lane d
bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh --lane e
bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh --lane f
bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh --lane s
bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh
# 包内测试
for p in pi-agent-handoff pi-auto pi-auto-bg pi-file-write-guard pi-taskboard; do (cd $p && npm test | grep -E '^ℹ (pass|fail)'); done
# 备份与 sha256（P1 事件）
sha256sum ~/.pi/agent/{AGENTS.md,agent-handoff.json,settings.json,SKILLS-INDEX.md}.bak-20261219
grep -E 'AGENTS.md.bak-20261219|agent-handoff.json.bak-20261219' ~/.pi/agent/_archive/2026-12-19-cleanup/manifest.tsv
# 临时 state 实跑 taskboard
T=$(mktemp -d); mkdir -p $T/agent $T/wd; export PI_CODING_AGENT_DIR=$T/agent PI_TASKBOARD_STATE=$T/tb
node pi-taskboard/bin/taskboard.mjs create "smoke task" --cwd $T/wd --acceptance "true rc=0" --json
node pi-taskboard/bin/taskboard.mjs brief --cwd $T/wd --json
# script-exec-warn 缺失
test -e ~/.pi/agent/extensions/script-exec-warn.ts || test -L ~/.pi/agent/extensions/script-exec-warn.ts && echo STILL-THERE || echo ABSENT
```

（说明：以上命令是复核时实际执行命令的等价版；个别路径/拼写以 `.pi/plans/audit-and-handoff-dispatch-20261219/legs/` 实际文件为准——报告正文的 file:line 与数字均来自实际执行。）

## 10. 最终完整 gate 输出（写完本报告后复跑）

命令：`bash .pi/plans/audit-and-handoff-dispatch-20261219/gate.sh`

```
== audit-and-handoff-dispatch-20261219 gate ==
PASS A1 handoff: brief 去重/验收识别/human/检查点/pointer 
PASS B1 pi-auto: marker v2/裸 off 清自己 marker/bg 唤醒指针 
PASS B2 write-guard: 过时字段清理不破兼容 
PASS C1 taskboard: schema v4 检查点/brief 暴露进度 
PASS D1 prompts: 矛盾/重复/过时项删除与改正 
PASS E1 skills/config: 索引重生成/摘 project-rules/冒烟 
PASS F1 handoff-watch: stale-done 核验 + selftest 
PASS R1 reviewer: 独立复核报告  
PASS S1 surface: 写面隔离 + script-exec-warn 已移除 

SUMMARY pass=9 fail=0 skip=0
```

rc=0。

