# L0 运行时证据：交接「派发≠换手」两次真实事故（2026-12-08 / 2026-12-09）

数据源：`~/.pi/agent/state/auto/audit.log`（pi-auto 的审计，4,787 条，0 坏行）。
复跑命令（只筛同 cwd ±15 min 与本类事件）：

```bash
cd ~/.pi/agent/state/auto && python3 - <<'EOF'
import json,datetime
rows=[json.loads(l) for l in open('audit.log') if l.strip()]
keys={'renew-requested','renew-handoff','renew-handoff-done','renew-handoff-unconfirmed','wake-delivered','idle-armed','idle-nudge','session-start','session-end','off','timer-set','timer-cancel','timer-wait','bg-start'}
def ts(s): return datetime.datetime.fromisoformat(s.replace('Z','+00:00'))
for center in ['2026-12-08T14:47:26.286Z','2026-12-09T01:22:42.838Z']:
    c=ts(center); print('='*20,center)
    for d in rows:
        try: t=ts(d.get('ts',''))
        except: continue
        if abs((t-c).total_seconds())<=900 and d.get('cwd')=='/home/xuqianhui/lobcorp-remake-rs':
            print(d.get('ts'),d.get('kind'),{k:v for k,v in d.items() if k in ('from','to','reason','n','kinds','deliverAs','rounds','keepAlive','percent')})
EOF
```

## 事故 1 — 2026-12-08T14:47Z（lobcorp-remake-rs）

| 时间 | 事件 | 读数 |
|---|---|---|
| 14:44:58 | `renew-requested` | 到交接线，登记请求 |
| 14:47:26 | `renew-handoff` | 真正派发 `/handoff-new`（percent=16.55） |
| 14:47:26 → 14:57:33 | **无任何事件**（无 `session-start` 新会话、无 `idle-armed`、无 `wake-delivered`） | 会话不被叫醒、也没换手 |
| 14:57:33 | `session-end reason=quit` | 人手动退出 |

⇒ 「派发≠换手」后 pi-auto 记完 renew-handoff 就清 pendingHandoff 且不再排 idle：**既不交棒、也不会再被叫醒**（正是 e925021 提交信息描述的那条）。

## 事故 2 — 2026-12-09T01:22Z（同 cwd）

| 时间 | 事件 | 读数 |
|---|---|---|
| 01:22:37 | `renew-requested` | |
| 01:22:42 | `renew-handoff` | percent=27.22 |
| 01:22:42 → 01:25:28 | **无任何事件** | 同上 |
| 01:25:28 | `session-end reason=quit` | 人手动退出 |
| 01:26:05 | `session-start`（同 cwd，resumed=false） | 3 分钟后由外部（人/hub）重开 |

⇒ 两次都是「停在原地直到人退出」。`~/.pi/agent/state/agent-handoff/audit.log` 现在只有 2 行（2026-12-09T02:11:42 `/tmp/hdtest3` 的 dispatch+refuse(debounce)），**事故当时没有落盘证据** ⇒ 拒收/取消原因至今不可归因。

## 事故 3 / 4 — 2026-12-08T23:53Z 与 2026-12-09T00:42Z（Median）

| 时间 | 事件 | 读数 |
|---|---|---|
| 12-08 23:53:53 | `renew-handoff` | 之后到 00:04:12 `session-end quit` **零事件**（10 分钟后人退出） |
| 12-09 00:42:14 | `renew-handoff` | 直到 **00:56:25** 才 `idle-armed`（14 分钟后），01:01:25 `idle-nudge` ⇒ 期间同样无排程 |

⇒ 按「派发后 10 s 内没有同 cwd 的 `session-end`」口径，16 次 `renew-handoff` 中 **4 次没换手（25%）**：
`12-08T14:47:26 lobcorp` / `12-08T23:53:53 Median` / `12-09T00:42:14 Median` / `12-09T01:22:42 lobcorp`。

## 交接事件总量

`grep -c '"kind":"renew-handoff"' audit.log` = 16；`renew-requested` = 16；**没换手 4 次**；`renew-handoff-done` / `renew-handoff-unconfirmed` = **0**（新判据 e925021 今天才加，尚无真实样本）。

## 相关但独立的读数

- `state/auto/` 947 个 session-*.json（940 个 pid 已死），最早 mtime 2026-12-07：**约 470 个/天，无清理**（详见 `state-count.md`）。
- `state/auto/bg/` 104 个目录 + 顶层散件 `2705282.json`、`1630587.json`、`987068.json`、`124025.json`、`2883308.json`、`638300.json`。
- `state/auto/audit.log` 725 KB 无轮转。

## L0 补充：e925021 的兜底路径代码锚点

- `pi-auto/src/units/session/settle.ts:52-93` `watchHandoff()`：`PI_AUTO_HANDOFF_CONFIRM_MS` 默认 3s、150ms 轮询、读 `readState(process.pid).sessionId` 比对；
  超时 → `renew-handoff-unconfirmed` + 第一次 `rt.wake(kind:"handoff", deliverAs:"followUp")` + 第二次 `armIdle`。
- `pi-agent-handoff/extensions/pi-agent-handoff.ts:284-295` 每条出口 `appendHandoffAudit`；`:355-377` 取消/异常 `rollback()` 回滚 brief + `usedThisRun` + 去抖/同会话时钟。
- 待 L1 判定的残余风险：**3s 窗口是硬猜**（换手慢于 3s 会被判失败并把「交棒没生效」叫醒投进可能已换过的新会话）；重试一次若根因是 `switch-cancelled`（pi-subagents/session-integrity 挡），第二次必然同样失败 ⇒ 那次 wake 是空转。
