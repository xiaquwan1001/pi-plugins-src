# LANE C — handoff-watch（执行记录）

**谁做的**：子代理首启在「读 PLAN」这一步就 UND_ERR_HEADERS_TIMEOUT（网关抖动，零产出），
按「同工单不重复丢轮次」由 L0 主会话直接实现。契约仍按 PLAN §1.1，未改字段。

## 产物

| 路径 | 说明 |
|---|---|
| `~/.pi/agent/bin/handoff-watch` | py3，`--once/--dry/--json/--selftest/--help`，267 行（含 11 条自测） |
| `~/.config/systemd/user/pi-handoff-watch.service` | `Type=oneshot`，`Environment=PI_TAKEOVER_ARMED=1`，`Nice=19`，`TimeoutStartSec=120` |
| `~/.config/systemd/user/pi-handoff-watch.timer` | `OnBootSec=3min`、`OnUnitActiveSec=90s`、`RandomizedDelaySec=15`、`Persistent=false` |

## 验收读数（本机实测）

- `--selftest` ⇒ **11/11 PASS**（无 marker / 死 pid / 活 pid / 活 owner / 24 h 过期 / claim 已存在 /
  未 arming / schema 漂移 / hub 不可达 / hub 失败不留 claim / brief 形状）。
- 阴性控制（把 `pid_alive` 改成恒 false）⇒ `9/11`，`live-pid`、`live-owner` 两条按设计变红 ⇒ 判据有判别力。
- `--dry` 在真状态目录：前后 `find|md5sum` 一致 ⇒ 零写。
- **真阳性 e2e**：手写 marker（cwd `/tmp/hw-e2e`、死 pid）→ `PI_TAKEOVER_ARMED=1 --once` ⇒ hub `201`，
  新会话 `fc2b4932-044b`，首条 user 消息 = `【pi:handoff:kickoff】 # e2e…` + `【pi:auto:takeover】…` + Todo/原会话；
  marker 被消费、claim 落盘。随后 abort 该会话并清掉 `/tmp/hw-e2e` 夹具（session 文件一并删除，保留审计行）。
- **活 owner 守卫（真 presence）**：对 `~/pi-plugins`（本会话 pid 2576297 活着）写 marker ⇒ `skip reason=live-owner ownerPid=2576297`，marker 保留。
- `automation --check` ⇒ 71 条单元引用 / 0 问题；timer 已 `enable --now`，首跳 `status=0/SUCCESS`。

## 口径说明（与 PLAN 的差异，均已在代码注释里写）

1. **未 arming 时不删任何东西**（含过期 marker）：只审计 `disarmed`（同一 marker 每小时最多一条，防 90 s 刷屏）。
   PLAN 的「过期即删」只在 arming 后才发生 —— 未武装的巡检不该改动别人的状态。
2. **claim 判据先于冷却**：同一个 marker 已有 claim 时，`claimed` 比 `cooldown` 更准确。
3. **hub 不可达时不写 claim**：否则一次网络抖动会把这个 marker 的 30 min 冷却锁死。

## 遗留（不属于 P0）

- 崩溃且没留 marker 的会话不在 P0 范围（PLAN §2 P1：`keepAlive=true` + 硬等待件，默认关）。
- resume 形态（`POST /v1/sessions{id}`）未做；P0 只走新建会话 + brief。
## 补：全链路 e2e（真 pi 进程，2026-12-10 18:38 CST）

1. `PI_AUTO_AGENT_STATE=/tmp/marker-e2e/state pi -p --no-session "调用 auto_switch action=off next=… todo=…"`
   ⇒ 真 pi 里工具真的写出 `/tmp/marker-e2e/state/next/33d34ce5.json`，字段与 §1.1 逐字一致
   （`version/at/pid/procStart/sessionId/cwd/next/todo/human`）。
2. `PI_AUTO_AGENT_STATE=/tmp/marker-e2e/state PI_TAKEOVER_ARMED=1 handoff-watch --once`
   ⇒ `handoff / ok / http=201 / result=ok`，marker 被消费（`next/` 空）、claim+审计落盘。
3. hub 新会话 `ff3efbc0-4f92`，首条 user 消息 = `【pi:handoff:kickoff】 # e2e marker 验证` + `【pi:auto:takeover】…` + Todo/原会话。
4. 清理：`DELETE /v1/sessions/<id>`（`{"stopped":true}`）、删 `/tmp/marker-e2e` 与对应 session 目录；
   现存 live 只剩 `/home/xuqianhui` 那条既有 hub 会话。
