# keepalive-r2 跨仓夹具（plugin 侧 P-7 / hub 侧 H-5 同份样本）

性质：`DECISIONS-R2` Q10 的跨仓假件表驱动样本（**只读样本**，不是生产状态）。形状按 P-1/P-2/P-3 已实现格式
与 DECISIONS-R2 冻结形状落盘；plugin 侧由 `pi-auto-core/test/fixtures.test.mjs` 消费，hub 侧 H-5 复制**同份**
文件并用 `manifest.json` 的 `sha256` 对齐（不跨仓相对路径依赖）。

## 固定时钟与校验清单

- `manifest.json`：`fixedNow = "2026-12-20T12:00:00.000Z"`（所有案例按这一时刻判有效/过期/失效）；
  `mirrorForH5` 列出 H-5 必须逐字节同份的文件；`sha256` 为每个文件的 sha256（H-5 复制后逐项校验，不同份即红）。
- 目录镜像真实状态根：`waiting/<pid>.json`、`waiting/by-session/<sid>.json`、`pending/<sid>/<id>.json`；
  `outbox/` 与 `mailbox-send/` 是表/CLI 文本样本（不是盘上目录）。

## 样本清单

### waiting/by-session（P-1 双轨真源）

| 文件 | 类型 | 期望 |
|---|---|---|
| `sess-fixture-1.json` | 正 | 2 条有效条目：`mailbox/msg-1`（deadline=since+7d）、`taskboard/task-1`；`now=fixedNow` 均有效 |
| `sess-null-deadline-valid.json` | 正 | `deadline:null` 且 `since=11:50`（距 fixedNow 10min < 30min 宽限）⇒ 有效 |
| `sess-bad-json.json` | 坏 | 坏 JSON ⇒ `readWaitingBySessionEnvelope` 返回 null、读侧空 |
| `sess-bad-missing-source.json` | 坏 | 条目缺 `source` ⇒ `normalizeEntry` 丢弃（信封有效但 entries 空） |
| `sess-bad-missing-ref.json` | 坏 | 条目缺 `ref` ⇒ 丢弃 |
| `sess-bad-expired.json` | 坏 | `deadline=11:00` 已过 ⇒ 读时剪枝/`validExpectWake` 丢弃 |
| `sess-bad-session-mismatch.json` | 坏 | 文件名 sid 与 `sessionId` 不符 ⇒ 信封整份不认（null） |
| `sess-stale-null-deadline.json` | 坏（过期） | `deadline:null` 且 `since=11:20`（距 fixedNow 40min ≥ 30min）⇒ 失效 |

### waiting/<pid>.json（P-1 在线投影）

| 文件 | 类型 | 期望 |
|---|---|---|
| `424242.json` | 正（模板） | `sess-fixture-1` 在线投影：`taskboard/task-1` deadline `12:30`（比 by-session 的 `12:20` 晚 ⇒ 合并去重取它）；`pid=424242`、`procStart` 是**占位身份**（见下） |
| `424243.json` | 坏 | 坏 JSON ⇒ `readWaitingEnvelope` null |
| `424244.json` | 坏 | 文件 `424244.json` 内 `pid=999999` 与文件名不符（身份不匹配）⇒ null |

**在线投影身份绑定**：`waiting/<pid>.json` 的 `pid+procStart` 是机器本地身份（P-1 `holderMatches` 要求 pid 存活且
`procStart` 一致）。夹具保留固定模板（`424242` / `fixture-proc-start`）以保 hash 稳定；`fixtures.test.mjs` 消费时
把它**复制到临时 autoRoot** 并只替换 `pid`→当前测试进程、`procStart`→真实值（文件内容其余部分不变）。
hub H-5 不读盘、只按 contract 形状做表驱动，直接用同一份 JSON 即可。

### pending/<sid>/<id>.json（P-3 离线队列）

| 文件 | 类型 | 期望 |
|---|---|---|
| `sess-fixture-1/msg-1.json` | 正 | `{text,from,ts,id:"msg-1",deliverAs:"followUp",toSessionId:"sess-fixture-1"}`；与 `waiting/by-session/sess-fixture-1.json` 的 `mailbox/msg-1` 条目 `ref` 对得上 |
| `sess-fixture-1/msg-bad-json.json` | 坏 | 坏 JSON ⇒ drain 跳过、留待 7d GC |
| `sess-fixture-1/msg-dup.json` + `msg-dup-copy.json` | 重复 | 两个文件同一 `id:"msg-dup"`；正常写方同 id 只留单文件，样件模拟遗留/拷贝重复 ⇒ drain 按 `id+sessionId` 去重只投一次 |

### outbox 行样本（P-2 `notify_outbox` 表行）

| 文件 | 类型 | 期望 |
|---|---|---|
| `outbox/row.json` | 正 | session 目标行：`target_kind:"session"`、`message_id:"taskboard:task-1:1:done:v2"`、`attempts:1`、`next_retry_at=created_at+15s`、`deadline=created_at+30min`、`last_error` 为一次失败原因 |
| `outbox/row-sealed.json` | 正（封存） | 排队成功后的封存行：`next_retry_at="9999-12-31T23:59:59.999Z"`（`NOTIFY_OUTBOX_SEALED_AT`）、`last_error="sealed:deferred"` |

### mailbox-send stdout 文本样本（P-2 `parseQueuedReceipt` 输入）

| 文件 | 类型 | 期望 |
|---|---|---|
| `mailbox-send/queued.stdout.txt` | 正 | `queued id=msg-1 session=sess-fixture-1 file=.../pending/sess-fixture-1/msg-1.json` ⇒ 解析 `{queued:true, offline:true, queuedId:"msg-1", queuedSessionId:"sess-fixture-1", queuedFile}` |
| `mailbox-send/online.stdout.txt` | 负 | 普通在线投递回执（无 `queued` 行）⇒ 解析 null |

## 供 hub H-5 同份 hash 对齐

`manifest.json#mirrorForH5` 列出的**全部 19 个样本文件**都是 H-5 的镜像集：H-5 把整棵 `evidence/fixtures/keepalive-r2/`
中除 `README.md` / `manifest.json` 外的文件按同样相对路径复制到 `pi-hub-server/test/fixtures/keepalive-r2/`，
再按 `manifest.json.sha256` 逐文件比对 sha256（一致才同份；本仓 `fixtures.test.mjs` 也做同一校验）。

尤其注意跨表联动的一致性（两侧都要能对上）：

1. `waiting/by-session/sess-fixture-1.json` 的 `mailbox/msg-1` ↔ `pending/sess-fixture-1/msg-1.json` 的 `id` ↔
   `mailbox-send/queued.stdout.txt` 的 `id=`/`session=`/`file=`；
2. `outbox/row.json` 的 `message_id`/`deadline`/`target_value` ↔ waiting 的 `taskboard` 条目与 session id；
3. `outbox/row-sealed.json` 的 `next_retry_at` 哨兵值 = `NOTIFY_OUTBOX_SEALED_AT`。

变更任一内容必须重算 `manifest.json`（`sha256` + `mirrorForH5`）并同步 H-5，否则双方 hash 对拍红。
