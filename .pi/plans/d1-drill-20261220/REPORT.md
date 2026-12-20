# REPORT — D1 受控跨仓演练（隔离临时目录）

**日期**：2026-12-20（UTC 08:25 左右采样；实际读数以 `evidence/*.log` 为准）
**lane**：m6（researcher）｜**授权**：用户已批准 D1 受控演练（隔离临时目录；生产真机复测另需确认）
**脚本**：`.pi/plans/d1-drill-20261220/drill.sh`（可复跑；`DRILL_KEEP=1` 保留 `/tmp` 现场）
**结论**：**隔离演练通过，`drill.sh` 实际退出码 rc=0**（正控主链路 + 4 组阴控全部 PASS；生产 hub/state 未触碰）。

## 1. 环境隔离（实测）

- 运行期根：`mktemp -d /tmp/d1-drill-XXXXXX`（最新一次 `/tmp/d1-drill-LhYNMA`，成功后自动清理；失败时保留现场）。
- 覆盖并隔离：`HOME`、`PI_HUB_CONFIG_DIR`、`PI_HUB_UPLOAD_DIR`（`PI_HUB_UPLOAD_DIR`）、`PI_CODING_AGENT_DIR`/`PI_HUB_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR`（`PI_CODING_AGENT_SESSION_DIR`）、`PI_MAILBOX_DIR`、`PI_AUTO_AGENT_STATE`、`PI_SUBAGENT_RUNS_DIR`、`PI_TASKBOARD_STATE`、`XDG_*` 全部指向临时目录。
- **关键坑（首轮抓到的真实泄漏）**：宿主 agent 会话环境里带着 `PI_HUB_EXTRA_SESSION_DIRS=/home/xuqianhui/y700-elden/.pi/sessions`、`PI_HUB_URL=http://127.0.0.1:6768`（实际 6768）、`PI_HUB_TOKEN` 等；首轮未剥掉时临时 hub 列表读到了 212 个真实会话。已修复：`drill.sh` 启动前剥掉全部宿主 `PI_*`/`XDG_*` 变量再显式注入隔离值；`hub-runner.mjs` 另清 `PI_HUB_EXTRA_SESSION_DIRS/PI_HUB_MAX_LIVE/PI_HUB_URL/PI_HUB_TOKEN/...` 兜底。
- 修复后实测：临时 hub `GET /v1/sessions?limit=1000` 仅返回 4 个临时夹具会话（`rows=4 cwds=/tmp/d1-drill-LhYNMA/work/project`），无任何生产会话。
- 本地 hub：直接 import `/home/xuqianhui/pi-hub/pi-hub-server/src/server.mjs` 的 `createHubServer()`，**单进程**监听 `127.0.0.1:0` 随机端口（本次 42019），**未绑定 6768**、未触碰生产 service/systemd、未重启任何服务。
- 生产隔离取证（`evidence/production-isolation.log` / `evidence/isolation-compare.log`）：演练前后生产 `~/.config/pi-hub/token` sha256 与 `handoffs.json` sha256 完全一致；生产 `~/.pi/agent/state/auto` 文件数 163 → 163、`mailbox/pending` 0 → 0；临时夹具 id 在生产 waiting/pending 中无残留。

## 2. 运行命令与退出码

```bash
bash .pi/plans/d1-drill-20261220/drill.sh
# 实测：driver_rc=0；drill.sh exit rc=0；DRILL_RC=0
```

- 脚本内部顺序：隔离 env → 写 `handoffs.json` 临时夹具 → hub h1..h5 源码实现检查 → 启动临时 hub → `helpers/driver.mjs`（正控 + 阴控）→ 关 hub/清理子进程 → 生产隔离复核 → 汇总。
- 直接退出码：`driver_rc=0`、`isolation_rc=0`、`drill.sh` **rc=0**（`evidence/result.log`：`drill.sh exit rc=0 (driver_rc=0 isolation_rc=0)`）。

### hub 本地源码 h1..h5 实现检查（`evidence/hub-impl-check.log`）

- `pi-hub-server` 本地工作区：HEAD `1475d26`，工作树有 32 项改动（h1..h5 改动在工作树、**未提交未部署**）。
- h1 标记存在（`auto-status.mjs` `keepAlive`/`activeExpectWakeOf`、`registry.mjs` `waitingGraceMs`）；h3 标记存在（`handoff.mjs` 幂等键 `(from,briefHash,relation,stopOld)` + `retryable`）；h4 标记存在（`server.mjs` `waitingInfoOf`/`expectWakeCount`/`waitingLive`）；h5 夹具存在（`test/keepalive-crossrepo-fixtures.mjs` + `test/fixtures/keepalive-r2/manifest.json`）。
- 隔离复跑 hub 测试（本地源码路径）：`keepalive-crossrepo-fixtures.mjs` rc=0（`PASS (18 cases, 21 samples)`）、`waiting-grace-param.mjs` rc=0（`WAITING-GRACE-PARAM: PASS`）、`observability-waiting.mjs` rc=0（`OBSERVABILITY-WAITING: PASS`）。
- **D1 `resumeOnly`（`resumeOnly`）**：hub 本地源码与 docs **未实现**（grep 结果 `NOT_IMPLEMENTED_IN_HUB_SOURCE`）；本次按协定 Phase 1 入口 `POST /v1/sessions {id,cwd}`（插件侧预检硬拒）演练。m2 已合入 plugin 硬化（`cwd_mismatch`/`no-drain-progress`/`truncated`）但 POST body 仍为 `{id,cwd}`，不带 `resumeOnly`。
- 备注：hub `docs/PROTOCOL.md` 的 h6 文档同步尚未落地（grep `waitingGraceMs`/`waitingLive` 为 0 命中）——不影响本次隔离演练，但生产复测前应补。

## 3. 正控读数（主链路，全部 PASS）

| 步骤 | 读数 |
|---|---|
| 离线/被 reap 目标 | 夹具 `11111111-…1111` 在 hub 列表 `live=false, inactive=false, cwd=…/work/project`（模拟离线/reap 后非 live） |
| 通知排队落盘 | taskboard `create→claim→complete`（session 目标默认 `--queue-if-offline`）→ `pending/1111…/<taskboard:t-…:1:done:v2>.json` 1 个；`waiting/by-session/1111….json` 1 条 `{source:"mailbox",ref:<id>,since,deadline=since+7d}` |
| 预检 | `wakeOffline` 发 1 次 `GET /v1/sessions?limit=1000`（仅 1 次） |
| resume | 主令牌 `POST /v1/sessions` 1 次，body `{"id":"1111…","cwd":"/tmp/…/work/project"}`（无 `boot`、无 `prompt`）；Authorization=`Bearer <临时 hub 主令牌>`（故意在 env 放 `PI_HUB_TOKEN=narrow-…`，实测未被使用） |
| 唤醒汇总 | `enabled=true, candidates=1, attempted=1, resumed=1, deferred=0, failed=0, rejected=0, skipped=0` |
| 假 pi spawn | 仅 spawn 1 次（`spawn.log` 1 行，pid=4023945；hub live 行 `live=true` 且 `pid` 与 spawn pid 相同、同 sessionId） |
| `session_start` drain | 真实 `pi-mailbox/index.ts` `session_start` 执行 1 次：`sent=1`，注入文本 `【pi:mailbox】 taskboard t-… done (attempt 1): d1 drill done` |
| 收尾状态 | `pending/1111…` 清空（0 文件）；`waiting/by-session/1111….json` 中该 mailbox ref 已撤销（entries=[]）；hub 行 Q10 观测字段 `waiting=false, expectWakeCount=0` |
| 审计 | taskboard events `pump.wake_resumed` 1 条（detail `sessionId/status:201/boot:false/refsHash`） |

## 4. 阴控读数（全部 PASS）

| 阴控 | 激励 | 实测读数 |
|---|---|---|
| **D 重复投递** | 同一 message id 重新 `--queue-if-offline` 再跑一次 `session_start` drain | `drain-once` 进程 `sent=0`（delivered-ids 24h 去重命中并扣件），pending 清空、waiting 撤销 —— **不重复投递** |
| **C 已 live 不重复唤醒** | 目标 live 后再排队 `msg-d1-live-2`，过冷却时间后再拍 `wakeOffline` | `attempted=0, resumed=0, rejected=1`（事件 `already-live`）；POST 0 次；spawn 仍 1 次；fake-pi drain 仍仅 1 行；pending `msg-d1-live-2` 保留（未被误 drain） |
| **B1 opt-in 关** | 不设 `PI_TASKBOARD_WAKE_OFFLINE`（`PI_TASKBOARD_WAKE_OFFLINE`）拍一次 | `enabled=false, candidates=0, attempted=0`；fetch 调用 **0** 次；spawn 0；pending 保留 1 个、waiting 保留 —— **不满足条件不唤醒** |
| **B2 状态硬拒** | `inactive:true`、`handedOffTo` 非空、未知 id 三个目标各有 pending+waiting，一起拍 `wakeOffline` | `candidates=3, attempted=0, resumed=0, rejected=3`；仅 2 次 GET（列表 + unknown 单条探测），**POST 0 次**；spawn 0/0/0；unknown 未在 hub 新建（列表无该 id）；三目标 pending 全保留；拒绝原因 `inactive` / `handed-off` / `unknown` 全部命中 |

合计：positive POST=`1`、already-live POST=`0`、negative POST=`0`、negative GET=`2`；`spawnMain=1`、`drainMainLines=1`、`drainMainSent=1`、`duplicateDrainSent=0`（`evidence/driver-summary.json#totals`）。

## 5. 证据文件

- `evidence/drill-run.log`（driver 逐项 PASS/FAIL 原文）
- `evidence/driver-summary.json`（结构化读数 / fetch 调用 / 断言明细）
- `evidence/hub-impl-check.log`（hub h1..h5 源码标记 + 隔离测试 rc + resumeOnly 缺失记录）
- `evidence/hub-server.log`（临时 hub 单进程日志）
- `evidence/spawn.log`、`evidence/drain.log`（假 pi spawn / 真实 mailbox drain 读数）
- `evidence/production-isolation.log`、`evidence/isolation-compare.log`（生产未触碰取证）
- `evidence/result.log`、`evidence/tmp-path.txt`、`evidence/hub-endpoint.redacted.json`

## 6. 残余风险与是否建议进生产复测

1. **未做生产真机复测**（按授权边界只做隔离）——整链在真机仍为「未验证运行态」：live hub 现仍是旧 0.69.0（h1..h5 本地未提交/未部署），全局安装的 plugin 是否含 wake-offline/by-session 需父会话在发布安装后确认。
2. **D1 `resumeOnly:true` 未在 hub 代码落地**：本次靠 plugin 预检硬拒未知/inactive/handedOffTo；若 waker 配置错或并发窗口出现，hub 对未知 id 仍会新建会话（Phase 1 既有语义）。建议生产复测前明确是否补 hub additive `resumeOnly` 实现（closeout PLAN 当前没有对应 hub lane；m1 只改了协定文档）。
3. **hub h6 文档未同步**（`docs/PROTOCOL.md` 缺 `waitingGraceMs`/`waitingLive` 等），属于 keepalive-impl-r1 h6 待办；不影响代码演练，但影响协议可核对性。
4. **假 pi 代替真 pi**：drill 用 `helpers/fake-pi.mjs`（真实插件 `pi-mailbox` session_start drain + 真 pi-mailbox pending 认领/去重，但 RPC 响应是夹具）。真机还需验证真实 pi 进程/扩展加载（settings.packages、`PI_HUB_TOKEN` 注入、真实模型/UI 模式）。
5. **未覆盖**：hub 子会话 `readOnly` 真路由（plugin 单测已覆盖 `child-session`）；429 `too_many_live` 退避；多 waker 并发；真实 `session_start` 之外 tick drain 时序（drill 设 `PI_MAILBOX_POLL_MS=0` 以避免测试竞态）。
6. **建议**：**建议进生产复测，但作为下一步受控步骤**——先由父会话按发布规则完成 hub h1..h5 提交/部署与 plugin 发版安装（`pi-auto-core 0.4.0` + `pi-taskboard`），再按用户另行确认做生产小任务复测；本报告不授权/不声称生产已通。
