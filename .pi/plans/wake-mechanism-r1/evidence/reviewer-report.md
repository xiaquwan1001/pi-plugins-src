# 独立复核报告（wake-mechanism-r1 lane C，只读）

**复核对象**：lane A `evidence/plugin-wake-audit.md` + `PLUGIN-WAKE-DESIGN.md`；lane B `evidence/hub-wake-audit.md` + `HUB-WAKE-AGREEMENT.md`（实为 `HUB-WAKE-AGREEMENT.md`）；基线 `PLAN.md` / `expected-paths.txt` / `legs/*`。
**复核方式**：亲自重跑 gate 与 gateplan；对两份审计与两份草案的 `file:line`、命令读数做只读抽查（plugin 本地源码；hub `~/pi-hub/pi-hub-server` 本地源码与 installed 全局包；只读 GET/`systemctl`/`ls`/`sha256sum` 运行态）。未改产品代码/配置/计划文件，未 commit/tag/push，未动 hub 仓，未执行任何写状态演练。

---

## 1. gate / gateplan 实测读数

| 命令 | 输出摘要 | rc |
|---|---|---|
| `bash .pi/plans/wake-mechanism-r1/gate.sh --lane a` | `PASS A plugin wake design` / `SUMMARY pass=1 fail=0 skip=0` | **0** |
| `bash .pi/plans/wake-mechanism-r1/gate.sh --lane b` | `PASS B hub wake agreement` / `SUMMARY pass=1 fail=0 skip=0` | **0** |
| `gateplan check .pi/plans/wake-mechanism-r1` | `SUMMARY FAIL=0 WARN=0 LEGACY=0 OK=1 SKIP=0` | **0** |

（lane C 自身退出码见文末。）

## 2. 锚点抽查（亲自核对，不采信自报）

### 2.1 plugin 侧（`~/pi-plugins`，全部与审计/草案一致）
- `pi-taskboard/src/wake-offline.mjs`（实测 399 行）：`PI_TASKBOARD_WAKE_OFFLINE` opt-in `:24,42`；默认值 `:25-29`（cooldown 60s、backoff 60s、maxAttempts 3、maxPerHour 6）；`managedSessionTargets` `:61-89`（四表 SQL 与审计一致）；`resolveWakeEndpoint` 只读 `<hubConfigDir>/token` 显式忽略窄令牌 `:116-126`；`classifyMissingSession` `:131-145`；硬拒链 `cwd_not_allowed/:237`、`cwd_missing/:241`、`no-primary-token/:246`、`retry-cap/:273`、`spawn-hour-cap/:278`、`hourly-cap/:283`、`child-session/:300`、`inactive`（`:304`）、`handed-off/:309`、`already-live/:314`；`POST /v1/sessions` body `{id,cwd}` 无 boot/prompt `:322-327`；`409 read_only_session⇒child-session` `:362`。审计/设计引用的 `:154-398`、`:232-234`、`:268-285` 与实码吻合。
- `pi-taskboard/src/pump.mjs`：env 门 `:551`，`wakeOffline` 调用 `:560`，不可枚举 `result.wake` `:574`，db close 推迟 `.finally` `:564-566`；`cli.mjs` 未 `await result.wake`（`cli.mjs:520-521` 直接取 `pumpOnce`）。与审计 §1.6 一致。
- `pi-mailbox/bin/mailbox-send`：`--queue-if-offline` 仅配 `--session-id` 的用法闸 `:346` 与报错；`queueOffline` `:635-669`（先 `atomicWriteJson` 落 `pending/<sid>/<id>.json`，成功后 `writeWaitingForSession({source:"mailbox",ref:id,deadline:queuedAt+7d})`，stdout `queued id=... session=...` `:667`）；离线不排队路径 `return EXIT.precondition`（exit 3，丢件）`:738,778`；歧义门 `:754-762`。与审计 §1.1/§3 一致。
- `pi-mailbox/index.ts`：`session_start` 的 `!ctx.hasUI || mode!∈{tui,rpc}` 门 `:220`；`drain()` 先 `drainPendingForSession` 再 `drainInbox` `:182-196`；默认轮询 `DEFAULT_POLL_MS=4000` `:99`。`drain.ts:195-196` 确实只有 `drainInbox()` 内部调 `collectInboxGarbage/collectPendingGarbage`（与审计「GC 只随活会话 drain 跑」一致）。
- `pi-auto-core/src/waiting.mjs`（实测 492 行）：`WAITING_GRACE_MS=30min` `:27`；`writeWaitingForSession` `:356`、`removeWaitingForSession` `:379`、`readWaitingEntriesForSession` `:197`、`pruneWaiting` `:473`；实跑 `grep -rn pruneWaiting --include='*.mjs' --include='*.ts' --exclude-dir=node_modules --exclude-dir=test .` 仅命中 `pi-auto-core/index.mjs:81`、`contract.mjs` 转出、`pi-auto/src/contract.mjs:26` 与实现本身 ⇒ **确无生产调用点**。
- `pi-peer-agent`：`transports/hub.mjs` `POST /v1/handoff`（`stopOld:false`、`relation:"spawn"`）`:185-187`；`state.mjs:215` 复用投递只用 `--session-id`/`--pid`，**全仓 grep 无 `--queue-if-offline`**（peer-agent/handoff/timer/bg 均无）⇒ 审计「复用路径不排队」成立；`spawn/transports.mjs` 仅 hub + local 占位；`notifyPeers`/`peer-notices` 与 `PI_SESSION_SPAWN_PEER_NOTICE` 默认关 `peer-notice.mjs:21,69,75` 吻合。
- `pi-auto-boot`：`PI_HUB_BOOT=1` 门 `:79`、`event.reason !== "startup"` 跳 `:85-86`；注入走 `createSharedWake`+`injectUserMessage` `extensions/pi-auto-boot.ts:31-34`。一致。
- `pi-agent-handoff`：hub 路径 `stopOld:true` `provider.ts:414`、`relationFor` 推导 `providers/hub.ts:75-76`、`handoffErrorExtra`/`retryAfterMs` 透传 `hub.ts:178-189`。一致。
- `pi-auto-lease`：`PI_HUB + PI_HUB_URL + PI_HUB_TOKEN` 门 `:63-69`、`/lease` URL `:80-82`、默认 10s `:20`、超时 3s `:26`、`hasWaiting()` 注入 `:87-94`。一致。
- 测试面：`pi-taskboard/test/wake-offline.test.mjs`（340 行）实测 **7 个顶层 `test()` + 9 个 `t.test()` 子用例（含 6 条参数化硬拒）= 16 条**，与审计「16 条正/阴控」和 LANE-p4.md「tests 147 / pass 147」口径吻合（非编造）。
- 运行态（plugin）：`env | grep -c '^PI_TASKBOARD_WAKE_OFFLINE='` → **0**；`systemctl --user show taskboard-pump.service -p Environment` → 仅 `PATH=... PI_SPAWN_MAX_PER_HOUR=20`，**无 wake 开关**；`is-enabled/enabled`、`is-active/active`；`mailbox/pending` 0 文件；`waiting/by-session` 0 文件；`waiting/` 仅 `1272361.json`；全局 `pi-taskboard` 0.4.0 且 `src/` 无 wake 文件；全局 `pi-auto-core` 0.2.0。全部与审计一致。

### 2.2 hub 侧（`~/pi-hub/pi-hub-server` 本地 + installed 0.69.0，全部与审计一致）
- `src/server.mjs:3141-3184` `POST /v1/sessions`：`cwd_missing` `:3144-3145`；`resumeId` `:3146`；`assertWritableSession(resumeId)` `:3148`；`findSession`/`findSessionFileById` `:3149-3156`；`wantBoot = body.boot === true` `:3158`；`id = resumeId ?? randomUUID()` **未知 id 新建** `:3160`；`cwd: entry?.cwd ?? cwd` `:3164`；`if (resumeId) writeSessionInactive(resumeId, false)` `:3176`；`clientRequestId` 只对不带 `body.id` 的新建生效 `:3180-3183`。审计/协定逐条吻合（含「resume 不走 clientRequestId 幂等」「会清 inactive」「不拒 handedOffTo」）。
- `src/session-token.mjs:13-18` `SESSION_TOKEN_ROUTES` 确不含 `POST /v1/sessions`（仅 handoff 与 `sessions/:id/(prompt|abort|lease)`）⇒ 窄令牌 403 结论成立。
- `src/registry.mjs`：`open()` 同 id 已 live 直接返回 `:266-268`；`maxLive` 满 429 `too_many_live` `:269-284`；`#sessionParked` 调 `parkedStateOf` `:158-168`；`reap` `:346-349`、`reapStaleActive` `:370`。
- 错误体：`server.mjs:3992-4006` 仅 `POST /v1/handoff` 注入 `retryable/retryAfterMs`（`handoff.mjs:28-36`、`HANDOFF_DEDUPE_TTL_MS=10min` `:19`）⇒ 其它端点（含 `POST /v1/sessions` 429/409）不带，成立。
- 判活/回收同源：`auto-status.mjs` `activeExpectWakeOf:172`、`isStaleWaiting:194`、`parkedStateOf:217`、`wakeTimesOf:272`、`isStaleParked:298`、`rowAutoDetail:434`（`live===false⇒null`）、`autoInputFromRow:403`；`server.mjs` `waitingInfoOf:976`、`rowParked:2010`、`rowWaiting:2013`、`scanLiveness:2157`、`liveByLiveness:2755`、`waitingLive:2757-2779`；`childSessions` 进程内 Map + `assertWritableSession` `:919-922`；单条 `GET /v1/sessions/:id` 子会话 `readOnly:true` `:3213-3221`；`resolveTarget` 未知 404 `unknown_session` `:1121`；reaper `registry.reap(idleMs)`/`reapStaleActive` `:2372-2373`；lease 只 `touch()`、非 live 回 `{ok:true,live:false}` `:3728-3732`；`MAX_SESSIONS_LIMIT=1000` `:396`；`handedOffTo` 强制 inactive `:2022-2040`；`admin.planResume` `admin.mjs:492-540`；`session-owner.mjs` 的 `HUB_MAILBOX_TTL_MS=10min` 只投在线 pid。均与审计一致。
- 运行态错位（决定性结论复核）：installed `pi-hub-server/package.json` `0.69.0`；`systemctl --user is-active pi-hub` active，`MainPID=1260074`，`ActiveEnterTimestamp=2026-12-20 11:59:12 CST`；`sha256sum` installed `src/server.mjs=ccc0df00…` vs 本地 `09e1f4bb…`（不同）；installed `server.mjs` 中 `expectWakeCount|waitingGraceMs` 命中 **0**；installed `registry.mjs` `#sessionParked` 仍旧序（`isStaleParked`/`isStaleWaiting` 先于 `parkedExemptOf`）；installed `handoff.mjs:176` 仍旧关键 `` `${fromId ?? "unattached"}:${briefHash(brief)}` ``；`GET /v1/health` 实测 `version:"0.69.0"`、`liveLimit{value:30,source:"settings"}`、`idleMs:600000`、**无 `waitingLive` 字段**、`liveByLiveness{active:5,parked:1,inactive:0}`、`parkedLive:1`。hub 侧审计的「未部署/旧包执跑」核心论断成立。
- `docs/PROTOCOL.md` 无 `expectWakeCount/waitingLive`（h6 待做）、`PLUGIN-BRIDGE.md:59` 明记「hub 不直接解析 waiting 落盘文件」；`test/{observability-waiting,keepalive-crossrepo-fixtures,waiting-grace-param}.mjs` 均在本地工作区（`observability-waiting.mjs:13,66-71` 含「不含 ref/deadline」阴控）。
- 上游口径核对：`DECISIONS-R2.md` Q3（入口/权限/幂等/未知 id/清 inactive/429）、Q6（词表 `mailbox|taskboard`）、Q10（`waiting:boolean`+`expectWakeCount`、不暴露 ref/deadline、不升 protocolVersion）与两份草案的「复用」表述一致。

### 2.3 越界检查
- `git status --porcelain`（plugin）：与 wake-mechanism-r1 相关的未跟踪文件只有 `.pi/plans/wake-mechanism-r1/{PLUGIN-WAKE-DESIGN.md,HUB-WAKE-AGREEMENT.md,evidence/}`；**未见产品源码被 lanes 修改**。（工作区另有 `.pi/plans/keepalive-align-r2/` 夹件增删与 `pi-auto-core/test/fixtures/` 未跟踪项，其 mtime（15:42 / 14:35）与目录修改早于/独立于本轮产出，**不归因于 lane A/B**，仅记录。）
- hub 仓未改（`~/pi-hub` 只有既有未跟踪计划目录与早先 h1..h5 工作区改动，本轮未新增文件）。
- 未发现审计/草案引用不存在的方法名、库名或端点；未发现编造读数；未发现越界写产品代码或状态。

## 3. A/B 一致性核对（逐项）

| 维度 | A（PLUGIN-WAKE-DESIGN） | B（HUB-WAKE-AGREEMENT） | 结论 |
|---|---|---|---|
| 触发源 | S1 mailbox 离线后续（默认关）、S2 taskboard（P-4）、S3 peer（先排队、唤醒归 S1）、S4 auto-boot（**不作为唤醒源**）、S5 手动 | Q10：Phase 1 保持 Q3 冻结（仅 taskboard 受管）；Phase 2 扩 mailbox/peer 需新开裁定 | 大体一致；A 的 S4 明确排除与 B 未提 boot 注入，见 P2-3 |
| 权限/令牌 | 只用主令牌/设备令牌；绝不回退 `PI_HUB_TOKEN`；记录 `tokenSource` | §2/§3.1/Q7 同；窄令牌建议不放宽 | **一致**，实证也一致（`session-token.mjs`） |
| resume / 未知 id | 两步预检 + 任何路径不对未知 id POST；提议 hub `resumeOnly:true` 双保险（Q1） | Phase 1 同；Phase 2 新端点 404 `unknown_session`（Q1） | 结论一致，但**提案形状不同**（见待拍 D1） |
| inactive / handedOffTo / 子会话 | 硬拒全部（含 idle-reaped 是否置 inactive 的语义询问 Q4）；handedOffTo 平铺+lineage 任一非空 | Phase 1 plugin 硬拒；Phase 2 wake `409 session_inactive/handed_off`、**不得清 inactive**；子会话识别现状只进程内（Q4） | **一致**（含「resume 会清 inactive」的共知风险） |
| 幂等 / 退避 / 上限 | 每会话冷却 60s、退避 60s、maxAttempts 3、maxPerHour 6、受 spawn 预算；新增 `no-drain-progress`（同 refs 连续 resume 2 次停）+ wakeKey 去重 | §2/§3.1 沿用 P-4 冷却/退避/重试/小时上限；**未提 `no-drain-progress`**；§4.2 P1 验收只列现有 P-4 行为/16 条测试 | **不一致**：A 把 `no-drain-progress`（和 cwd 真源硬化）放进 Phase 1；B 的 Phase 1 验收未包含（见 P1-1） |
| waiting by-session / pending | 候选只认 `source:"mailbox"`、`ref` 非空的 by-session waiting；不新增 source 词表 | §2 职责表 + §3.3 同（真源在 plugin；hub 不读盘） | **一致** |
| 职责边界 | plugin = 准入/限流/审计；hub = 生命周期与状态真源、不主动拉起；不新增端点（Phase 1） | §1/§2/§4.1 同；reap 不拉起、不通知；A6 默认不建议 hub 自动恢复 | **一致** |
| Q3/Q6/Q10 关系 | 逐条标注复用/扩展/冲突（Q3 扩展触发源、Q6 不增词、Q10 沿用） | §6 逐条列出「复用」与「需新开 11 项」 | **一致**（且都显式写出了 Q3 冲突点） |
| 用户点的切入点 | mailbox（§1.1/§3 S1）、peer（§3 S3+Phase2 排队改动）、auto-boot inject（§3 S4 明确不作为唤醒负载，Q12） | mailbox/peer（B3 + Q10）、boot（§3.2 仅「wake 永不传 boot:true」） | 三个切入点均被覆盖；auto-boot 在 B 侧无对应文字（P2-3） |

## 4. Findings

**P1-1（跨文档阶段口径不一致，派实现前应合并）**
A §9 Phase 1 含三项产品改动：① `wake-offline` 改用 hub 行 `cwd` 做 allow/POST 并新增 `cwd_mismatch` 硬拒（A §5.2、§10 Q6）；② `no-drain-progress` 防循环闸（A §6.6）；③ `pump/cli.mjs` 暴露并 `await` `wake` 汇总。而 B §4.2 的 P1 行只写「启用 P-4 pump 唤醒（opt-in）；仅 taskboard 受管+mailbox pending」，验收项/阴控仅覆盖现有 P-4 行为与 16 条测试；B §3.3 第 2 步仍写「cwd 过 allow 白名单且目录存在（taskboard DB 源）」，未提 cwd 真源校验。另：B §3.3 第 5 步要求 `truncated:true` 时翻页/单条兜底（`wake-offline.mjs:132-145` 对非 `readOnly` 的 200 详情一律归 `unknown` 硬拒，不会误 POST，但会漏判），A 未把该项列入 Phase 1。
*最小修复*：父会话合并时二选一——(a) 把 A §9 Phase 1 这三项并入 B §4.2 的 P1 验收/阴控（推荐，因审计 §4.6 已证 cwd 真源不一致会导致「白名单放行 A 目录但 hub 用 B 目录 resume」）；或 (b) 把这三项移入 Phase 2，B P1 文案不动。并在一份文档内写死 `truncated` 的处理口径。

**P2-1（同一待拍项的提案形状不同）** A §8/§10 Q1 提 `POST /v1/sessions` additive `resumeOnly:true`（或 `wake:true`）；B §1.3/Q1 推荐新端点 `POST /v1/sessions/:id/wake`（`wake:true` 为备选）。两者都标了待拍，不冲突于结论，但父会话需先定一个形状再派。

**P2-2（硬拒原因词表小缺口）** A §3 准入硬拒第 10 条与 B §3.1/§3.2 拒绝原因清单都未列 `spawn-hour-cap`，而现码 `wake-offline.mjs:278` 确实产出该 reason；实现/测试若只按文档列 reason 会漏断言。

**P2-3（auto-boot 表述不对称）** A §3 S4/Q12 明确「resume 不触发 boot-brief、禁止把 boot 内容当唤醒负载」；B 全文只在 §3 提「wake 端点永不传 boot:true」，未写「resume 场景 boot-brief 沉默」。属契约文档应补一句的范围（plugin 侧行为已由 A 覆盖）。

**P2-4（时间敏感读数不可重算）** plugin 审计 §3.4「presence 22 个 {alive:7,stale:0,dead:15}」当前实测为 **12 个**（daemon 活跃会话变动 + `mailbox-send` 会清死条）；hub 审计 §4.3「liveSessions 8→7」当前实测 **6**、`liveByLiveness{active:5,parked:1,inactive:0}`。这些是快照读数（审计也标了时间），**非编造**，但建议标注采样时刻，或不把绝对数当结论；与结论无关的静态读数（pending/by-session=0、opt-in 未设、版本错位）均复现一致。

**P2-5（lane gate 脚本 cosmetic）** `legs/a1-design.sh` 的 `entries-covered` 把同一文件路径传两次（`"$D/evidence/plugin-wake-audit.md" "$D/evidence/plugin-wake-audit.md"`），且 `protocol-keywords`/2 有 `resume|resume` 重复项（无害，匹配仍生效）；`b1-agreement.sh` 的 `anchors` 同式重复。不影响本次 PASS，供后续整理。

## 5. 建议父会话拍板的问题清单（仅列草案间已有分歧，不新增需求）

1. **D1** 未知 id 双保险的形状：`POST /v1/sessions` additive `resumeOnly` vs 新端点 `POST /v1/sessions/:id/wake`（A Q1 vs B Q1；且前者改写 Q3「不新增端点」边界，需同步 DECISIONS-R2）。
2. **D2** A §9 Phase 1 的三项硬化（`cwd_mismatch`/hub 行 cwd 真源、`no-drain-progress`、CLI `wake` 汇总）是否进 Phase 1（A 与 B §4.2 的 P1 验收不一致，见 P1-1）。
3. **D3** 唤醒目标是否扩到普通 mailbox / peer-agent 会话：A Q7 提议 Phase 2 `PI_WAKE_MAILBOX=1` 按白名单 opt-in；B Q10 默认「不扩」（冲突需裁定）。
4. **D4** hub 侧 `inactive` 语义是否要区分「用户收起」与「空闲回收」并 additive 暴露（A Q4）；B Q2 已建议 wake 不清 inactive 且 409 —— 两者需并成一条口径。
5. **D5** hub 是否要新增离线 by-session waiting 可见性（B Q5 / P3，B 自己标可选）——是否本轮做或 defer。
6. **D6** 部署/重启 hub 与发版安装 plugin 的授权（B Q11，覆盖旧「hub 暂不重启」授权；A §11 同样只读未擅自改配置）。
7. **D7** auto-boot `.pi/boot/INBOX.md` 是否明确「不支持承载唤醒负载」（A Q12，B 未提）。

---

## 6. 结论

**verdict = PASS-WITH-NOTES**

全部 gate 与 gateplan 实测退出码 0、FAIL=0；两份审计的 `file:line` 与运行态命令读数抽查均与当前代码/运行态一致（含关键结论：全局 installed 0.69.0 旧码、h1..h5 未部署、P-4 未发体系安装、`PI_TASKBOARD_WAKE_OFFLINE` 未开、by-session/pending 为空），未发现编造锚点或越界行为；A/B 在触发源、权限、resume/未知 id、inactive/handedOffTo/子会话、幂等退避、waiting 真源、职责边界与 Q3/Q6/Q10 关系上总体自洽。唯一需在派实现前收口的是 **P1-1**（A Phase 1 硬化项 vs B Phase 1 验收不一致），其余为 P2 记录/待拍。

**lane C gate 自检（本报告落盘后运行）**：`bash .pi/plans/wake-mechanism-r1/gate.sh --lane c` → `PASS C reviewer` / `SUMMARY pass=1 fail=0 skip=0`，rc=0。
