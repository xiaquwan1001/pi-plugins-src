# LANE-m6 —— D1 受控跨仓演练（隔离临时目录）

**lane**：m6（researcher）｜**写面**：`.pi/plans/d1-drill-20261220/**`、本文件（未改产品代码/其他 lane/生产状态；未 commit/tag/push；临时文件仅 `/tmp/**`）
**任务**：执行用户已批准的 D1 受控跨仓演练：隔离临时 HOME/状态 + 本地 `pi-hub` 单进程（随机端口）+ plugin 代码/夹具；覆盖「离线/reaped → pending 落盘 + waiting 写 → resume 同 sessionId → `session_start` drain 一次」正控 + 阴控；先检查本地 hub h1..h5 实现。

## 1. 执行结果

- 命令：`bash .pi/plans/d1-drill-20261220/drill.sh`
- **实际退出码：`rc=0`**（`driver_rc=0`、`isolation_rc=0`；`evidence/result.log`）
- 产物：`drill.sh`、`REPORT.md`、`helpers/{hub-runner,fake-pi,drain-once,driver}.mjs`、`evidence/*.log`（`drill-run.log`、`driver-summary.json`、`hub-impl-check.log`、`hub-server.log`、`spawn.log`、`drain.log`、`production-isolation.log`、`isolation-compare.log`、`result.log`）
- 环境隔离：临时根 `/tmp/d1-drill-XXXXXX`（本次 `/tmp/d1-drill-LhYNMA`，成功后自动清理）；临时 HOME/PI_HUB_CONFIG_DIR/PI_CODING_AGENT_SESSION_DIR/PI_MAILBOX_DIR/PI_AUTO_AGENT_STATE/PI_TASKBOARD_STATE 等全部隔离；临时 hub 端口 42019（≠6768）。首轮抓到的宿主 `PI_HUB_EXTRA_SESSION_DIRS` 泄漏已修复并复跑确认（临时 hub 仅见 4 个临时夹具会话）。生产 token/handoffs sha256、`~/.pi/agent/state/auto` 文件数 163→163、mailbox pending 0→0 均未变。

## 2. hub 本地源码 h1..h5 检查（演练前置）

- 本地 `pi-hub-server` 工作树（HEAD `1475d26`，32 项未提交改动）已实现 h1（keepAlive/waitingGraceMs/activeExpectWakeOf）、h3（handoff 幂等键 `(from,briefHash,relation,stopOld)` + retryable）、h4（`waitingInfoOf`/`waiting`/`expectWakeCount`/`waitingLive`）、h5（`test/keepalive-crossrepo-fixtures.mjs` + `test/fixtures/keepalive-r2/**`）。
- 本地源码隔离复跑：`keepalive-crossrepo-fixtures.mjs` rc=0（18 cases / 21 samples PASS）、`waiting-grace-param.mjs` rc=0、`observability-waiting.mjs` rc=0。
- **D1 `resumeOnly:true`**：hub 本地源码/docs **未实现**（`NOT_IMPLEMENTED_IN_HUB_SOURCE`）；本次按 Phase 1 协定入口 `POST /v1/sessions {id,cwd}` + plugin 预检硬拒演练（m2 已合入 `cwd_mismatch`/`no-drain-progress`/`truncated`，POST body 仍 `{id,cwd}`）。
- hub `docs/PROTOCOL.md` h6 文档尚未同步（缺 `waitingGraceMs`/`waitingLive`），不影响本次演练。

## 3. 正控读数（全部 PASS）

- 离线夹具 `1111…`：hub 列表 `live=false, inactive=false, cwd=…/work/project`。
- taskboard `create→claim→complete`（session 目标默认 `--queue-if-offline`）⇒ `pending/1111…/<taskboard:t-…:1:done:v2>.json` 落盘 1 个 + `waiting/by-session/1111….json` 1 条（`source:"mailbox"`, `deadline=since+7d`）。
- `wakeOffline`：`enabled=true, candidates=1, attempted=1, resumed=1, rejected=0`；仅 1 次 `GET /v1/sessions?limit=1000` + 1 次主令牌 `POST /v1/sessions`（body `{id,cwd}`，无 `boot`/无 `prompt`；未用 env 中的窄令牌 `PI_HUB_TOKEN`）。
- resume 同 sessionId：假 pi spawn 恰好 1 次（pid=4023945），hub live 行 `live=true`、`pid` 与 spawn pid 相同；真实 `pi-mailbox` `session_start` drain `sent=1`；pending 清空、waiting 撤销、hub 行 `waiting=false, expectWakeCount=0`；审计 `pump.wake_resumed` 1 条（`boot:false, status:201, refsHash`）。

## 4. 阴控读数（全部 PASS）

- **重复 id 不重复投递**：同 message id 重新排队后再 `session_start` drain ⇒ `sent=0`（delivered-ids 24h 去重命中扣件），pending 清空、waiting 撤销。
- **已 live 不重复 POST/spawn**：目标 live 后再排队 `msg-d1-live-2`，过冷却再拍 ⇒ `attempted=0, rejected=1`（`already-live`）、POST 0、spawn 仍 1、drain 仍 1 行、pending 保留（不误 drain）。
- **opt-in 关**：不设 `PI_TASKBOARD_WAKE_OFFLINE` ⇒ `enabled=false, attempted=0`，fetch 调用 **0**，spawn 0，pending/waiting 保留（不满足条件不唤醒）。
- **状态硬拒**：`inactive:true` / `handedOffTo` 非空 / 未知 id 三目标同拍 ⇒ `candidates=3, attempted=0, rejected=3`，仅 2 次 GET、**POST 0**，spawn 0/0/0，未知 id 未新建，pending 全保留，拒绝原因 `inactive` / `handed-off` / `unknown` 命中。

## 5. 残余风险 / 待父会话

- 未做生产真机复测（按授权只做隔离）；live hub 仍为旧 0.69.0（h1..h5 本地未提交未部署），plugin 全局安装版本需发版安装后确认。
- D1 hub 侧 `resumeOnly:true` 未实现（closeout PLAN 无对应 hub lane）；当前依赖 plugin 预检，未知 id 在 hub 侧仍可被新建。建议父会话明确是否补实现后再排生产复测。
- 假 pi 替代真 pi（真实 `pi-mailbox` drain/去重已跑，但 RPC/模型/扩展加载为夹具）；未覆盖子会话 `readOnly` 真路由、429 `too_many_live` 退避、多 waker 并发、poll tick drain 时序（drill 设 `PI_MAILBOX_POLL_MS=0`）。
- **建议**：先按发布规则落 hub h1..h5 与 plugin 发版安装，再由用户另行确认做生产小任务复测。

gate 退出码：0（`bash .pi/plans/closeout-20261220/gate.sh --lane m6`）
