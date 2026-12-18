# 调查：mailbox 跨进程对话为什么会把同一段内容投两遍

调查范围：`pi-mailbox`（主犯嫌疑人）+ 相邻面 `pi-auto` 2.0（进程内唤醒）+ `~/pi-hub-suite/pi-hub`（attached 模式投信箱）+ 宿主 `@earendil-works/pi-coding-agent` 的 `sendUserMessage` 语义。
只读仓库（`git status` 里的改动全部是本次调查之前就存在的，我没有动任何仓内文件）；写只落在 `/tmp/mb-lane/` 与本 lane 目录。

---

## 0. 一页数字

| 项 | 读数 |
|---|---|
| `~/.pi/agent/mailbox/logs/delivered.log` | 289 行（全量，2026-11-25→2026-12-09）；近 7 天 **283** 条 |
| 近 7 天投递来源分布 | pi-auto 245 · pi-hub 16 · mailbox-send 4 · P40pro-wifi 4 · pi-plugins-boot 3 · pi-hub-suite L0 3 · pi-plugins-coord 3 · pi-plugins/hardcode-audit 2 · wechat:pi-plugins 1 · session-follow 1 · pi-hub-attach 1 |
| `error.log` 近 7 天 | **281 行，全部是 `where:"contract-selfcheck"`**；`where:"sendUserMessage"` / `"sendUserMessage-async"` / `"parse"` / `"tick"` = **0 条**（最后一次 error 是 2026-12-05T14:46Z 的契约自检） |
| `requeued.log` | **文件不存在**（`logLine("requeued")` 是 2026-12-09 审计 P2 才加的，加完到现在 0 次放回） |
| `dropped.log` 近 7 天 | 68 行，全部 `stale-after-session-replacement` |
| `teardown.log` 近 7 天 | 4490 行，**reason 全是 `"shutdown"`**（`index.ts:243` 把 `event.reason` 丢了，见 §3 观测缺口 ②）；同 pid ≤120s 内多次 shutdown 的簇 297 个（短命 rpc 助手） |
| `presence.log` 近 7 天 | 4568 行，**同 pid 同一秒两条** 54 对（同一进程两次 `session_start`，多为 startup+resume 的短命 rpc 会话），1 行被并发写切成非法 JSON |
| `inbox/<pid>/` | 8 个目录，**全部为空**；无 `.delivering`/`.bad`/`.expired` 残留 |
| 真·证据面：会话 jsonl（mtime < 7 天，2096 个文件） | 全文完全相同的 user 消息、间隔 ≤180s 的**只有 5 对**；其中 4 对是 `【pi-auto 轻推…】`（101/108 字符，逐字相同），1 对是人工敲的中文（`~` 会话，该时段 `delivered.log` 一条都没有 ⇒ 不是信箱） |
| 疑点（成因候选） | 7 条：4 条可复现成因 + 2 条仅潜在（代码路径存在、真数据 0 命中）+ 1 条已排除 |
| 复现 | **成功 4/6**：(a) 注入后报错→requeue→重投 = 2 次；(a') 认领后崩溃→10 分钟放回→第二次投递；(b) 两份同文本文件 → 2 次；(d) 同 `dedupeKey` 跨轮询 → 2 次。**未能复现**：两个 drainer 同 inbox 200 条 = 0 重复；双实例同一 tick = 1 次 |

**一句话结论**：读方（`pi-mailbox`）的「认领 = 原子 rename」是对的，**同一条消息被 `sendUserMessage` 调两次的主因不是并发**，而是「**没有幂等键 + 去重只在单批/内存里**」：发送方重试/双写（两份文件）与跨 4s 轮询的重复件各投一次；其次是「**放回（requeue）不确认上一跳是否已经注入**」。真数据里 4/5 对重复是 pi-auto 的逐字重复轻推（间隔 16s/55s/101s，都不是 10 分钟量级 ⇒ 是两份文件，不是 requeue）。

---

## 1. 把「两遍」拆成可判形态（逐条给代码证据 + 可观测差异）

先说读方的临界区结构，后面每条都挂在这上面（`pi-mailbox/src/delivery.ts`）：

```
L204  collectInboxGarbage()            // 顶部：把 10 分钟以上的 .json.delivering 放回 *.json
L219-233 读 + JSON.parse 失败 ⇒ 改名 .bad
L236  fs.renameSync(full, `${full}.json.delivering`)   // ← 认领（唯一互斥点）
L241-250 isExpired ⇒ .expired
L253-268 isHandoffFromBeforeReplacement ⇒ .stale
L287-301 commitDelivered()             // 删件 + delivered++ + delivered.log
L321-338 thenable 分支：resolve 才删；reject ⇒ requeueClaimed()
L341  同步分支：commitDelivered()
L343-350 catch：isStaleCtx ⇒ 摘 timer（不放回）；其他 ⇒ requeueClaimed()
L364-372 for (plan.singles) send(...)，失败 break
L373-376 plan.merged 再 send 一次
L377-381 本轮没投出去的 .delivering 一律放回（pendingAsync 除外）
```

| 形态 | 成立条件 | 代码证据 | 日志可观测差异 |
|---|---|---|---|
| **(a) 同一 inbox 文件投两次** | 只在「认领后没删成 / 被放回」时成立 | ① `delivery.ts:349`（同步抛）与 `:336`（promise reject）→ `requeueClaimed()`（`:157-162`）；② `gc.ts:88-99` 按 **mtime 超过 `DELIVERING_STALE_MS`=10 分钟** 无条件放回（`gc.ts:18`），**不检查认领者 pid 是否还活着**；③ 删除失败后 `:377-381` 的兜底放回 | 间隔 **≥10 分钟**（gc 口径）；`logs/requeued.log` 有 `file/claimedPid/ageMs`；`delivered.log` 会出现两条 `items:1` 同文本。**近 7 天 0 次** |
| **(b) 两个文件各投一次（发送方重试/双写）** | 发送方写了两份 `<ms>-<rand>.json` | 读方**没有内容级去重**：`planDelivery()` 只对 `from==="pi-auto"` 且 `dedupeKey` 非空去重（`delivery.ts:113-135` + `pi-plugin-kit/index.mjs:279-299`），`pi-hub`/`mailbox-send` 一律原样单发（`delivery.ts:364-369`）；`writeMessage()` 每次生成新文件名（`contract.mjs:106`） | 间隔 **< 10 分钟**（没有 requeue 可言）、`error.log` 干净、两条 `delivered.log` 的 `from` 相同、`items:1`。**真数据命中**：pid 1597104 `10:13:04.691` 与 `10:13:20.691` 两条逐字相同的「第 1 次」轻推（16s 间隔，同期 error.log 0 条） |
| **(c) 两个投递者各投一次** | 例：pi-auto 2.0 进程内 wake（`pi-auto/src/kit/wake.ts:130-141` `pi.sendUserMessage`）+ 外部 `mailbox-send`/hub 投同一段文本 | 两条通道都在写同一个「用户消息」：`index.ts:172` `pi.sendUserMessage(...)` vs `pi-auto/extensions/pi-auto.ts:42` | `delivered.log` 里**只有一条**，但会话 jsonl 里两条 ⇒ 差额即外部通道。**真数据命中 1 次**：pid 1597104 会话里「第 1 次」出现 3 次（10:13:04.693 / 10:13:20.692 / **10:13:34.757**），`delivered.log` 只有前两条 |
| **(d) 同一文本既当用户消息又以 steer/followUp 再注入** | 需要两次 `sendUserMessage` | 宿主 `_queueSteer()`（`dist/core/agent-session.js:1918-1930`）**按文本 push，无去重**，同文本入队两次就是两条 user 消息；mailbox 的 `deliverAs` 只决定队列种类（`delivery.ts:74-81`） | 会话 jsonl 里两条 user 消息紧邻/同轮，中间没有 assistant；`ts` 相差一个轮询量级（4s 的整数倍）。E5 复现了「同文本两次注入」的形状 |
| **(e) 换会话/reload 后旧 handler 与新 handler 同时轮询** | — | `index.ts:217` `state.timer ??=`（不重建）+ `index.ts:101-119` `teardown()` 清 interval；reload 会**先**向旧 runner 发 `session_shutdown`（`dist/core/agent-session.js:3147`）⇒ 老 timer 被清 | **已排除**：即便两个 drainer 真同时跑，认领是 `renameSync`（`delivery.ts:236`），只有一个能改名成功。实测 E3：两个 drainer 扫 200 条 → 200 次投递、**0 重复**；E4：两实例同一 tick → 1 次 |

---

## 2. 投递临界区逐点核对

1. **先删还是先投**：先投、后删（`delivery.ts:341` `commitDelivered()`）。崩溃窗口 = `sendUserMessage` 返回到 `fs.rmSync` 之间（微秒级），但这个窗口不丢件而是**变成 10 分钟后的重投**（`gc.ts:88-99`）——即「宁可重投不可丢」的取向，代价就是**重投没有幂等键兜底**。
2. **有没有幂等键**：**没有**。`contract.md` §2 的字段表里没有消息 id；`writeMessage()`（`contract.mjs:99-119`）只写 `text/from/ts/deliverAs?/expiresAt?/attachments?`。读方唯一能用来去重的是 `dedupeKey`，而它是 `from==="pi-auto"` 专用（`contract.md` §2.3），现役写方（`pi-hub` / `mailbox-send` / 微信）**一条都不带**，pacote 也从未生成。
3. **去重的作用域**：只在**单次 `drainInbox()` 的一批**里（`items[]` 是本轮认领到的文件，`delivery.ts:238-280` → `planDelivery()`）。跨轮询 = 跨批 = 失效 → E5 实测：同一 `dedupeKey` 分两次落盘，投 2 次。`mergeBatch()` 没有任何持久状态（`pi-plugin-kit/index.mjs:257-319`）。
4. **多个 pid / 两个实例轮询同一目录有没有锁**：**没有锁，也不需要锁**——互斥点是 `renameSync(x.json → x.json.delivering)`（`delivery.ts:236`），内核保证只有一个成功；输家 `readFileSync` 撞 ENOENT ⇒ 落到 `.bad` 分支（`:225-232`）但 rename 也失败 ⇒ `continue`，只留下一条 `where:"parse"` 噪声日志。实测 E3 = 0 重复。
5. **`session_shutdown`/reload/newSession 之后旧轮询是否真停了**：`teardown()` 同步 `clearInterval` 并删 presence（`index.ts:101-119`）；`session_start` 再 `??=` 重建。reload 由宿主 `reload()` 先发 `session_shutdown`（`agent-session.js:3147`），`/new`、`fork` 走 `teardownCurrent()` 同样先发（`agent-session-runtime.js:126`）。**没有代际号**（`state` 里没有 generation/epoch 字段），但当前流程下不会出现「旧 timer 与新 timer 并存」。
6. **能让 `sendUserMessage` 被调两次的完整路径清单**：
   - P1 `delivery.ts:343-350`：`send` 同步抛错 ⇒ 放回 ⇒ 下一 tick 再投。**真实宿主下不发生**：`sendUserMessage` 是 async 且扩展面包装器 `return` 了 `undefined`（`agent-session.js:2910-2917`），同步抛不出来。→ E1 复现需假宿主。
   - P2 `delivery.ts:333-337`：`send` 返回 promise 且 reject ⇒ 放回 ⇒ 重投。**当前宿主走不到**（返回 `undefined`，`isThenable` 恒假）→ 潜伏雷：宿主哪天把 `sendUserMessage` 改成返回 promise（`delivery.ts:172-178` 的注释正是为那一天写的），只要「注入已入队、随后 reject」就必然重复。
   - P3 `gc.ts:88-99` + `delivery.ts:204`：认领后进程死/超 10 分钟 ⇒ 放回 ⇒ 重投。**这是唯一能命中现役代码的 (a) 路径**（E2 复现），且窗口由「是否真的删成功」决定，重投间隔恒 ≥10 分钟。
   - P4 发送方写两份文件（`contract.mjs:106` 每次新名）⇒ 两次互不相干的投递（E7）。
   - P5 第二个投递者（pi-auto 2.0 进程内 wake / hub attached / 外部脚本）对同一段文本各注入一次。
   - P6 同一批里 `merged` 与 `singles` 会不会重复？不会：`mergeBatch()` 的 `survivors`/`mergedItems` 保证被合并的条目从 `singles` 剔除（`pi-plugin-kit/index.mjs:298-317`），`planDelivery()` 的 `dropped` 只并入 attachments（`delivery.ts:137-152`）。**读代码 + E6 双重确认，这条排除。**

---

## 3. 实测读数（命令 + 输出）

### 3.1 投递日志：近 7 天来源与重复形状

```bash
python3 - <<'EOF'   # 全量解析 delivered.log，按 (pid, text) 分组找 <=10min 的相邻重复
... 见 /tmp/mb-lane/repro.mjs 同目录脚本；统计口径：delivered.log 的 text 字段（只有前 200 字符）
EOF
```
输出（节选）：
```
delivered rows: 289  first 2026-11-25T03:59:11.505Z  last 2026-12-09T11:15:11.101Z
pid+text duplicate groups: 23
NEAR-DUP pid=1597104 gap=16s from=pi-auto chars=101 | '【pi-auto 轻推】上一轮被中断（第 1 次）…'
NEAR-DUP pid=1575671 gap=544s from=pi-auto chars=528 | '【pi-auto 后台命令结束】…'
NEAR-DUP pid=13455  gap=60/164/260/352/384/444s from=pi-auto chars≈1290 | '【pi-auto 后台命令结束】…'
near-dup pairs(<=10min, same pid+text): 11
```
> ⚠️ 口径提醒：`delivered.log` 只存 `text.slice(0,200)`（`delivery.ts:303`），所以「同文本」只能按前 200 字符判；`chars` 不同的那几条（1290/1292/1320）其实是不同的 bg-done 正文。逐字级证据只能看会话 jsonl（见 3.2）。

### 3.2 真证据面：会话 jsonl 里的逐字重复（2096 个近 7 天文件）

```bash
timeout -k 10 600 python3 /tmp/mb-dup-scan.py     # 全量脚本，扫 ~/.pi/agent/sessions 下 mtime<7d 的 *.jsonl
```
输出：
```
session files (mtime<7d): 2096   files scanned: 2096
dup user-message pairs (identical text, gap<=180s): 5
  2026-12-04T09-05-13…jsonl 10:04:39 -> 10:04:45 gap=7s   len=56  '/home/xuqianhui/.pi/agent/session-locks——这个插件和刚刚子代理那个重复吗'
  2026-12-05T10-03-00…jsonl 10:13:04 -> 10:13:20 gap=16s  len=101 '【pi-auto 轻推】上一轮被中断（第 1 次）…'
  2026-12-05T10-03-00…jsonl 10:13:20 -> 10:13:34 gap=14s  len=101 '【pi-auto 轻推】上一轮被中断（第 1 次）…'
  2026-12-07T07-08-12…jsonl 08:08:07 -> 08:09:02 gap=55s  len=108 '【pi-auto 轻推】上一轮因上游/工具错误结束（第 1 次）…'
  2026-12-07T10-01-08…jsonl 12:11:43 -> 12:13:24 gap=101s len=68  'only 1 attempt指的是每一个草稿项不能重复…'
```
三条关键推论（都是**数据推出来的**，不是猜）：
- **5 对里 1 对与信箱无关**：`2026-12-07T10-01-08…` 那对人工中文，在 `delivered.log` 里 grep `only 1 attempt` = **0 条**（`grep -c "only 1 attempt" delivered.log` → `0`），该时段 `delivered.log` 无任何行 ⇒ 用户/客户端重复提交，不是 mailbox。
- **4 对 pi-auto 的间隔都是 14–101 秒**，远小于 requeue 的 10 分钟阈值，而 `error.log` 同期 0 条 ⇒ 形态 (b)「两份文件各投一次」，不是 (a)。
- **第 3 条「第 1 次」(10:13:34.757) 不在 `delivered.log`**（同 pid 只有 10:13:04.691 与 10:13:20.691 两条）⇒ 形态 (c)「两个投递者」。

```bash
# 该 pid 的全部投递行（与上面对照）
2026-12-05T10:13:04.691Z pi-auto items=1 chars=101 '…（第 1 次）…'
2026-12-05T10:13:20.691Z pi-auto items=1 chars=101 '…（第 1 次）…'
2026-12-05T10:13:24.691Z pi-auto items=1 chars=101 '…（第 2 次）…'
… 10:13:36.691Z ×2 条（同一毫秒两条 deliveries：同一次 drain 投了两条 singles）
```
注意 `10:13:36.691` 两条同毫秒 ⇒ 同一次 `drainInbox()` 里两条 `singles`（`items:1` 各一），说明「一批里同一来源的多条非 dedupeKey 件不会合并」——与代码一致（`pi-plugin-kit:298-317`，`dedupeKey` 为空就不去重）。

### 3.3 失败/放回形状（近 7 天）

```bash
python3 -c "...统计 error.log where 字段..."
error.log 7d rows: 281  unparsable: 0
where: [('contract-selfcheck', 281)]
dropped 7d: 68  [('stale-after-session-replacement', 68)]
delivered items>1: 0        # 从来没有发生过「同批合并成一条」的投递
requeued.log: (文件不存在)
```
⇒ 现实里**一次 requeue、一次 `.bad`、一次 send 失败都没有**。所有「放回」相关路径目前只是代码里存在。

### 3.4 presence：同 cwd 两个 pid 同时活是否存在

```bash
python3 -c "...解 presence.log，找同 pid 同秒 / 同 cwd 多 pid..."
presence rows 7d: 4568   same pid+second duplicates: 54   unparsable lines: 1
```
抽查 `pid 1433363`（同 cwd `pi-session-lock-ask-mA0RYO`，`mode:"rpc"`）：

```
11:07:11.191Z presence.log cwd=…/pi-session-lock-ask-mA0RYO mode=rpc
11:07:11.763Z teardown.log reason=shutdown
11:07:11.814Z presence.log cwd=…/pi-session-lock-ask-mA0RYO mode=rpc   ← 同进程第二次 session_start
11:07:20.010Z teardown.log reason=shutdown
```
⇒ 同秒两条 presence 是「一个短命 rpc 助手进程里两次 session_start」，不是两个活会话抢同一 cwd。**没有观察到「同 cwd 两个 pid 同时活着并且都在 drain 同一个 inbox」**（inbox 按 pid 分箱，本来也不会共享）。

---

## 4. 复现实验（`/tmp/mb-lane/repro.mjs`，只写 /tmp）

脚本直接 import 仓内 `src/delivery.ts` / `src/gc.ts`，用 `PI_MAILBOX_DIR` 指到临时目录，逐步构造六种时序：

```bash
cd /home/xuqianhui/pi-plugins/pi-mailbox && timeout -k 10 120 node /tmp/mb-lane/repro.mjs
```
输出：
```
DUP E1 注入后报错→requeue→重投: sends=2 expect=1        ← 同一文本被注入两次
      → "同一段内容"  ×2
LOSS E2 认领后崩溃→gc 放回→第二次投递: sends=1 expect=2   ← 本进程只投 1 次；另一次发生在上一个（已崩）进程 ⇒ 合计 2 次
      requeued.log: {"file":"200-hub.json.delivering","claimedPid":…,"ageMs":660000,"staleMs":600000}
OK  E3 两个 drainer 轮询同一 inbox(200 条): sends=200 expect=200 dupGroups=0     ← 未能复现重复
OK  E4 双实例同一 tick（串行）: sends=1 expect=1                                  ← 未能复现重复
OK  E5 同 dedupeKey 跨轮询（不同批）: sends=2 expect=2   ← 同一文本投两遍
OK  E6 同 dedupeKey 同一批（对照）: sends=1 expect=1     ← 批内去重生效
OK  E7 两份同文本文件（发送方双写）: sends=2 expect=2    ← 同一文本投两遍
```
诚实结论：
- **能复现「两遍」**：E1（注入后抛错 ⇒ requeue ⇒ 再注入；同一文件 2 次）、E2（崩溃窗口 ⇒ 10 分钟后放回，跨进程合计 2 次）、E5（同 `dedupeKey` 跨轮询 2 次）、E7（两份文件 2 次）。
- **复现不了**：E3（两个 drainer 同 inbox，200 条 0 重复）、E4（两实例同 tick 1 次）。认领用的 `renameSync` 确实是硬互斥。**没有找到任何「两个 drainer 争抢导致重复」的证据，请不要按这个方向改。**

---

## 5. 成因表（按可信度排序）

| id | 可信度 | 触发条件 | 代码证据 | 日志可观测特征 | 最小修法（+代价） |
|---|---|---|---|---|---|
| **C1 发送方双写/重试 ⇒ 两份文件** | **高**（真数据命中，E7 复现；读方无内容级去重是明写的设计） | ① hub attached 的 `POST /prompt` 被客户端重试/双击；② agent 的 `mailbox-send` 调用超时后重跑（写盘成功但调用方以为失败）；③ 脚本 for 循环重投 | `contract.mjs:99-119`（每次新文件名，无 id）；`delivery.ts:364-369`（非 pi-auto 一律单发，无内容去重）；`attached-session.mjs:480`（`#forward` 无幂等键）；`bin/mailbox-send:main()`（`--all` 默认开，无 `--id`、无 receipt 去重） | 两条 `delivered.log`，`from` 相同、`items:1`、**间隔 < 10 分钟**、`error.log` 干净、`requeued.log` 无行 | 契约加可选 `id`（uuid）+ 读方保留「最近 N 个已投 id」（`logs/delivered-ids.json`，滚动 1000 条 / 24h）；`mailbox-send --id` / hub 用 `prompt_id` 透传。代价：新增一个状态文件 + 契约兼容变更（`contractVersion` 不变），约 40 行；顺带解决 (a) 的重复 |
| **C2 去重只在「单批扫描」、且只认 pi-auto 的 `dedupeKey`** | **高**（E5 复现 + delivered.log 实锤 16s 双投） | 同一逻辑消息在两次 4s 轮询之间落地（写方连写两条、重试、或两个触发器各写一条同 `dedupeKey` 件） | `delivery.ts:113-135`（`items` 只有本轮认领的）；`pi-plugin-kit/index.mjs:279-299`（`newest` 是局部 Map，零持久状态）；`contract.md` §2.3 明写只对 `from:"pi-auto"` | 同文本 2 条 `items:1`，**间隔 ≈ 4s 的整数倍且 <10min**；`dropped.log` 里**没有** `dedupe:<key>` 行 | 把 `dedupeKey → 最后投递时刻` 落盘（同 C1 的状态文件，10 分钟 TTL）；或者退一步：读方对 `(from, dedupeKey, text)` 在 60s 内只投一次。代价：同 C1（可合并实现），另需一条 `logs/dropped.log` 新 reason |
| **C3 两个投递者投同一段文本**（pi-auto 进程内 wake + 外部 mailbox / 手工重发） | **中**（真数据命中 1 次：第 3 条「第 1 次」不在 delivered.log） | 同一件事既有 in-process 唤醒又有外部 `mailbox-send`/hub 投递；或人在 steer 已入队但界面没反馈时又敲一遍 | `pi-auto/extensions/pi-auto.ts:42`（进程内 `sendUserMessage`）；`wake.ts:130-141`（`dedupeKey` 只在 50ms 合并窗口 + 待投队列内有效，flush 后 key 消失）；`index.ts:172`（信箱侧同口径注入） | 会话 jsonl 有 2 条、`delivered.log` 只有 1 条（**差额 = 另一条通道**）；两条 `delivered.log` 的 `from` 不同则是两个信箱写方 | 无法在 mailbox 内部修（跨进程无共享内存）。可做：`delivered.log` 加 `file` 字段+`from` 前缀约定；pi-auto 的 wake 加「同 `dedupeKey` 冷却窗口（≥60s）」。代价：日志字段变更（兼容），pi-auto 一处状态机改动 |
| **C4 认领后崩溃/超时 ⇒ 10 分钟放回 ⇒ 重投** | **中低（真数据 0 次，E2 可构造）** | 投递进程在「注入成功、rmSync 之前」被杀（OOM/`kill -9`/断电）；或会话卡在压缩里 >10 分钟 | `gc.ts:18`（`DELIVERING_STALE_MS`）+ `gc.ts:88-99`（**只按 mtime，不看认领者是否存活**）；`delivery.ts:204`（每轮 drain 顶部先跑 gc） | `logs/requeued.log` 一行（`file/claimedPid/ageMs/staleMs`）+ `delivered.log` 同文本两条，**间隔 ≥10 分钟** | `.delivering` 文件名带上认领 pid（`x.json.<pid>.delivering`），gc **只在认领 pid 已死**时放回；活着的慢投递不再被判超时。代价：文件名格式变更（要同时认两种后缀，约 20 行 + 测试） |
| **C5 注入后报错 ⇒ requeue ⇒ 重投**（同步抛 / promise reject） | **低（潜在雷，E1 复现；现役宿主走不到）** | `sendUserMessage` 同步抛（现役宿主不会：它 async + 包装器 `return undefined`）；或宿主改成返回 promise 且 **入队后** rejec（"compaction in progress" 是在入队前抛的，所以目前安全） | `delivery.ts:343-350`、`:321-338`；宿主 `agent-session.js:2910-2917`（`return` 丢失 promise）+ `:2051-2077` `sendUserMessage` 是 `async`；`_queueSteer` `:1918` 先入队再 return | `error.log` 有 `where:"sendUserMessage"` / `"sendUserMessage-async"`，同一文本两条 `delivered.log`，间隔 = 一个轮询周期 | 「放回」前先判「这一跳是否可能已经成功」：同步路径不可能成功 ⇒ 现在的行为对；promise 路径要区分「入队前失败」与「入队后失败」——宿主需要给出稳定错误码/ack，或读方改用 `hasPendingMessages()` 之类的可观测 ack。代价：依赖宿主 API（跨仓），短期只能加日志 |
| **C6 两个 drainer / 两实例抢同一 inbox** | **已排除**（E3/E4 均 0 重复） | — | `delivery.ts:236` 原子 `renameSync` 是唯一互斥点；`index.ts:217` `state.timer ??=` + `:243` `session_shutdown → teardown()`；reload 先发 shutdown（`agent-session.js:3147`） | 若真发生：`error.log` 出现 `where:"parse"`（ENOENT 噪声）+ 双份 `presence.log` 同秒 | 不需要修。若要更硬的保证：`inbox/<pid>/.drain.lock`（`O_EXCL`）——但**收益接近 0**，不建议加 |
| **C7 `merged` 与 `singles` 重复投** | **已排除** | — | `pi-plugin-kit/index.mjs:298-317`（`mergedItems` 从 `singles` 剔除）+ E6 | — | 不需修 |

---

## 6. 观测缺口（改代码前先补这三个，否则下次还是查不清）

1. **`delivered.log` 没有 `file` 字段**（`delivery.ts:300-310` 只记 `from/deliverAs/chars/items/attachments/text.slice(0,200)`）⇒ 事后**无法区分 (a) 同一文件重投 与 (b) 两份不同文件**。补 `file`（+ `claimedPid`）就能一眼分开。
2. **`teardown.log` 的 reason 恒为 `"shutdown"`**（`index.ts:243` 丢掉了 `event.reason`）⇒ 4490 行日志里分不出 reload / quit / new / fork。改成 `teardown(event.reason ?? "shutdown")` 一行即可。
3. **`text` 截断 200 字符** ⇒ 用它做「同文本」统计会产生假重复（本次 23 组里有 6 组是 `chars` 不同的 bg-done 前缀巧合）。要么记 `sha256(text)[:12]`，要么别用这个字段做去重统计。

---

## 7. 未能验证的假设（诚实单列）

1. **「hub attached 的 HTTP 客户端会重试」**：读不到浏览器侧代码，`pi-hub` 服务端 `#forward`（`attached-session.mjs:465-492`）本身**只写一次**信箱、无重试、无幂等键。客户端是否重放 `POST /v1/sessions/:id/prompt` **未验证**（没有 hub 的访问日志样本）。C1 里「hub 重试」这一支属于**推断**。
2. **`mailbox-send` 被 agent 重复调用的频率**：`mailbox-send` 不写日志（只 print 到 stdout），`delivered.log` 也无文件名，因此**无法统计**「同一文本写了两份文件」的真实发生率。C1 的高可信度来自「机制存在 + 唯一能解释 16s 双投的形状」，不是来自直接观测到两份文件。
3. **C3 的第 3 条「第 1 次」到底是谁投的**：只能证明「它不在 `delivered.log` 里」；是 pi-auto 旧版进程内路径、还是用户手动粘贴、还是另一个 mailbox 根（`PI_MAILBOX_DIR` 不同），**无法从现有日志判定**（`presence.log` 不记 `sessionId`，无法把 pid 与会话文件对齐）。
4. **10 分钟 requeue 在真实事故中的占比**：`requeued.log` 2026-12-09 才加，之前的历史放回**无痕**。若事故发生在 12-09 之前且间隔 ≥10min，理论上也可能是 (a) —— 我能排除的是**本次 4 对 pi-auto 重复**（间隔 14–101s），不能排除更早的历史。
5. **E1/E2 用的是假宿主**：真实宿主的 `sendUserMessage` 返回 `undefined`（`agent-session.js:2910`），所以 E1 那条同步抛路径在现役环境**不会**发生；E1 只能说明「一旦抛就重复」这一逻辑缺口。

---

## 8. 建议的修复顺序（都不改现有语义，按性价比）

1. **（先做，最便宜）** `delivered.log` 加 `file` + `claimedPid`；`teardown` 用 `event.reason`。→ 下次重复一出现就能 1 分钟定位形态，不用再走这一轮。
2. **契约加 `id` + 读方持久化「已投 id」**（24h / 1000 条环形）→ 一次性消灭 C1（双写）、C2（跨批重复）、C4（崩溃重投）三类的「投两遍」后果。幂等键在**读方**也做一次（不依赖写方都升级）。
3. **gc 只在认领 pid 已死时放回**（`.delivering` 文件名带 pid）→ 消灭「慢投递被判超时」这一类 C4。
4. `mailbox-send`：`--all` 时按 pid 去重（现在按 presence 文件名遍历、却信 `entry.pid`，两个名册文件写同一个 pid 时会写两份）、加 `--id`、把落盘路径 print 成 receipt 供调用方核账。

---

## 9. Sources（本地证据）

- 读方代码：`pi-mailbox/src/delivery.ts`（L204/236/241-250/253-268/287-350/364-381）、`pi-mailbox/src/gc.ts`（L18/88-99）、`pi-mailbox/index.ts`（L101-119/210-230/243）、`pi-mailbox/src/contract.mjs`（L99-119）、`pi-mailbox/bin/mailbox-send`（`main()`/`deliver()`）、`pi-plugin-kit/index.mjs`（L257-319）
- 宿主语义：`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js` L2051-2077（`sendUserMessage` = async → `prompt`）、L1718-1760（`prompt` 的 streaming/queue 分支）、L1918-1930（`_queueSteer` 无去重）、L2910-2917（扩展面包装器 `return undefined` ⇒ `isThenable` 恒假）、L3147（reload 前发 `session_shutdown`）
- 相邻面：`pi-auto/src/kit/wake.ts` L130-141、`pi-auto/extensions/pi-auto.ts:42`、`~/pi-hub-suite/pi-hub/src/attached-session.mjs` L79/465-492、`~/pi-hub-suite/pi-hub/src/session-owner.mjs` L249-278
- 日志：`~/.pi/agent/mailbox/logs/{delivered,error,dropped,teardown,presence}.log`（近 7 天）、`~/.pi/agent/mailbox/inbox/<pid>/`（8 个空目录）
- 会话真值：`~/.pi/agent/sessions/**/*.jsonl`（mtime < 7 天，2096 个）
- 复现脚本：`/tmp/mb-lane/repro.mjs`、统计脚本 `/tmp/mb-dup-scan.py`
