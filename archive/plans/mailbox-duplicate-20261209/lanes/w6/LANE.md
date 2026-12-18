# W6 落修：幂等键 + 观测 + gc 不误杀慢投递（REPORT §8 建议 1–3）

来源：`.pi/plans/mailbox-duplicate-20261209/lanes/inv/REPORT.md` §1 / §2 / §8 / §9。
只改 `pi-mailbox`（未碰 `pi-auto` / `pi-hub` / `scripts/`），未 commit、未 bump 版本。

## 0. 结论数字

| 项 | 读数 |
|---|---|
| `timeout -k 10 420 npm test -w pi-mailbox` | **77 tests / 77 pass / 0 fail / 0 skip**（基线 69 ⇒ **+8 新用例**） |
| `node pi-mailbox/bin/contract-check.mjs` | `SUMMARY pass=27 fail=0` |
| `npm run typecheck` | rc=0 |
| `node scripts/prepublish-scan.mjs` | `block=0 advisory=60`（首次跑曾 block=1：CHANGELOG 里写了内部计划目录路径，已删） |
| `registry.tsv` 该行 | `用例 69` → `用例 77`（只动这一个数字） |

## 1. 做了什么（按建议顺序，都不改现有语义）

### 1.1 观测（REPORT §6 的三个缺口）

- `logs/delivered.log` 每行加三个字段（`src/delivery.ts` `commitDelivered()`）：
  - `file`：本条投递消费的 inbox 文件名；`items:1` 是字符串，合并批是**文件名数组**（「同一文件被重投」vs「两份文件各投一次」只能靠它分）。
  - `claimedPid`：认领这一件的 pid，取自 `.delivering` 文件名的 pid 段（合并批记第一条）。
  - `sha12`：`sha256(text)` 前 12 位。`text` 只存 200 字符，判等只能靠指纹。
- `index.ts`：`pi.on("session_shutdown", (event) => teardown(event?.reason ?? "shutdown"))` —— 不再恒写 `"shutdown"`。
- 证据文件名归一：`.expired` / `.stale` / `.dropped` 现在都基于原文件名（`x.json.expired`），不会出现
  `x.json.<pid>.delivering.expired` 这种两段后缀。

### 1.2 幂等键（写方可选、读方自己兜底）

- `src/contract.mjs` `writeMessage()`：新增 `export const MESSAGE_ID_MAX = 128`，接可选 `id`；空白/超 128/非字符串
  **当没写**（丢去重能力，不丢消息）；缺省**不生成** ⇒ 老写方零回归。`contractVersion` 仍为 1。
- `src/contract.d.mts`：`OutboxMessage.id?: string | null` + `MESSAGE_ID_MAX` 声明。
- `src/delivery.ts` 读方台账 = `<mailboxRoot>/state/delivered-ids.json`（`atomicWriteJson`；写不进去只记
  `error.log` `where:"delivered-ledger"`，不阻断投递）：
  - `ids`: `{ <id>: <投递时刻 ms> }`，TTL **24h**，环形 **1000**；
  - `keys`: `{ "pi-auto:<dedupeKey>": <ms> }`，TTL **10 分钟**，环形 1000；
  - 只记**投递成功**（`commitDelivered` 内写），放回/失败不记。
  - 命中 ⇒ 认领后、注入前扣下，改名 `x.json.dropped`，`dropped.log`：
    `reason:"duplicate-id"`（带 `file`/`id`/`sha12`）或 `reason:"duplicate-key"`（带 `file`/`dedupeKey`/`sha12`）。
  - 同一批里两份同 `id`：第二份先**拿在手里**，第一份投成功（台账已有该 id）才扣；第一份失败/未定论就放回
    ——避免「副本先被扣、原件一失败消息就没了」。
- `contract.md`：§2 字段表加 `id` 行，「读方语义」加第 9 条；§0 子目录补 `state/`；新增 §6「日志字段」
  （delivered/dropped/expired/requeued/error/teardown 的字段与 `dropped.log` 的 4 个 reason 取值），
  变更记录改为 §7 并追加一行（旧 CHANGELOG 里指向 §6 的历史引用同步改成 §7）。

### 1.3 gc 不再误杀慢投递

- 认领名带 pid：`x.json.<pid>.delivering`（`src/delivery.ts`），**兼容读**旧格式 `x.json.delivering`。
- `src/gc.ts`：`DELIVERING_NAME = /\.json(?:\.(\d+))?\.delivering$/`、`DELIVERING_ALIVE_MAX_MS = 3 × DELIVERING_STALE_MS`（30 分钟）。
  - 新格式：认领 pid **已死** ⇒ 立即放回；活着 ⇒ 只在年龄 > 30 分钟时放回。
  - 旧格式（无 pid）：保持原口径（年龄 ≥ 10 分钟放回）。
  - `requeued.log` 加 `dead`，`claimedPid` 改为取文件的 pid 段（旧格式退回 inbox 目录名），`staleMs` 记实际用的阈值。
  - `dropStaleHandoffs()` 同步认两种后缀（否则换会话时漏扣**新格式**的半投 handoff）。

### 1.4 `bin/mailbox-send`

- `--id <id>`：透传进 payload（`>128`/空 ⇒ 用法错退出 2）。
- `--all`（以及所有模式）按 **pid** 去重：两份名册文件解析出同一个 pid 时只留心跳最新的一份，不再写两份。
- 成功回执：stdout 每行带 `file=<落盘绝对路径>` 与 `id=`（给了 `--id` 时）。

## 2. 新用例（`test/duplicate-id.test.mjs`，8 条）

1. `id` 同一 id **分两次轮询** ⇒ 只投一次；第二次 `dropped.log` 有 `duplicate-id` 且带 `file`/`id`/`sha12`；台账落盘。
2. `id` 同一批里**两份同 id** ⇒ 也只投一次（held-duplicate 路径）。
3. `id` 不同 id 同文本 ⇒ 照投（不误伤正常重发）。
4. `pi-auto` 同一 `dedupeKey` **分两次轮询**（间隔 > 一个 tick）⇒ 只投一次，`duplicate-key`，台账键 `pi-auto:<key>`。
5. `delivered.log` 新字段形状：单条 `file` 是字符串、合并批是数组；`claimedPid === process.pid`；
   `sha12 === sha256(text).slice(0,12)`（合并批对注入后的正文）。
6. `teardown.log` 透传 `event.reason`（`reload`）；没有 event 时退回 `shutdown`。
7. `.delivering`：旧格式（11 分钟前）放回；新格式 + 活 pid + 11 分钟**不放回**；新格式 + 死 pid（真退出的子进程）**立即放回**；
   新格式 + 活 pid + 31 分钟放回；放回名回到 `x.json`；`requeued.log` 的 `claimedPid`/`dead`/`staleMs` 逐条对账。
8. `mailbox-send --id`：回执带 `file=`/`id=`、payload 落 `id`；两份名册同 pid 时 `--all` **只写 1 份**。

## 3. 阴性控制（改坏必红，还原必绿）

| # | 改坏方式 | 结果 | 还原 |
|---|---|---|---|
| NC1 | `src/delivery.ts` `duplicateReasonOf()` 开头加 `if (process.env.NC_NO_LEDGER) return undefined;`（= 去掉台账查表），跑 `NC_NO_LEDGER=1 node --test test/duplicate-id.test.mjs` | **2 红**：`id 同一 id 分两次轮询`、`dedupeKey 跨两次轮询`（同批那条仍绿，走 `batchIds` 另一层，符合分层预期） | 备份还原 ⇒ 8/8 绿 |
| NC2 | `src/gc.ts` 改回「只看 mtime ≥ 10 分钟」（`const staleMs = DELIVERING_STALE_MS;` + `if (ageMs < DELIVERING_STALE_MS) continue;`），跑同一文件 | **1 红**：`收件箱卫生：…新格式认领 pid 活着不放回…` | 备份还原 ⇒ 8/8 绿 |

还原后复核：`npm test -w pi-mailbox` 77/77，`contract-check` 27/0，`typecheck` rc=0，`prepublish-scan` block=0。

## 4. 改动文件

- 源码：`src/delivery.ts`、`src/gc.ts`、`src/contract.mjs`、`src/contract.d.mts`、`index.ts`、`bin/mailbox-send`
- 文档：`contract.md`（§0/§2/新 §6/§7）、`CHANGELOG.md`（未发布 Added 段 + 一处 §6→§7 引用修正）、`README.md`
- 测试：`test/duplicate-id.test.mjs`（新）
- 仓库级：`registry.tsv` 的 pi-mailbox 行「用例 69 → 77」

> 说明：工作区里 `pi-mailbox/{CHANGELOG,README,contract.md,bin/mailbox-send,index.ts,src/attachments.ts,package.json,docs/demo.png,test/attachments.test.mjs,test/presence.test.mjs}` 在本 lane 之前就有**未提交**改动（上一批 `PI_HUB_BOOT` / 附件双根 / 去本机痕迹），我没有回滚它们；`git diff` 里那些块不是本 lane 的产出。

## 5. 需 L0 裁定的语义分歧 / 残留风险

1. **`pi-auto:<dedupeKey>` 10 分钟跨批窗口会扣掉「同键不同文」的合法唤醒**。按任务口径台账键只含 `dedupeKey`，
   而旧版 pi-auto（≤1.x，唯一会写 `from:"pi-auto"` 的写方）的键是**稳定**的：`timer:<cwd>`、`night:<cwd>:<date>`、`bg-lost-prune`。
   于是同一 cwd 的第二个 `timer:` 唤醒若落在 10 分钟内（正文不同也算）会被判 `duplicate-key` 扣掉。
   现役 pi-auto 2.0 不写信箱，只影响 ≤1.x 共存会话；本 lane 按任务原文实现，**没有**自行改键。
   若 L0 认为这条不可接受，最小改法是把台账键改成 `pi-auto:<key>:<sha12(text)>`（只压逐字重复，改 1 处 + 1 条用例）。
2. **认领名的歧义边界**：一个 base 名本身以 `.json.<数字>` 结尾的件（`x.json.123.delivering`）会被新格式优先解释，
   放回成 `x.json`。正常写方命名是 `<ms>-<rand>.json`，不冲突；已在 `contract.md` §6 记录。
3. **台账写法是「每投一条写一次」**（原子写 + fsync 目录）：批投 200 条会多 200 次小写盘（本机实测无感，
   但极端批量下是额外 I/O；若要合并成「每轮 drain 写一次」，崩溃窗口会丢未落盘的 id）。
4. `state/delivered-ids.json` 不在 `ensureDirs()` 里（由 `atomicWriteJson` 按需 `mkdir -p`），且 gc 不清理它
   —— 有 1000 条环形上限兜底，但 mailbox 根下从此多一个持久目录，运维清的旧脚本要知道。
