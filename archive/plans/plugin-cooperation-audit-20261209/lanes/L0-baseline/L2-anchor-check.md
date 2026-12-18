# L0 对 L2 结论的锚点复核 + 一条 L0 新发现

## 复核（全部命中）

| L2 主张 | L0 复核 | 结果 |
|---|---|---|
| P1：bg 完成检测不看 pid 活性 ⇒ settle 永远 `timer-wait`、永不 `armIdle` | 跑 L2 的 `/tmp/autoaudit/repro-deadlock2.mjs`（需先 `mkdir -p /tmp/proj-dl`） | **命中**：`settle 后 phase: settled idleDueAt: null`、10 轮后 `idleDueAt: null idleNudges: 0`、`timer-wait=true` |
| 生产形态同型 | `bg/` 107 目录 / 100 个有 rc；7 个无 rc，其中 3 个仍被索引引用且 job pid 已死（`bg-mxe0n7vx-209a` 2760494 / `bg-mxeutz43-700f` 559170 / `bg-mxeszkly-bc02` 3384476），4 个无引用 | **命中**；三份索引的 holder pid 也都已死 ⇒ 当前没有**活着**的卡死会话，但形状真实 |
| P1：`session-*.json` 无 GC | L0 实测 947→951（15 分钟内 +4）；`grep -rn readdirSync pi-auto/src` 只命中 timer/bg | **命中** |
| `audit.log` 已接线轮转 | `grep -n rotateLog pi-auto/src/kit/paths.ts` | 命中（2 MiB，本机 725 KB 未到阈值） |
| `bg/<pid>.json` 是会话索引不是遗留件 | `bg/2705282.json` 内容是数组、元素 `{id,pid,command,log,rcFile,...}` | 命中（L0 先前把它记成「遗留件」，撤销） |
| `phase=idle-wait + idleDueAt=null` 合法 | 本机 `session-2772187.json` 与 `switch.ts:48-53` | 命中 |

## L0 新发现（L2 未覆盖）：开机简报的 INBOX 没有年龄闸 ⇒ 可跨天投递陈旧指令

- `pi-auto/src/units/boot/index.ts:60` 的 `now()` **只用于** `.pi/boot/boot-consumed` 的时间戳（`:97`）；`policy/boot-brief.ts` 全文无 mtime/age 判据（`grep -n 'mtime\|ttl\|stale'` 零命中）。
- `pi-hub boot` 走 `POST /v1/sessions {boot:true}` 且**不带 sessionId**（`bin/pi-hub.mjs:792-796`），所以正常路径 reason=`startup`、PI_HUB_BOOT=1，闸门成立。
- 但若开机那一刻该 cwd 已有别的 pi 持有该会话，hub 返回 `attached`（`boot=false`，`bin/pi-hub.mjs:800-803` 只 warn）⇒ 不 spawn ⇒ `.pi/boot/INBOX.md` **不认领、不消费**。
- 下一次机器开机（可能几天后）新会话启动时才认领 ⇒ **把几天前的一次性指令当今天的简报投出去**，审计里只看得到一条成功的 `boot-brief`。
- 判据建议（下一轮修）：认领前判 INBOX mtime 超过 `PI_AUTO_BOOT_INBOX_MAX_AGE_H`（默认 24h）就 rename 到 `boot-consumed/` 并记 `boot-brief skip reason=inbox-stale`。
