# PLAN: 会话退出后接手（handoff-watch）— 裁定与最小切入

> 背景：2026-12-10 y700 `Handoff aborted` 假失败（已在 pi-agent-handoff 0.9.2 修）+ 「单元任务做完 → off → 进程退出，
> 没人接手」的口径缺口。调查全文见同目录 `INVESTIGATE.md`（子代理 `handoff-watcher-locus`）。

## 0. 结论（L0 裁定，2026-12-10）

1. **落点选 D**：独立 `~/.pi/agent/bin/handoff-watch` + systemd user timer。理由：A/B/C 都不能在「进程已死」之后运行，
   且 hub 当前不在 systemd 手里（`pi-hub.service` auto-restart 881 次，6768 被手起实例 pid 3549420 占用）——把接手判据
   塞进会崩的进程里等于把缺口搬走。
2. **但报告的 G2 判据不能照抄**，两处必须改：
   - **G2d 配对错了**：`dispatch.sessionId` 是被换掉的**旧**会话，`swapped.sessionId` 是**新**会话 ⇒ 必须按
     `swapped.fromSessionId` 配对。按正确口径重算：真正「dispatch 了但没换手」的是 **3 个会话**（都在 2026-12-09，
     全是今天已修的 0.9.2 bug），不是报告说的 8 个。⇒ 修完之后「交棒断线」这一支的价值已经很低。
   - **主判据换成显式意图，不用启发式**：`keepAlive/idleDueAt/phase` 这类字段的假阳率高（1049 条 `session-end` 里
     753 条 `keepAlive:true`，单判据假阳 ≈ 90%），而且它**救不了用户真正抱怨的场景**（agent 主动 `off` 的收口，
     `keepAlive=false` 且状态文件已被 `removeState` 删掉 ⇒ 报告自己也说这是良性假阴）。所以主线改成「**agent 显式留下
     下一批**」。
3. **因此最小切入 = P0（显式意图 marker + watcher 只认 marker）**，崩溃/断线替补做 P1，默认关。

## 0.1 落地事实（2026-12-10 18:35 CST，P0 完成）

| 项 | 读数 / 证据 |
|---|---|
| lane A hub 启动归属 | 根因 = 手起实例占 6768 + unit 丢 `StartLimitIntervalSec/Burst`（restart counter 1634）；改为 systemd 唯一持有者后 `ActiveState=active`、`NRestarts=0`、`/v1/health` version `0.25.5` |
| lane B pi-auto | 3.1.3（`off` 带 `next/todo/human` → `state/auto/next/<sha8>.json`）；`npm test` 109 pass / 0 fail；tsc 0；npm 已发 |
| lane C handoff-watch | 父会话自做（子代理首启 headers timeout、零产出）：`--selftest` 11/11；`--dry` 零写；真阳性 e2e hub `201` + kickoff 首条含 `【pi:auto:takeover】`；活 owner 守卫实测 `skip live-owner ownerPid=2576297` |
| 武装 | `systemctl --user enable --now pi-handoff-watch.timer` 已执行，首跳 `status=0/SUCCESS`，`OnUnitActiveSec=90s` |
| 验收门 | `bash gate.sh` → **PASS=11 FAIL=0 SKIP=0（exit 0）**；其中 S3 由 grep 改成 JSON 解析 + S3b 判据自证（原写法在 `"action": "handoff"` 带空格时永不命中 = 假绿） |
| **现场回归（2026-12-11 20:5x，human 门修订）** | 假 hub（127.0.0.1:18923，`POST /v1/handoff` 落 body 到 /tmp）+ 临时 marker（`/tmp/hw-live/cwd`，`human="上游 review 回复，由用户转达"`）⇒ `handoff-watch --once` = `handoff ok`；**POST 正文（= kickoff brief）实测带四层标记**：「历史人工门（写于 …，由会话 sess-aa1feb0c 收工时留下；未核实是否已解决）/ 不是你这一轮收到的用户消息 / 先核实 / Human: 原文」。夹具已删（`rm -rf /tmp/hw-live`）。 |

## 1. P0：显式意图（L0 定稿，2026-12-10；两条 lane 按 §1.1 契约并行）

### 1.1 冻结契约（两条 lane 都不得改名/改语义）

**marker 目录**：`$PI_AUTO_AGENT_STATE/next/`（缺省 `~/.pi/agent/state/auto/next/`），文件名由 pi-auto 决定，
**消费方只 glob `next/*.json`**，一律以 JSON 内的 `cwd` 为准（不自己算哈希、不猜文件名）。

**marker 形状**（`version:1`）：

```json
{
  "version": 1,
  "at": "2026-12-10T09:10:34.341Z",
  "pid": 766159,
  "procStart": "1962711",
  "sessionId": "01a25e9e-6e18-7421-b9ba-dfe4c2af6f59",
  "cwd": "/home/xuqianhui/y700-elden",
  "next": "一句话：下一批要干什么（必填，非空）",
  "todo": "文件+章节指针，可空",
  "human": "卡人的项，可空"
}
```

- **写**：仅 pi-auto `auto_switch({action:"off", next})`（`next` 非空才写）。`session_shutdown` **不删**。
- **删**：① 同 cwd 的会话 `on` 成功、或 `handoff` 成功；② watcher 成功接手（hub 201/200）或 hub 回 409（已有 owner）；
  ③ `at` 超过 24 h（watcher 删并审计）。
- **watcher 动作**：`POST /v1/handoff {cwd, brief, goal, kind:"auto", stopOld:false}`；
  `brief` = `【pi:auto:takeover】<next>` + `\n\nTodo: …` + [`\n\n` human 块，见下] + `\n\n原会话: <sessionId>（cwd，收工于 at）`。
- **`human` 段的落文口径（2026-12-11 修订，必修）**：它**不是**新会话收到的用户发言，而是上一个会话收工时留下的历史门。
  必须渲染成带四层标记的块（`human_gate_block()`）：时态（历史人工门）+ 出处（写于 `<at>`，会话 `<sessionId>`）
  + 明确否定（不是这一轮收到的用户消息）+ 动作（先核实再动手）。裸 `Human: <一句话>` 行**不合格**
  （`human_is_tagged()` 判据 + selftest 阴性控制）。现场：kirin-tool-linux `aa1feb0c` 的 kickoff 把旧门
  当成「用户刚转达了一轮 review」，先排查 gh api 才判定是 11:57Z 残留。
- **端点/token 解析**：与 `pi-agent-handoff/src/hub-provider.ts:121-147` 同口径（`PI_HUB_URL` > `~/.config/pi-hub/listen.json`；
  token = `PI_HUB_TOKEN` > `~/.config/pi-hub/token`）。**不写死端口**。

### 1.2 lane 表

| lane | 边界（只改这里） | 产物 | gate |
|---|---|---|---|
| A hub 运维 | `~/pi-hub-suite/pi-hub` + `~/.config/systemd/user/pi-hub.service*` | `pi-hub.service` 不再 auto-restart 死循环；6768 的唯一个持有者明确 | 重启计数 60 s 内不增；`GET /v1/health` 200 且版本 = `pi-hub/package.json`；不动正在服务的 hub 数据 |
| B pi-auto marker | `~/pi-plugins/pi-auto/src/**`, `extensions/**`, `test/**` | `auto_switch off` 增可选 `next/todo/human`；写 marker；`on`/`handoff` 清 marker | `npm test` 全绿 + `tsc`；新增 3 条用例（写/清/TTL 语义不回归）；`PI_AUTO_HANDOFF=manual` 行为不变 |
| C watcher | `~/.pi/agent/bin/handoff-watch`, `~/.config/systemd/user/pi-handoff-watch.{service,timer}` | 按 §1.1 消费 marker；`--once/--dry/--selftest/--json` | `--selftest` 0；`--dry` 零写；阴性对照（无 marker / 活 owner / 24 h 过期）各一条 |

并行安全：B 与 C 的唯一交叉面是 §1.1 的 JSON 形状与目录；C 不 import B、不读 B 的源码路径。

## 1.3 P0 实现要点（原表）

| # | 绝对路径 | 动作 | 规模 |
|---|---|---|---|
| 1 | `~/pi-plugins/pi-auto/src/units/session/switch.ts`（`off` 分支）+ `src/kit/paths.ts`（`nextMarkerPath`） | `auto_switch({action:"off", next:"…"})` 新增可选 `next`：收工同时写 `state/auto/next/<sha8(cwd)>.json = {at,pid,sessionId,cwd,next}`；**不**随 `session_shutdown` 删除 | +25 行 |
| 2 | 同上 `switch.ts` 的 `off` | `next` 缺省 = 现在的 off（真收工，不写 marker）⇒ 默认行为零变化 | +0 |
| 3 | `~/pi-plugins/pi-auto/src/units/session/settle.ts` / `switch.ts` 的 `on` | 拿到 marker 的会话 `on` 或 `handoff` 成功后清掉本 cwd 的 marker | +10 行 |
| 4 | `~/.pi/agent/bin/handoff-watch` | 新脚本（python3，`--once/--dry/--selftest/--json`）：扫 marker → 门 G0(pid 死)/G3(无活 owner)/G4(claim) → `POST /v1/handoff {cwd, brief: next + 指针, kind:"auto"}` | ~150 行 |
| 5 | `~/.config/systemd/user/pi-handoff-watch.{service,timer}` | oneshot + `OnUnitActiveSec=90s` | 20 行 |

判据（全部为真才动手）：marker 存在且 `at` ≤ 24 h；`pidAlive(marker.pid, marker.procStart) === false`
（同 pi-auto `state.ts:96` 口径）；`mailbox/presence/*.json` 与 hub `GET /v1/sessions?live=1` 都无同 cwd 活会话；
claim 文件 `O_EXCL` 写入成功；同 cwd 30 min 冷却。任一不成立 ⇒ 审计 `skip reason=…` 并退出 0。

## 2. P1：崩溃/断线替补（默认关，`PI_TAKEOVER_HEURISTIC=1` 才开）

- 崩溃（无 marker）：`keepAlive=true` + pid 死 + 硬等待件（`timers/<pid>.json` 非空 / `bg/` 同 cwd 未收尾 / 交棒断线按
  `fromSessionId` 配对 + 末条 `timeout|pending-lost`）。
- 动作：`POST /v1/sessions {id, cwd}`（resume 同一份 jsonl）而不是新建——崩溃时不值得再花一次 brief。
- 风险：resume 会带着膨胀上下文立刻撞交接线（乒乓），且 hub 起的是 **rpc** 会话（无 TUI），语义与原 TUI 会话不同；
  这条要等 P0 跑稳再评估。

## 3. 验收 gate（P0）

1. 阴性：`auto_switch({action:"off"})`（无 next）收工后 `handoff-watch --once` ⇒ `skip reason=no-marker`，hub live 条数不变。
2. 干跑：`--dry` 打 plan JSON，零 HTTP 写。
3. 真阳性：`auto_switch({action:"off", next:"…"})` → 关掉会话 → 90 s 内 hub 出现同 cwd 新会话（`session_added reason=handoff`），
   首条消息带 `【pi:auto:takeover】` + next 正文，marker 被消费。
4. 双开守卫：同 cwd 留一个活 TUI 时重放 #3 ⇒ `skip reason=live-owner`；hub 回 409 `session_locked` 也当成功跳过。
5. 幂等：连跑 3 次只建 1 个会话、1 份 claim。
6. 失败可见性：`PI_HUB_URL` 指死端口 ⇒ `result=hub-unreachable`，1 h 内最多 3 次尝试，不建会话。
7. `~/.pi/agent/bin/automation --check` 退 0；`docs-health --brief` 0 FAIL。

## 4. 未决（需用户点头）

- **接手用哪种会话**：hub 建 **rpc** 会话（可无人值守，但没有 TUI、`/handoff-new` 永远 `not-tui`，只能走 hub 的
  `/v1/handoff`）——P0 建议就这个；若想回到 TUI，得由桌面启动器建，watcher 只能"请启动器开"。
- **`next` 字段名与形状**：`{next: "<一句话/指针>"}` vs `{next, todo, human}` 三段（对齐 `auto_switch handoff` 的参数）。
- **hub 自身不稳**：`pi-hub.service` 881 次重启、真身是手起 pid。watcher 依赖 hub ⇒ 建议同批把 hub 的启动归属理顺
  （另立项，不在本批）。
