# lane w2 — 残留 2「两个投递者各投一次」现役生产者取证（只读）

结论：**无现役生产者**。唯一能产出 `【pi-auto 轻推】` 文本的信箱写方（pi-auto 1.x 的 mailbox 模式）
已于 2026-12-07 退役；现役写方只有 `mailbox-send`（`from:"mailbox-send"`）与 pi-hub attached
（`from:"pi-hub"`），两者都不生成该文本、也不会冒充 `from:"pi-auto"`。**建议残留 2 结案**。

## ① 一页数字（每条都可指回下面的命令块）

| 项 | 读数 |
|---|---|
| `delivered.log` 全量 | **290** 行，`2026-11-25T03:59:11.505Z` → `2026-12-09T12:32:47.328Z`（30 天窗口 = 全量） |
| 30 天 `from` 分布 | pi-auto **245** · pi-hub 16 · mailbox-send 10 · P40pro-wifi 4 · pi-plugins-boot 3 · pi-hub-suite L0 3 · pi-plugins-coord 3 · pi-plugins/hardcode-audit 2 · wechat:pi-plugins 1 · session-follow 1 · pi-hub-attach 1 · pi-plugins-round9 1 |
| **最后一条 `from:"pi-auto"` 投递** | **`2026-12-07T06:12:44.631Z`**（此后 2.5 天 **0** 条） |
| `delivered.log` 里 `file`/`claimedPid`/`sha12` 字段 | **0 / 290 行**（字段 2026-12-09 20:09 才进代码，之后还没有投递） |
| 同 pid + text 前 200 字、间隔 ≤10min 的重复对 | **11 对**，全部 `from:"pi-auto"`，最后一对 **2026-12-06T08:13:48Z** |
| 其中逐字级（`chars` 相同）真重复 | **2 组**：pid 1597104 gap=16s（chars 101/101）；pid 1575671 gap=544s（chars 528/528）。其余 9 对是 bg-done 正文 1290/1292/1320 不同、仅前 200 字撞车 → **假重复** |
| 会话 jsonl（mtime<30d，4906 个）逐字重复 user 消息、间隔 ≤180s | **14 对**：pi-auto **4 对**（2 组）+ 人工中文 10 对 |
| 人工中文那 10 对在 `delivered.log` 的命中 | **0**（`grep -c` 三条样本全 0）⇒ 客户端/用户重发，与信箱无关 |
| 现役信箱写方数量 | **2**（`bin/mailbox-send`、pi-hub `session-owner.mjs:273`）；退役 3（pi-auto 1.x、wechat mailbox 模式、session-follow） |

## ② 现役写方盘点（Q1）

| 面 | 谁写信箱 | 投什么文本 | 能否逐字等于 pi-auto 文案 |
|---|---|---|---|
| `~/.config/systemd/user/**` | **无**（`elden-mailbox-cleanup` 是 USTC 邮箱清理，与 pi-mailbox 无关） | — | — |
| `~/.pi/agent/bin/**` | `mailbox-send`（软链 `pi-mailbox/bin/mailbox-send`） | 调用方给什么投什么，`from` 默认取 `--from`/`mailbox-send` | 只有人为把 pi-auto 文案抄进 `--text` 才可能（无现役调用方这么做） |
| `~/.pi/boot-agents/**` | **无**（`grep writeMessage\|mailboxRoot\|mailbox/inbox` = 0 命中） | 只 `pi.sendUserMessage`（进程内） | 文案相同但**不落信箱** |
| `~/pi-hub-suite/pi-hub/src/**` | `session-owner.mjs:273 sendMailboxMessage()`（唯一写点） | attached 客户端 `POST prompt` 的正文，`from:"pi-hub"`、`expiresAt=10min` | 否（`attached-session.mjs:515` 只转发手机端原文） |
| `pi-wechat-gateway` | **无**（`deliver.ts` 头注：2026-12-07 mailbox 模式已删，只写 `stateDir/inbox-queue`，`grep writeMessage` = 0） | — | — |
| `crontab -l` | 空（`no crontab for xuqianhui`）；`/etc/cron*`、systemd system 单元无命中 | — | — |
| `~/.pi/agent/state/**` | 只有数据/审计文件，无脚本写信箱 | — | — |
| 全 home `【pi-auto 轻推】` 字面量（排除 node_modules/.git/jsonl/plans） | 只有 `pi-auto/src/units/session/idle.ts`（+ 一个测试夹具 `pi-mailbox/test/duplicate-id.test.mjs`） | 进程内 wake | 文案唯一源，但不写信箱 |

## ③ 形态判定表（Q2/Q3）

| 对 | 时间 / pid | 判定 | 证据 |
|---|---|---|---|
| 12-05 10:13 pid 1597104 | 16s | **形态 (c) 的原始证据，但不是第二个投递者** | `delivered.log` 该 burst **8 行**（第1,1,2,3,4,5,6,7次）；同会话 jsonl **8 条** pi-auto user 消息（第1,1,2,3,4,**1**,5,7）——**条数相等**，差的是文本：`第6次` 投了没进 jsonl，`10:13:34.757` 的 `第1次` 不在 delivered.log。该条时间戳 **偏离 4s 轮询栅格**（其余全在 `.691/.692`），且 `nudgeAttempts` 复位到 1 ⇒ 进程内重放/计数复位，不是第二写方。12-05 的 `state/auto/audit.log` 已轮转（最早 12-07T02:09Z）⇒ **未验证** |
| 12-07 08:08→08:09 pid?（lobcorp） | 55s | **不是信箱重复** | `state/auto/audit.log`：`08:08:07.034 nudge-scheduled attempt=1` + `08:08:07.086 wake-delivered kinds=[nudge]`；`08:09:01.975` 同形再来一次；**`delivered.log` 该时段 0 行** ⇒ pi-auto 2.0 进程内 wake，两次都 attempt=1（计数复位），不是两个投递者 |
| 12-07 12:11→12:13 人工中文 | 101s | 与信箱无关 | `grep -c "only 1 attempt" delivered.log` = 0 |
| 12-04 / 11-20…11-30 其余 9 对 | 7–83s | 人工/客户端重发 | 同类文本在 `delivered.log` 命中 0 |
| 12-06 08:13 pid 2256808（`delivered.log` 最后一对） | 132s | 形态 (b) 两份文件，pi-auto 1.x | 同为 `from:"pi-auto"`、`items:1`、`error.log` 该时段无 `sendUserMessage*` |

## ④ 结论（≤10 行）

1. **无现役生产者**：`from:"pi-auto"` 的最后一条信箱投递是 `2026-12-07T06:12:44.631Z`（1.x 进程），之后 0 条。
2. pi-auto 2.0（commit `c2de76f`，2026-12-07 10:30+08）起自唤醒改走 `pi.sendUserMessage`，本进程注入、不写信箱；
   `state/auto/audit.log` 的 `wake-delivered` 最早 `2026-12-07T02:23Z`，此后所有轻推都只有 audit、没有 delivered 行。
3. 另两条老写方：wechat 的 mailbox 模式 2026-12-07 删除；`pi-session-follow` 已不在 `settings.json packages`（历史 1 行投递在 12-05）。
4. 现役写方只剩 `mailbox-send`（任意文本，`from` 自带）与 pi-hub attached（`from:"pi-hub"`），都不是 pi-auto 文案的产生者。
5. 「两个投递者」这条残留**应当结案**，不要为它改 `delivery.ts`（w1 正占用该文件）。
6. 根源复盘：12-05 那对其实是**条数相等、文本错位**（第6↔第1）+ 一次 4s 栅格外的进程内重放；12-07 那对是
   2.0 进程内 wake 的 `nudgeAttempts` 复位。两者都不是「两份文件 / 两个写方」。
7. **下次复发时的 3 行判据**：① `delivered.log` 同 pid 两行看 `sha12` 相同 + `file` 相同（=同件重投）/不同（=双写）；
   ② `requeued.log` 有行 ⇒ 形态 (a) 认领后放回（gap 必 ≥10min）；③ 只有 jsonl 有、没有 delivered 行 ⇒ 进程内第二通道，
   去 `~/.pi/agent/state/auto/audit.log` 找同秒的 `wake-delivered`/`nudge-scheduled`。
8. 前提修正（给 L0）：`delivered.log` 目前 **0 行**带 `file`/`claimedPid`/`sha12` —— 字段已在 `delivery.ts:447-460`
   （commit `5598ef1`，2026-12-09 20:09）落地，但此后没有新投递，所以「一眼定性」要等下一次真实投递才可验证。

## ⑤ 复跑命令块

```bash
# 1) 投递日志：字段、from 分布、最后一条 pi-auto、≤10min 重复对
python3 - <<'EOF'
import json,collections,datetime
rows=[json.loads(l) for l in open("/home/xuqianhui/.pi/agent/mailbox/logs/delivered.log") if l.strip()]
print(len(rows), rows[0]["ts"], rows[-1]["ts"])
print(collections.Counter(r["from"] for r in rows).most_common())
print("with file/sha12:", sum(1 for r in rows if "file" in r or "sha12" in r))
pa=[r for r in rows if r["from"]=="pi-auto"]; print("pi-auto", len(pa), pa[-1]["ts"])
EOF

# 2) 会话 jsonl 逐字重复（30 天，间隔 ≤180s）
python3 ~/.pi/plans/mailbox-duplicate-20261209/lanes/inv/repro/mb-dup-scan.py   # 把 cut 改成 30*86400

# 3) 谁有信箱写点 / 谁产 pi-auto 文案
rg -n --no-heading -g '!node_modules' 'writeMessage\(|sendMailboxMessage' ~/pi-plugins ~/pi-hub-suite/pi-hub/src ~/.pi/boot-agents/src
rg -l --no-messages -g '!node_modules' -g '!.git' -g '!*.jsonl' -g '!.pi/plans' '【pi-auto 轻推】' ~

# 4) 进程内比对：audit 里的 nudge/wake 事件 vs delivered.log
grep -n 'nudge-scheduled\|wake-delivered' ~/.pi/agent/state/auto/audit.log | tail -20

# 5) 门
bash .pi/plans/residual-round9-20261209/gate.sh --lane w2
```
