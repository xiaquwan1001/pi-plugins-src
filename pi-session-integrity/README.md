# pi-session-integrity

**会话历史完整性保护**：给每个会话留一份只增不减的影子副本，崩溃/截断/清零之后都能重建；
**不持锁、不弹窗、不拦任何输入**。

```bash
pi install npm:pi-session-integrity    # npm latest = 0.2.0；本机是从 ~/.pi/agent/settings.json 的 packages 加载
```

## 为什么是「完整性」而不是「锁」

2026-12-07 对 `/home/xuqianhui/.pi/agent/sessions` 全库实测（5419 个会话 / 2.94 GB）：

| 现象 | 数量 | 说明 |
|---|---|---|
| 含 NUL 空洞的会话文件 | **89** | 95 行不可解析 / 119,665 字节，60 个是**尾部被清零 = 最后一条消息已丢** |
| pi 对这些行的处理 | — | **静默跳过**（`session-manager.js:328 loadEntriesFromFile` → `parseSessionEntryLine` 返回 null），无告警、无修复 |
| 追加方式 | — | `appendFileSync`（`session-manager.js:842`）：非原子、无 fsync ⇒ 崩溃留半行；下一次追加把半行和新 JSON 粘成一行垃圾 |

这些损失**没有一条**是「两个进程抢同一份文件」造成的，单写者锁在语义上就管不到。
所以本包只做一件事：**让历史在任何单点损坏之后都还能重建出来**。

> 旧包 `pi-session-lock` / `pi-session-follow`（单写者锁 + 冲突弹窗 + fork/只读跟随/让锁，约 2200 行）
> 于 2026-12-07 整体退役。它们防的是低频、可事后识别的双写；代价是默认会拦住人的输入。
> 现在双写退化成「树多一根分支」（`/tree` 可见，且影子把两边的写入都留住了），不再阻塞使用。

## 行为

| 时机 | 动作 |
|---|---|
| `session_start` | 完整度扫描（NUL / 坏行 / 尾半行）→ 必要时修尾 → 影子追平；有损坏才给**一条**提示 |
| 修尾判定 | 半行 **且** mtime 已过 5 s 才动（`PI_SESSION_INTEGRITY_FRESH_MS`）：mtime 很新说明有活进程正在写，绝不吃别人正在写的行 |
| `agent_settled` | 增量追平（轮次边界，一条消息写完就进影子） |
| 每 30 s | 增量追平（`PI_SESSION_GUARD_SYNC_MS`，0 = 关闭定时） |
| `session_before_switch` | 切到别处之前顺手把**目标**会话算干净：修不完整尾行、抢救崩溃粘连行（不 cancel 切换） |
| `session_before_compact` | 压缩前先落一次 |
| `session_shutdown` | 退出前最后追平 |

**只会改动原始会话文件的两种操作**，都先落证：

1. 尾行不完整时，把孤儿字节原样存成证据，再把文件截到最后一个 `\n`
   （阻止「半行 + 新 JSON 粘连」，不是删历史）；
2. 切到某个会话之前（`session_before_switch`，那是目标文件还没被 pi 打开、可以安全重写的唯一窗口），
   抢救「崩溃半行粘连」的行（`salvage` 同样的逻辑，先整份备份）。

## 落盘布局

```
<agentDir>/session-history/<sha256(realpath(session))[:32]>/
  meta.json                            {v, sessionFile, dev, ino, size, updatedAt}
  shadow.jsonl                         影子副本（只追加完整行）
  snapshots/<iso>-truncated.jsonl.gz   原始文件缩水/换 inode 之前的旧影子（完整历史）
  snapshots/<iso>-tail-orphan.bin      修尾时摘下来的孤儿字节
  snapshots/<iso>-pre-salvage.jsonl.gz 抢救粘连行前的整份备份
  snapshots/<iso>-salvage-orphans.bin  抢救时丢弃的半行前缀（原样留证）
```

不变量：

1. **影子只增不减**——唯一例外是「原始文件缩水/换 inode」，而那时必先归档成快照。
2. **先落证再动原始文件**：原始文件只被截掉不完整的尾行。
3. **恢复默认写新文件**；`--in-place` 必须先整份备份。
4. 增量只追加**完整行**：轮次中间读到的半行不写进影子，等行完整后补上，影子永远不含半行。

## 命令

```text
/session-integrity             当前会话的保护状态（影子/快照/上次同步）
/session-integrity-check       立即自检：尾行修复 + 追平 + 坏行统计
/session-integrity-restore     从影子/快照重建当前会话（默认写新文件，打印 `pi --session` 用法）
/session-integrity-audit       离线扫全库，列损坏/可恢复清单（只读；正在写的文件单独算 writing）
/session-integrity-prune       盘点影子库（只读）：孤儿影子、占用大小
```

`/session-guard*` 是改名前的别名，仍然可用（四个命令同名同行为）。

CLI（不需要 pi 在跑）：

```bash
pi-session-integrity status [session]
pi-session-integrity audit [--json] [--root <sessions>]     # 退出码 2 = 发现损坏
pi-session-integrity inspect <session>
pi-session-integrity sync <session>
pi-session-integrity baseline [--root <dir>] [--quiet]   # 给整个会话库建基线（只读原文件、只写影子）
pi-session-integrity repair <session>                       # 先落证，再截掉不完整尾行
pi-session-integrity salvage <session> [--write]            # 抢救「崩溃半行粘连」，默认 dry-run
pi-session-integrity restore <session> [--out <path>] [--in-place]
pi-session-integrity prune [--delete-orphan-days 30] [--root <dir>]   # 盘点/清理孤儿影子（默认 dry-run）
# 公共参数：--agent-dir <dir>（默认 $PI_CODING_AGENT_DIR 或 ~/.pi/agent）
```

### 半行粘连抢救（`salvage`）

崩溃留下的半行会被 pi 的下一次追加粘成一行：

```
{"type":"message","id":"half","mess{"type":"thinking_level_change","id":"t1",...}
```

半行本身永远补不回来，但**被粘在它后面的那条完整条目是可救的**：`salvage` 把它切出来写成独立一行，
半行前缀存进 `*-salvage-orphans.bin`，其余行逐字不动（NUL 行、看不出来的垃圾行一律不碰）。
`restore` 也会在重建时自动做同样的抢救。

## 存量会话：`baseline` 一次性铺开

本包只在会话被打开时保护它。要把**已经在库里的历史**也纳入影子覆盖，跑一次：

```bash
pi-session-integrity baseline        # 本机实测：4533 个会话 / 2.3 GB / 4.3 s，影子合计 2,390,871,861 B
```

只读原文件、只写 `<agentDir>/session-history/`；同一命令重复跑是幂等的（第二次 `appendedBytes = 0`）。

## 影子库占用与 `prune`

影子是原文件的完整镜像（本机 4533 个会话 ≈ 2.3 GB）。原始会话被删除后，影子仍留着那份历史 ——
它是**最后一份拷贝**，所以默认只报告、不删：

```bash
pi-session-integrity prune                              # 只报告（孤儿几个、占多少）
pi-session-integrity prune --delete-orphan-days 30      # 显式删「原会话已消失且 30 天没更新」的
```

## 冻结面（外部消费者契约，`CORE_API_VERSION = 1`）

`core.mjs` 是纯函数库，pi 扩展、CLI 与外部脚本共用一份实现：

| 导出 | 契约 |
|---|---|
| `CORE_API_VERSION` | 当前 **1**；删/改名/改语义必须 +1 |
| `sync(sessionFile, opts)` | `{state: "missing"\|"baseline"\|"rebased"\|"truncated"\|"ok", dir, shadow, appended?, bytes?, archived?}` |
| `inspect(sessionFile, opts)` | `{missing, size, lines, badLines, salvageable, nulLines, tailPartial, tailBytes, truncatedScan}` |
| `repairTail(sessionFile, opts)` | 先把孤儿字节落证，再截到最后一个 `\n`；完整文件返回 `{repaired:false}` |
| `salvageLine(text)` / `salvageFile(file, opts)` | 从粘连行里救出后置条目；`salvageFile` 默认 dry-run |
| `restore(sessionFile, opts)` | `{out, entries, salvaged, dropped, duplicates, danglingParents, sources}` |
| `syncAll(opts)` | `{scanned, baselined, appended, appendedBytes, failed, skipped, bytes, rows}`（只读原文件） |
| `auditSessions(opts)` | `{scanned, damaged, writing, restorable, rows}`（只读；`writing` = 活进程正在写，不算损坏） |
| `shadowDir/shadowPath/historyRoot/sessionKey` | 路径口径（与扩展、CLI 一致） |

## 测试

```bash
npm test          # node --test：22 项（影子基线/增量/半行/缩水归档/换 inode/修尾/NUL/粘连抢救/恢复/审计 + 真 pi e2e）
npm run validate  # test + import check + typecheck
```

真 pi e2e 会造一个「半行结尾」的会话，`pi --mode rpc -ne -e <本扩展>` 起一次，断言影子建立、
损坏有告警、`restore` 能重建；没装 pi 的机器诚实 SKIP。

## 边界（诚实说明）

- 影子与原始文件**同一块盘**：能扛进程被杀、部分写、块清零、误改/误截、压缩或迁移重写；
  **扛不住整盘/家目录丢失**（`rm -rf ~/.pi`、磁盘故障）。那类风险要靠外部备份。
- 已被 NUL 清零的字节**不可逆**（信息物理消失）；能救的是「同一行里被粘连的完整条目」。
- 不读 pi 内部状态、不调用未公开 API（只 `stat`/读/追加/截断会话文件 + 公开扩展钩子）。
- 不做「实时镜像到远端」：同步点是轮次边界 + 30 s + 关停，最多丢最后一轮正在写的内容（且如果进程
  还活着下一次同步就会补上）。

## 安装

```bash
# 本机（settings.json 的 packages 里已有这一行）
#   "../../pi-plugins/pi-session-integrity"
ln -s ~/pi-plugins/pi-session-integrity/bin/pi-session-integrity.mjs ~/.pi/agent/bin/pi-session-integrity   # 可选 CLI 入口
```

环境变量：

| 变量 | 默认 | 作用 |
|---|---|---|
| `PI_SESSION_GUARD` | 开 | `off` 全关 |
| `PI_SESSION_GUARD_SYNC_MS` | `30000` | 定时追平间隔；`0` = 只在轮次边界同步 |
| `PI_SESSION_GUARD_SCAN_MB` | `32` | 启动时完整度扫描上限（大文件只扫前段） |

| `PI_SESSION_GUARD_SNAPSHOT_KEEP` | `20` | 每把影子保留的快照个数 |
| `PI_SESSION_GUARD_DEBUG=1` | — | 事件流水（`PI_SESSION_GUARD_DEBUG_LOG`，默认 `/tmp/pi-session-integrity-debug.log`） |
